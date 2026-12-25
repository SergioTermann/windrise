import { readFile } from 'node:fs/promises'
import { buildAmbiguityEntropyGate } from '../core/ambiguity-entropy-gate.mjs'
import { createReplayEnvironment, REPLAY_VERSION, SCOPE_FIELDS } from './agentic-rl-environment.mjs'

export const ASK_BUDGETS = [0, 1, 2]

export function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function bucketConfidence(confidence) {
  if (confidence === 1) return 'certain'
  if (confidence >= 0.75) return 'high'
  if (confidence > 0.5) return 'medium'
  return 'low'
}

function features(state, action) {
  const confidence = bucketConfidence(state.priorConfidence)
  const askedField = SCOPE_FIELDS.find(field => action === `ask_${field}`)
  const gain = askedField ? state.gain[askedField] : Math.max(...Object.values(state.gain))
  const gainBucket = gain >= 0.75 ? 'high' : gain >= 0.25 ? 'medium' : 'low'
  const hasScope = Object.keys(state.scope).length > 0
  return [
    'bias',
    `confidence=${confidence}`,
    `gain=${gainBucket}`,
    `scope=${hasScope}`,
    `alarm=${state.alarmAvailable}`,
    `manual=${state.manualLookedUp}`,
    `repliesMissing=${state.unavailableReplies > 0}`,
    `steps=${Math.min(state.remainingSteps, 3)}`,
    `clarifications=${state.remainingClarifications}`,
    `confidence=${confidence},alarm=${state.alarmAvailable}`,
    `gain=${gainBucket},repliesMissing=${state.unavailableReplies > 0}`,
  ].map(feature => `${action}|${feature}`)
}

function value(weights, keys) {
  return keys.reduce((sum, key) => sum + (weights[key] ?? 0), 0)
}

const FEATURE_FILTERS = {
  full: () => true,
  'no-gain': key => !key.includes('|gain='),
  'no-interactions': key => !key.includes(','),
}

function featureSelector(variant, extraFeatures) {
  if (!Object.hasOwn(FEATURE_FILTERS, variant)) throw new Error(`Unknown feature variant: ${variant}`)
  if (variant === 'full' && !extraFeatures) return features
  return (state, action) => [
    ...features(state, action).filter(FEATURE_FILTERS[variant]),
    ...(extraFeatures?.(state, action) ?? []).map(feature => `${action}|${feature}`),
  ]
}

function greedy(weights, state, selectFeatures) {
  let best = { action: null, score: -Infinity }
  for (const action of state.actions) {
    const score = value(weights, selectFeatures(state, action))
    if (score > best.score) best = { action, score }
  }
  return best
}

export function learnedPolicy(weights, { variant = 'full', extraFeatures } = {}) {
  const selectFeatures = featureSelector(variant, extraFeatures)
  return state => greedy(weights, state, selectFeatures).action
}

export async function loadPolicyArtifact(file) {
  const artifact = JSON.parse(await readFile(file, 'utf8'))
  const entries = Object.entries(artifact?.weights ?? {})
  if (artifact?.version !== REPLAY_VERSION || !Number.isInteger(artifact.seed) || artifact.seed < 0 || artifact.seed > 0xffffffff
    || !entries.length || entries.some(([key, weight]) => !key.includes('|') || !Number.isFinite(weight))) {
    throw new Error('Incompatible or invalid replay policy artifact')
  }
  return artifact
}

export function aegPolicy(index, { threshold = 0, minConfidence = 0, useAlarm = false, askMode = 'gate' } = {}) {
  return state => {
    if (askMode === 'max') {
      if (state.actions.includes('ask_scope')) return 'ask_scope'
      const fields = SCOPE_FIELDS.filter(field => state.actions.includes(`ask_${field}`))
      const field = fields.sort((a, b) => state.gain[b] - state.gain[a])[0]
      if (field) return `ask_${field}`
    }
    if (askMode === 'gate' && state.actions.includes('ask_scope')) {
      const gate = buildAmbiguityEntropyGate({
        faultCode: state.code,
        models: state.scope.model ? [state.scope.model] : [],
        vendors: state.scope.brand ? [state.scope.brand] : [],
      }, {
        index, threshold, enabled: true,
        query: [state.query, state.scope.site].filter(Boolean).join(' '),
      })
      if (gate.shouldClarify) return 'ask_scope'
    }
    if (useAlarm && state.priorConfidence < 1 && state.actions.includes('lookup_alarm')) return 'lookup_alarm'
    if (state.actions.includes('lookup_manual')) return 'lookup_manual'
    if (state.actions.includes('diagnose') && state.confidence >= minConfidence) return 'diagnose'
    return 'abstain'
  }
}

