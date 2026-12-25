import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import {
  buildReplayDataset, COSTS, createReplayEnvironment, OUTCOME_REWARDS, SCOPE_FIELDS, splitBucket,
} from './agentic-rl-environment.mjs'
import { aegPolicy, learnedPolicy, loadPolicyArtifact, seededRandom, trainPolicy } from './agentic-rl-policy.mjs'
import { fitRuleBaselines } from './agentic-rl-rule-baselines.mjs'

const { values } = parseArgs({ options: {
  baseline: { type: 'string', default: 'generated-knowledge/windops-training/fixed-holdout-benchmark' },
  out: { type: 'string', default: 'docs/icml-2027/experiments' },
} })
const out = resolve(values.out)
const records = readDefaultFaultIndexRecords()
const digest = createHash('sha256').update(JSON.stringify(records)).digest('hex')
const baseline = JSON.parse(await readFile(join(values.baseline, 'report.json'), 'utf8'))
if (baseline.protocol !== 'fixed-code-holdout-v1' || baseline.catalogSha256 !== digest) {
  throw new Error('Run benchmark:agentic-rl on the current catalog before running this experiment')
}
const { splitSeed, policySeeds, epochs } = baseline
const dataset = buildReplayDataset(records, splitSeed)
const extended = buildReplayDataset(records, splitSeed, { includeCitationOnly: true })
const model = fitRuleBaselines(dataset)
const mixedTest = dataset.splits.test
const mixedCodes = new Set(mixedTest.map(({ target }) => target.code))
const citationTest = extended.splits.test.filter(({ target }) => !mixedCodes.has(target.code))
if (!citationTest.length) throw new Error('The test split has no citation-only ambiguity')

function acquisitionCost(action) {
  return action === 'lookup_alarm' ? COSTS.alarm : COSTS.clarification
}

function acquisitionActions(actions) {
  return actions.filter(action => action === 'lookup_alarm' || action.startsWith('ask_'))
}

function planner({ depth, objective, minConfidence = 0, costMultiplier = 1 }) {
  const cache = new Map()

  function choose(state, scope, actions, steps, remainingDepth) {
    const current = model.catalogStats(state.code, scope)
    const key = JSON.stringify([
      current.key, state.initialContext, state.manualLookedUp, state.remainingClarifications,
      actions, steps, remainingDepth,
    ])
    if (cache.has(key)) return cache.get(key)
    const probability = objective === 'label' ? current.labelConfidence : current.groundedConfidence
    const answerValue = probability * OUTCOME_REWARDS.correct + (1 - probability) * OUTCOME_REWARDS.wrong
    const manualCost = state.manualLookedUp ? 0 : COSTS.manual * costMultiplier
    let best = { action: 'abstain', value: OUTCOME_REWARDS.abstain }
    if (current.rows.length && probability >= minConfidence && (state.manualLookedUp || steps >= 2)
      && answerValue - manualCost > best.value) {
      best = { action: state.manualLookedUp ? 'diagnose' : 'lookup_manual', value: answerValue - manualCost }
    }
    if (remainingDepth && steps >= (state.manualLookedUp ? 2 : 3)) {
      for (const action of actions) {
        const branches = model.observations({ ...state, scope }, action, current)
        const available = actions.filter(candidate => candidate !== action
          && !(action.startsWith('ask_') && state.remainingClarifications === 1 && candidate.startsWith('ask_')))
        const nextState = {
          ...state, remainingClarifications: state.remainingClarifications - Number(action.startsWith('ask_')),
        }
        const after = (nextScope) => choose(nextState, nextScope, available.filter(candidate =>
          !SCOPE_FIELDS.some(field => candidate === 'ask_' + field && nextScope[field])
          && !(candidate === 'ask_scope' && SCOPE_FIELDS.every(field => nextScope[field]))),
        steps - 1, remainingDepth - 1).value
        const mass = branches.reduce((sum, branch) => sum + branch.probability, 0)
        const value = branches.reduce((sum, branch) => sum + branch.probability * after(branch.branch.scope),
          (1 - mass) * after(scope)) - costMultiplier * acquisitionCost(action)
        if (value > best.value + 1e-10) best = { action, value }
      }
    }
    cache.set(key, best)
    return best
  }

  return state => {
    const action = choose(state, state.scope, acquisitionActions(state.actions),
      state.remainingSteps, depth).action
    return state.actions.includes(action) ? action : 'abstain'
  }
}

