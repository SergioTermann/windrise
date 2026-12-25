import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { readArchiveEpisodes } from './agentic-rl-archive.mjs'
import { buildReplayDataset, COSTS, OUTCOME_REWARDS, REPLAY_VERSION } from './agentic-rl-environment.mjs'
import {
  aegPolicy, ASK_BUDGETS, bootstrapPairedOutcomeRates, calibrateAeg, evaluatePolicy,
  learnedPolicy, matchAegEffort, trainPolicy,
} from './agentic-rl-policy.mjs'
import { fitRuleBaselines } from './agentic-rl-rule-baselines.mjs'

const { values } = parseArgs({
  options: {
    'split-seed': { type: 'string', default: '47' },
    'policy-seeds': { type: 'string', default: '42,43,44,45' },
    epochs: { type: 'string', default: '12' },
    out: { type: 'string', default: 'generated-knowledge/windops-training/fixed-holdout-benchmark' },
    archive: { type: 'string' },
    'archive-after': { type: 'string' },
    help: { type: 'boolean' },
  },
})

if (values.help) {
  console.log('Usage: npm run benchmark:agentic-rl -- [--split-seed 47] [--policy-seeds 42,43,44,45] [--epochs 12] [--archive CASES_JSONL] [--archive-after ISO_TIME] [--out DIRECTORY]')
} else {
  await main()
}

function unsigned(value, label) {
  if (!/^\d+$/.test(value) || Number(value) > 0xffffffff) throw new Error(`${label} must be an unsigned 32-bit integer`)
  return Number(value)
}

function compareAtEffort(variants, learned, learnedByCode, measure) {
  const match = matchAegEffort(variants.map(({ id, metrics }) => ({ mode: id, metrics })), measure, learned[measure])
  if (!match.available) return match
  const lower = variants.find(variant => variant.id === match.lower)
  const upper = variants.find(variant => variant.id === match.upper)
  return {
    ...match,
    bootstrap: bootstrapPairedOutcomeRates(learnedByCode, lower.byCode, upper.byCode, match.upperWeight),
  }
}

async function fitComparators(dataset, rules, budget) {
  const aeg = await calibrateAeg(dataset, budget)
  const entropy = await rules.calibrate('entropy', budget)
  const voi = await rules.calibrate('voi', budget)
  return { aeg, families: { entropy, voi } }
}

async function evaluateComparators(dataset, episodes, rules, budget, settings) {
  const aeg = await evaluatePolicy(dataset, episodes, budget, aegPolicy(dataset.index, settings.aeg))
  const families = {}
  for (const [kind, candidates] of Object.entries(settings.families)) {
    families[kind] = []
    for (const [index, candidate] of candidates.entries()) {
      const { byCode, ...metrics } = await evaluatePolicy(dataset, episodes, budget, rules.policy(candidate.settings), { collectByCode: true })
      families[kind].push({ id: `${kind}-${index}`, ...candidate, metrics, byCode })
    }
  }
  return { aeg: { settings: settings.aeg, metrics: aeg }, families }
}

async function evaluateCheckpoint(dataset, episodes, baselines, weights) {
  const results = []
  for (const budget of ASK_BUDGETS) {
    const { byCode, ...learned } = await evaluatePolicy(dataset, episodes, budget, learnedPolicy(weights), { collectByCode: true })
    const comparisons = Object.fromEntries(Object.entries(baselines.get(budget).families).map(([kind, variants]) => [kind, {
      byMeanClarifications: compareAtEffort(variants, learned, byCode, 'meanClarifications'),
      byMeanCost: compareAtEffort(variants, learned, byCode, 'meanCost'),
    }]))
    results.push({ budget, learned, comparisons })
  }
  return results
}

function publicBaselines(baselines) {
  return [...baselines].map(([budget, { aeg, families }]) => ({
    budget,
    aeg,
    families: Object.fromEntries(Object.entries(families).map(([kind, variants]) => [
      kind, variants.map(({ byCode, ...variant }) => variant),
    ])),
  }))
}