export async function trainPolicy(dataset, { epochs, seed, variant = 'full', extraFeatures, trackBudget }) {
  const selectFeatures = featureSelector(variant, extraFeatures)
  const random = seededRandom(seed)
  const weights = Object.create(null)
  const order = [...dataset.splits.train]
  let best = null
  let bestAtBudget = null
  for (let epoch = 1; epoch <= epochs; epoch++) {
    const exploration = Math.max(0.05, 0.45 * (1 - epoch / (epochs + 1)))
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    for (const episode of order) {
      const budget = ASK_BUDGETS[Math.floor(random() * ASK_BUDGETS.length)]
      const environment = createReplayEnvironment(dataset, episode, budget)
      let state = environment.observe()
      while (!environment.result) {
        const action = random() < exploration
          ? state.actions[Math.floor(random() * state.actions.length)]
          : greedy(weights, state, selectFeatures).action
        const keys = selectFeatures(state, action)
        const next = await environment.step(action)
        const future = next.done ? 0 : greedy(weights, next.state, selectFeatures).score
        const correction = 0.035 * (next.reward + future - value(weights, keys)) / keys.length
        for (const key of keys) weights[key] = (weights[key] ?? 0) + correction
        state = next.state
      }
    }
    if (epoch % 2 === 0 || epoch === epochs) {
      let sum = 0
      for (const budget of ASK_BUDGETS) {
        const metrics = await evaluatePolicy(dataset, dataset.splits.validation, budget, learnedPolicy(weights, { variant, extraFeatures }))
        sum += metrics.meanReward
        if (budget === trackBudget && (!bestAtBudget || metrics.meanReward > bestAtBudget.validationReward)) {
          bestAtBudget = { epoch, validationReward: metrics.meanReward, weights: { ...weights } }
        }
      }
      const validationReward = sum / ASK_BUDGETS.length
      if (!best || validationReward > best.validationReward) {
        best = { epoch, validationReward, weights: { ...weights } }
      }
    }
  }
  return bestAtBudget ? { ...best, bestAtBudget } : best
}

export async function evaluatePolicy(dataset, episodes, budget, policy, { saveExample = false, collectByCode = false } = {}) {
  const outcomes = { correct: 0, wrong: 0, abstain: 0 }
  const actions = {}
  let clarifications = 0
  let toolCalls = 0
  let scopeMismatches = 0
  let cost = 0
  let reward = 0
  let example = null
  const byCode = new Map()
  for (const episode of episodes) {
    const environment = createReplayEnvironment(dataset, episode, budget)
    let state = environment.observe()
    while (!environment.result) {
      const action = policy(state)
      const next = await environment.step(action)
      actions[action] = (actions[action] ?? 0) + 1
      reward += next.reward
      state = next.state
    }
    const result = environment.result
    outcomes[result.outcome]++
    if (collectByCode) {
      const counts = byCode.get(state.code) ?? { total: 0, correct: 0, wrong: 0, abstain: 0 }
      counts.total++
      counts[result.outcome]++
      byCode.set(state.code, counts)
    }
    if (result.evidenceScopeMatches === false) scopeMismatches++
    clarifications += result.clarifications
    toolCalls += result.toolCalls
    cost += result.cost
    if (saveExample && !example && result.outcome === 'correct'
      && result.toolCalls + result.clarifications >= 2) {
      example = {
        faultCode: state.code,
        simulatedProfile: episode.profile.id,
        steps: environment.trace.map(({ action, observation, reward: stepReward }) => ({
          action,
          observation: action === 'lookup_manual'
            ? { rows: observation.value.length, tool: observation.tool.toolName }
            : observation,
          reward: stepReward,
        })),
        result,
      }
    }
  }
  const total = episodes.length
  return {
    total,
    outcomes,
    scopeMismatches,
    correctRate: outcomes.correct / total,
    wrongRate: outcomes.wrong / total,
    abstainRate: outcomes.abstain / total,
    wrongAmongDiagnoses: outcomes.wrong + outcomes.correct
      ? outcomes.wrong / (outcomes.wrong + outcomes.correct)
      : null,
    meanClarifications: clarifications / total,
    meanToolCalls: toolCalls / total,
    meanCost: cost / total,
    meanReward: reward / total,
    actions,
    ...(example ? { example } : {}),
    ...(collectByCode ? { byCode } : {}),
  }
}