function informationFeatures(state, action) {
  const current = model.catalogStats(state.code, state.scope)
  const bin = p => Math.min(4, Math.floor(p * 5))
  const success = acquisitionActions([action]).length
    ? model.observations(state, action, current).reduce((sum, branch) => sum + branch.probability, 0)
    : 0
  return ['citationConfidence=' + bin(current.groundedConfidence), 'replySuccess=' + bin(success)]
}

function shiftedCases(episodes) {
  return episodes.map((episode, i) => {
    const donor = episodes[i - i % 6 + (i + 1) % 6].profile
    const profile = { ...episode.profile, alarm: donor.alarm, alarmMissing: donor.alarmMissing }
    return { ...episode, profile }
  })
}

function corruptedCases(episodes) {
  let changed = 0
  const cases = episodes.map((episode, i) => {
    const { target, profile } = episode
    const field = profile.alarm
    if (!field || profile.alarmMissing || !target[field]
      || splitBucket(String(i), 921) >= 0.10) return episode
    const donor = dataset.catalog.get(target.code).find(row => row[field] && row[field] !== target[field])
    if (!donor) return episode
    changed++
    const scopeOf = fields => Object.fromEntries(fields.filter(key => target[key]).map(key => [key, target[key]]))
    return {
      ...episode, recorded: {
        initialScope: scopeOf(profile.initialFields ?? []),
        clarifications: scopeOf(profile.replies),
        alarmSnapshot: { scope: { [field]: donor[field] } },
      },
    }
  })
  return { cases, changed }
}

const actionCodes = ['abstain', 'diagnose', 'lookup_manual', 'lookup_alarm', 'ask_scope', ...SCOPE_FIELDS.map(f => 'ask_' + f)]
const codeId = code => createHash('sha256').update(code).digest('hex').slice(0, 16)
const traces = []

async function evaluate(cases, budget, policy, runKey, replayDataset = dataset) {
  const groups = new Map()
  const outcomes = { correct: 0, citationOnly: 0, labelOnly: 0, both: 0, abstain: 0 }
  const counts = Array(actionCodes.length).fill(0)
  let totalCost = 0
  let totalReward = 0
  const sequences = []
  for (const [caseIndex, episode] of cases.entries()) {
    const env = createReplayEnvironment(replayDataset, episode, budget)
    let reward = 0
    while (!env.result) {
      const action = policy(env.observe())
      reward += (await env.step(action)).reward
    }
    const { outcome, nameMatches, evidenceScopeMatches, cost } = env.result
    const key = outcome !== 'wrong' ? outcome : nameMatches ? 'citationOnly' : evidenceScopeMatches ? 'labelOnly' : 'both'
    outcomes[key]++
    const sequence = env.trace.map(({ action }) => actionCodes.indexOf(action))
    sequence.forEach(action => counts[action]++)
    sequences.push(sequence.join(''))
    totalCost += cost
    totalReward += reward
    const id = codeId(episode.target.code)
    const group = groups.get(id) ?? { total: 0, wrong: 0, abstain: 0, cost: 0, reward: 0 }
    group.total++
    group.wrong += Number(outcome === 'wrong')
    group.abstain += Number(outcome === 'abstain')
    group.cost += cost
    group.reward += reward
    groups.set(id, group)
    if (runKey) traces.push([runKey, caseIndex, id, episode.profile.id, key, cost, reward, sequences.at(-1)].join(','))
  }
  const n = cases.length
  const covered = n - outcomes.abstain
  const wrong = outcomes.citationOnly + outcomes.labelOnly + outcomes.both
  return {
    total: n, codes: groups.size, outcomes,
    error: wrong / n, labelError: (outcomes.labelOnly + outcomes.both) / n,
    deferral: outcomes.abstain / n, risk: covered ? wrong / covered : null, coverage: covered / n,
    meanCost: totalCost / n, meanReward: totalReward / n,
    actions: Object.fromEntries(actionCodes.map((action, i) => [action, counts[i]])),
    groups, sequences,
  }
}

