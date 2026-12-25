import { COSTS, evidenceApplies, getScopeStats, matchingRows, OUTCOME_REWARDS, SCOPE_FIELDS } from './agentic-rl-environment.mjs'
import { evaluatePolicy } from './agentic-rl-policy.mjs'

function contextKey({ hasAlarm, scoped }) {
  return `${hasAlarm}:${scoped}`
}

export function fitRuleBaselines(dataset) {
  // Estimate the simulator's observation channels using training episodes only.
  const channels = new Map()
  for (const { target, profile } of dataset.splits.train) {
    const key = contextKey({ hasAlarm: Boolean(profile.alarm), scoped: (profile.initialFields ?? []).some(field => target[field]) })
    if (!channels.has(key)) channels.set(key, new Map())
    const counts = channels.get(key)
    counts.set(profile, (counts.get(profile) ?? 0) + 1)
  }
  const catalogs = new Map()
  const questions = new Map()

  function catalogStats(code, scope) {
    const key = JSON.stringify([code, ...SCOPE_FIELDS.map(field => scope[field] ?? '')])
    if (!catalogs.has(key)) {
      const rows = matchingRows(dataset.catalog.get(code), scope)
      const { prior, bestEvidence } = getScopeStats(dataset, code, scope)
      const correct = bestEvidence ? rows.filter(row => row.name === bestEvidence.name && evidenceApplies(bestEvidence, row)).length : 0
      catalogs.set(key, {
        key, rows, scope, entropy: prior.entropy, labelConfidence: prior.confidence,
        groundedConfidence: rows.length ? correct / rows.length : 0,
      })
    }
    return catalogs.get(key)
  }

  function observations(state, action, current) {
    const context = contextKey(state.initialContext)
    const key = JSON.stringify([current.key, action, context])
    if (!questions.has(key)) {
      const profiles = channels.get(context) ?? new Map()
      const branches = new Map()
      const requested = action === 'ask_scope' ? SCOPE_FIELDS : [action.slice(4)]
      for (const [profile, weight] of profiles) {
        for (const row of current.rows) {
          const field = action === 'lookup_alarm'
            ? (!profile.alarmMissing && profile.alarm)
            : requested.find(candidate => !state.scope[candidate] && profile.replies.includes(candidate) && row[candidate])
          if (!field || state.scope[field] || !row[field]) continue
          const next = catalogStats(state.code, { ...state.scope, [field]: row[field] })
          branches.set(next, (branches.get(next) ?? 0) + weight)
        }
      }
      const total = current.rows.length * [...profiles.values()].reduce((sum, weight) => sum + weight, 0)
      questions.set(key, [...branches].map(([branch, count]) => ({ branch, probability: count / total })))
    }
    return questions.get(key)
  }

  function policy({ kind, minConfidence, cutoff }) {
    return state => {
      const current = catalogStats(state.code, state.scope)
      const expectedStop = ({ groundedConfidence }) => Math.max(OUTCOME_REWARDS.abstain,
        groundedConfidence < minConfidence ? -Infinity
          : groundedConfidence * OUTCOME_REWARDS.correct + (1 - groundedConfidence) * OUTCOME_REWARDS.wrong
          - (state.manualLookedUp ? 0 : COSTS.manual))
      const value = kind === 'entropy' ? evidence => -evidence.entropy : expectedStop
      const base = value(current)
      let bestAction = null
      let bestScore = cutoff
      for (const action of state.actions) {
        if (action !== 'lookup_alarm' && !action.startsWith('ask_')) continue
        const cost = action === 'lookup_alarm' ? COSTS.alarm : COSTS.clarification
        const gain = observations(state, action, current)
          .reduce((sum, { branch, probability }) => sum + probability * (value(branch) - base), 0)
        const score = gain / cost
        if (score > bestScore) {
          bestScore = score
          bestAction = action
        }
      }
      if (bestAction) return bestAction
      if (expectedStop(current) > OUTCOME_REWARDS.abstain) {
        if (state.actions.includes('diagnose')) return 'diagnose'
        if (state.actions.includes('lookup_manual')) return 'lookup_manual'
      }
      return 'abstain'
    }
  }

  async function calibrate(kind, budget) {
    const candidates = []
    for (const minConfidence of [0.57, 0.7, 0.85]) {
      for (const cutoff of [0, 0.5, 1, 2, 5]) {
        const settings = { kind, minConfidence, cutoff }
        const metrics = await evaluatePolicy(dataset, dataset.splits.validation, budget, policy(settings))
        candidates.push({ settings, metrics })
      }
    }
    candidates.sort((a, b) => b.metrics.meanReward - a.metrics.meanReward)
    const selected = new Set([candidates[0]])
    for (const measure of ['meanClarifications', 'meanCost']) {
      const ordered = candidates.toSorted((a, b) => a.metrics[measure] - b.metrics[measure])
      selected.add(ordered[0])
      selected.add(candidates.find(row => row.metrics[measure] === ordered.at(-1).metrics[measure]))
    }
    return [...selected].map(({ settings, metrics }) => ({
      settings,
      validationReward: metrics.meanReward,
      validationClarifications: metrics.meanClarifications,
      validationCost: metrics.meanCost,
    }))
  }

  return { policy, calibrate, catalogStats, observations }
}