async function main() {
  const seed = unsigned(values['split-seed'], 'Split seed')
  const policySeeds = [...new Set(values['policy-seeds'].split(',').map(value => unsigned(value.trim(), 'Policy seed')))]
  const epochs = unsigned(values.epochs, 'Epochs')
  if (!epochs) throw new Error('Epochs must be positive')
  const records = readDefaultFaultIndexRecords()
  const dataset = buildReplayDataset(records, seed)
  const splits = Object.fromEntries(Object.entries(dataset.splits).map(([name, episodes]) => [
    name, { episodes: episodes.length, codes: new Set(episodes.map(episode => episode.target.code)).size },
  ]))
  if (Object.values(splits).some(split => !split.episodes)) throw new Error('The index must produce three nonempty splits')
  const test = dataset.splits.test
  const rules = fitRuleBaselines(dataset)
  const baselines = new Map()
  const archivedBaselines = new Map()
  const output = resolve(values.out)
  const outputNames = ['report.json', ...policySeeds.map(policySeed => `policy-${policySeed}.json`)]
  if (values.archive && outputNames.some(name => join(output, name) === resolve(values.archive))) {
    throw new Error('Benchmark outputs must differ from the archive input path')
  }
  if (values['archive-after'] && !values.archive) throw new Error('--archive-after requires --archive')
  const archive = values.archive ? readArchiveEpisodes(await readFile(values.archive, 'utf8'), dataset, {
    openedAfter: values['archive-after'],
  }) : null
  if (archive && !archive.episodes.length) throw new Error(`No eligible archive cases (${JSON.stringify(archive.excluded)})`)
  console.log(JSON.stringify(splits))
  for (const budget of ASK_BUDGETS) {
    const settings = await fitComparators(dataset, rules, budget)
    baselines.set(budget, await evaluateComparators(dataset, test, rules, budget, settings))
    if (archive) {
      archivedBaselines.set(budget, await evaluateComparators(dataset, archive.episodes, rules, budget, settings))
    }
    console.log(`Calibrated fixed baselines for clarification budget ${budget}.`)
  }

  await mkdir(output, { recursive: true })
  const runs = []
  for (const policySeed of policySeeds) {
    const model = await trainPolicy(dataset, { epochs, seed: policySeed })
    await writeFile(join(output, `policy-${policySeed}.json`), JSON.stringify({
      version: REPLAY_VERSION, seed, policySeed, epochs, ...model,
    }, null, 2) + '\n')
    const results = await evaluateCheckpoint(dataset, test, baselines, model.weights)
    const run = { policySeed, selectedEpoch: model.epoch, validationReward: model.validationReward, results }
    if (archive) run.archiveResults = await evaluateCheckpoint(dataset, archive.episodes, archivedBaselines, model.weights)
    runs.push(run)
    console.log(`Evaluated Q-learning seed ${policySeed} on the fixed holdout.`)
  }

  const report = {
    version: REPLAY_VERSION,
    protocol: 'fixed-code-holdout-v1',
    splitSeed: seed,
    policySeeds,
    epochs,
    splits,
    catalogSha256: createHash('sha256').update(JSON.stringify(records)).digest('hex'),
    scenario: 'Catalog-backed replay with simulated observations; the reference catalog is shared by all policies.',
    calibration: 'Rule parameters and RL checkpoints selected using validation episodes. The test set is shared across policy seeds.',
    costs: COSTS,
    outcomeRewards: OUTCOME_REWARDS,
    baselines: publicBaselines(baselines),
    ...(archive ? { externalArchive: {
      openedAfter: values['archive-after'] ?? null,
      rows: archive.rows,
      evaluated: archive.episodes.length,
      codes: new Set(archive.episodes.map(episode => episode.target.code)).size,
      casesWithRecordedSnapshot: archive.episodes.filter(episode => episode.recorded.alarmSnapshot).length,
      excluded: archive.excluded,
      baselines: publicBaselines(archivedBaselines),
    } } : {}),
    runs,
  }
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(output)
}