function paired(left, right) {
  const metrics = ['wrong', 'abstain', 'cost', 'reward']
  const diffs = [...left.groups.entries()].map(([id, row]) => {
    const comparison = right.groups.get(id)
    if (row.total !== comparison?.total) throw new Error('Paired evaluations have different code groups')
    return [row.total, ...metrics.map(metric => row[metric] - comparison[metric])]
  })
  const random = seededRandom(20261121)
  const draws = metrics.map(() => [])
  for (let i = 0; i < 2000; i++) {
    const sums = Array(1 + metrics.length).fill(0)
    for (let j = 0; j < diffs.length; j++) {
      diffs[Math.floor(random() * diffs.length)].forEach((value, k) => { sums[k] += value })
    }
    metrics.forEach((_, k) => draws[k].push(sums[k + 1] / sums[0]))
  }
  const intervals = Object.fromEntries(metrics.map((metric, k) => {
    const sorted = draws[k].sort((a, b) => a - b)
    return [metric, sorted.length ? [sorted[49], sorted[1950]] : null]
  }))
  return {
    changedTrajectories: left.sequences.filter((seq, i) => seq !== right.sequences[i]).length,
    changedTerminalAction: left.sequences.filter((seq, i) => seq.at(-1) !== right.sequences[i].at(-1)).length,
    changedAcquisition: left.sequences.filter((seq, i) => seq.slice(0, -1) !== right.sequences[i].slice(0, -1)).length,
    macroErrorDifference: diffs.reduce((sum, [n, errors]) => sum + errors / n, 0) / diffs.length,
    intervals,
  }
}

function metricsOnly({ groups, sequences, ...rest }) {
  return rest
}

const report = {
  catalogSha256: digest, splitSeed, policySeeds, epochs, draws: 2000,
  protocol: 'citation-objective-and-observation-shift-v1',
  policies: {}, comparisons: {}, validationFrontiers: {}, budgetSelectedCheckpoints: {},
}
function originalRule(budget, kind) {
  const settings = baseline.baselines.find(row => row.budget === budget)
  return kind === 'aeg' ? aegPolicy(dataset.index, settings.aeg.settings)
    : model.policy(settings.families[kind][0].settings)
}

const qPolicies = []
for (const seed of policySeeds) {
  const original = await loadPolicyArtifact(join(values.baseline, 'policy-' + seed + '.json'))
  if (original.seed !== splitSeed || original.policySeed !== seed || original.epochs !== epochs) {
    throw new Error('The baseline checkpoint does not match the benchmark protocol')
  }
  qPolicies.push(['q-' + seed, learnedPolicy(original.weights)])
}
console.log('Running label and citation objectives, planning horizons, and policy comparisons.')
for (const budget of [1, 2]) {
  const families = [
    ['label-1', planner({ depth: 1, objective: 'label' })],
    ['citation-1', planner({ depth: 1, objective: 'citation' })],
    ['citation-2', planner({ depth: 2, objective: 'citation' })],
  ]
  for (const [slice, cases] of [['mixed', mixedTest], ['citation-only', citationTest]]) {
    const runs = new Map()
    for (const [name, policy] of families) {
      const key = [slice, budget, name].join('/')
      runs.set(name, await evaluate(cases, budget, policy, key))
      report.policies[key] = metricsOnly(runs.get(name))
    }
    for (const [left, right] of [['citation-1', 'label-1'], ['citation-2', 'citation-1']]) {
      report.comparisons[[slice, budget, left, right].join('/')] = paired(runs.get(left), runs.get(right))
    }
  }
}

const shifted = shiftedCases(mixedTest)
const corrupted = corruptedCases(mixedTest)
report.corruptedAlarmScenarios = corrupted.changed
const allCases = [['original', mixedTest], ['decoupled', shifted], ['wrong-alarm', corrupted.cases]]
const references = new Map()
for (const [condition, cases] of allCases) {
  references.set(condition, await evaluate(cases, 1, originalRule(1, 'voi'), condition + '/1/voi'))
  report.policies[condition + '/1/voi'] = metricsOnly(references.get(condition))
}