export async function calibrateAeg(dataset, budget) {
  let best = null
  for (const useAlarm of [false, true]) {
    for (const threshold of budget ? [0, 0.5, 1, 1.5] : [0]) {
      for (const minConfidence of [0, 0.55, 0.75, 1]) {
        const options = { threshold, minConfidence, useAlarm }
        const validation = await evaluatePolicy(dataset, dataset.splits.validation, budget, aegPolicy(dataset.index, options))
        if (!best || validation.meanReward > best.validationReward) {
          best = { ...options, validationReward: validation.meanReward }
        }
      }
    }
  }
  return best
}

export function matchAegEffort(variants, measure, target) {
  const points = variants.toSorted((a, b) => a.metrics[measure] - b.metrics[measure])
  const exact = variants.find(point => Math.abs(point.metrics[measure] - target) < 1e-12)
  const lower = exact ?? points.findLast(point => point.metrics[measure] < target)
  const upper = exact ?? points.find(point => point.metrics[measure] > target)
  if (!lower || !upper) {
    return { target, available: false, range: [points[0].metrics[measure], points.at(-1).metrics[measure]] }
  }
  const span = upper.metrics[measure] - lower.metrics[measure]
  const upperWeight = span > 1e-12 ? (target - lower.metrics[measure]) / span : 0
  const metrics = Object.fromEntries([
    'correctRate', 'wrongRate', 'abstainRate', 'meanClarifications', 'meanToolCalls', 'meanCost', 'meanReward',
  ].map(key => [key, (1 - upperWeight) * lower.metrics[key] + upperWeight * upper.metrics[key]]))
  return { target, available: true, lower: lower.mode, upper: upper.mode, upperWeight, metrics }
}

export function bootstrapPairedOutcomeRates(learned, lower, upper, upperWeight, { draws = 2000, seed = 20261121 } = {}) {
  const codeGroups = [...learned.entries()].map(([code, counts]) => {
    const low = lower.get(code)
    const high = upper.get(code)
    if (!low || !high || counts.total !== low.total || counts.total !== high.total) {
      throw new Error('Paired bootstrap requires identical evaluation groups')
    }
    return {
      total: counts.total,
      wrong: counts.wrong - ((1 - upperWeight) * low.wrong + upperWeight * high.wrong),
      abstain: counts.abstain - ((1 - upperWeight) * low.abstain + upperWeight * high.abstain),
    }
  })
  if (codeGroups.length < 2) return null

  const random = seededRandom(seed)
  const samples = { wrong: [], abstain: [] }
  for (let draw = 0; draw < draws; draw++) {
    let total = 0
    let wrong = 0
    let abstain = 0
    for (let index = 0; index < codeGroups.length; index++) {
      const group = codeGroups[Math.floor(random() * codeGroups.length)]
      total += group.total
      wrong += group.wrong
      abstain += group.abstain
    }
    samples.wrong.push(wrong / total)
    samples.abstain.push(abstain / total)
  }
  const intervals = Object.fromEntries(Object.entries(samples).map(([outcome, values]) => {
    values.sort((a, b) => a - b)
    return [outcome, [values[Math.floor(0.025 * (draws - 1))], values[Math.ceil(0.975 * (draws - 1))]]]
  }))
  return { method: 'paired code-cluster percentile', level: 0.95, difference: 'learned minus matched AEG',
    mixWeights: 'fixed at the reported test-set operating point', codes: codeGroups.length, draws, seed, intervals }
}

export async function evaluateComparison(dataset, episodes, budget, policy, settings, { saveExample = false } = {}) {
  const { byCode: learnedByCode, ...learned } = await evaluatePolicy(dataset, episodes, budget, policy, { saveExample, collectByCode: true })
  const aeg = await evaluatePolicy(dataset, episodes, budget, aegPolicy(dataset.index))
  const variants = []
  const groups = new Map()
  for (const mode of ['gate', 'none', 'max', 'none-no-alarm']) {
    const options = mode === 'none-no-alarm' ? { ...settings, askMode: 'none', useAlarm: false } : { ...settings, askMode: mode }
    const { byCode, ...metrics } = await evaluatePolicy(dataset, episodes, budget, aegPolicy(dataset.index, options), { collectByCode: true })
    groups.set(mode, byCode)
    variants.push({ mode, metrics })
  }

  function comparison(options, measure) {
    const matched = matchAegEffort(options, measure, learned[measure])
    if (!matched.available) return matched
    const bootstrap = bootstrapPairedOutcomeRates(learnedByCode, groups.get(matched.lower), groups.get(matched.upper), matched.upperWeight)
    return { ...matched, bootstrap }
  }
  return {
    budget, learned, aeg, calibratedAeg: { ...variants[0].metrics, settings },
    effortMatchedAeg: {
      byMeanClarifications: comparison(variants.slice(0, 3), 'meanClarifications'),
      byMeanCost: comparison(variants, 'meanCost'),
      variants,
    },
  }
}