async function runQComparison(name, policy) {
  for (const [condition, cases] of allCases) {
    const key = condition + '/1/' + name
    const metrics = await evaluate(cases, 1, policy, key)
    report.policies[key] = metricsOnly(metrics)
    report.comparisons[key + '/voi'] = paired(metrics, references.get(condition))
  }
}
for (const [name, policy] of qPolicies) await runQComparison(name, policy)
for (const [name, policy] of [
  ['aeg', originalRule(1, 'aeg')], ['ig', originalRule(1, 'entropy')],
  ['citation-1', planner({ depth: 1, objective: 'citation' })],
  ['citation-2', planner({ depth: 2, objective: 'citation' })],
]) await runQComparison(name, policy)

const reverseCatalog = {
  ...dataset,
  catalog: new Map([...dataset.catalog].map(([code, rows]) => [code, rows.toReversed()])),
  scopeStats: new Map(),
}
const reverseRules = fitRuleBaselines(reverseCatalog)
const voiSettings = baseline.baselines.find(row => row.budget === 1).families.voi[0].settings
for (const [name, policy] of [...qPolicies, ['voi', reverseRules.policy(voiSettings)]]) {
  const key = 'reversed-catalog/1/' + name
  report.policies[key] = metricsOnly(await evaluate(mixedTest, 1, policy, key, reverseCatalog))
}

for (const depth of [1, 2]) {
  const candidates = []
  for (const minConfidence of [0, 0.7, 0.85]) {
    for (const costMultiplier of [0.5, 1, 2, 4]) {
      const settings = { depth, objective: 'citation', minConfidence, costMultiplier }
      const validation = metricsOnly(await evaluate(dataset.splits.validation, 1, planner(settings)))
      candidates.push({ settings, validation })
    }
  }
  const criteria = row => [row.validation.error, row.validation.deferral, row.validation.meanCost]
  const frontier = candidates.filter((row, i) => !candidates.some((other, j) => {
    const metrics = criteria(row)
    const alternate = criteria(other)
    return alternate.every((value, k) => value <= metrics[k])
      && (alternate.some((value, k) => value < metrics[k]) || (j < i && alternate.every((value, k) => value === metrics[k])))
  }))
  report.validationFrontiers['citation-' + depth] = []
  for (const [index, point] of frontier.entries()) {
    const key = 'frontier/1/citation-' + depth + '/' + index
    const test = metricsOnly(await evaluate(mixedTest, 1, planner(point.settings), key))
    report.validationFrontiers['citation-' + depth].push({ ...point, test })
  }
}

await mkdir(out, { recursive: true })
for (const seed of policySeeds) {
  const modelFit = await trainPolicy(dataset, { epochs, seed, extraFeatures: informationFeatures, trackBudget: 1 })
  const original = await trainPolicy(dataset, { epochs, seed, trackBudget: 1 })
  console.log('Trained and selected both Q variants, seed ' + seed)
  report['enriched-q-' + seed] = modelFit
  await runQComparison('enriched-q-' + seed, learnedPolicy(modelFit.weights, { extraFeatures: informationFeatures }))
  for (const [name, checkpoint, extraFeatures] of [
    ['q-' + seed, original.bestAtBudget, undefined],
    ['enriched-q-' + seed, modelFit.bestAtBudget, informationFeatures],
  ]) {
    const key = 'budget-selected/1/' + name
    const metrics = await evaluate(mixedTest, 1, learnedPolicy(checkpoint.weights, { extraFeatures }), key)
    report.policies[key] = metricsOnly(metrics)
    report.comparisons[key + '/voi'] = paired(metrics, references.get('original'))
    report.budgetSelectedCheckpoints[name] = checkpoint
  }
}
await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
const header = 'run,scenario_index,code_digest,profile,outcome,cost,reward,action_indices\n'
await writeFile(join(out, 'scenarios.csv.gz'), gzipSync(header + traces.join('\n') + '\n'))
console.log('Wrote ' + traces.length + ' policy-scenario records. Action indices: ' + actionCodes.join(', '))
