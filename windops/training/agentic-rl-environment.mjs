import { createHash } from 'node:crypto'
import { buildFaultAmbiguityIndex } from '../core/ambiguity-entropy-gate.mjs'
import { buildWindOpsSafetyGate } from '../core/safety-gate.mjs'
import { runTool } from '../tools/executor.mjs'
import { getToolSpec, TOOL_RISK } from '../tools/tool-registry.mjs'

export const SCOPE_FIELDS = ['model', 'brand', 'site']
const ASK_ACTIONS = SCOPE_FIELDS.map(field => `ask_${field}`)
const compareNames = new Intl.Collator('zh-Hans-CN').compare
export const MAX_STEPS = 5
export const REPLAY_VERSION = 'windops-agentic-rl-replay-v2'
export const COSTS = Object.freeze({ clarification: 0.12, manual: 0.04, alarm: 0.09 })
export const OUTCOME_REWARDS = Object.freeze({ correct: 1, wrong: -2, abstain: -0.3 })

// Scope values are index metadata. Availability and alarm payloads are simulated.
const PROFILES = [
  { id: 'model', replies: ['model'], alarm: null },
  { id: 'brand-site', replies: ['brand', 'site'], alarm: 'model' },
  { id: 'site', replies: ['site'], alarm: 'brand' },
  { id: 'all', replies: SCOPE_FIELDS, alarm: null, initialFields: ['brand'] },
  { id: 'alarm-only', replies: [], alarm: 'model' },
  { id: 'unavailable', replies: [], alarm: 'model', alarmMissing: true },
]

export function splitBucket(key, seed) {
  return createHash('sha256').update(JSON.stringify([seed, key])).digest().readUInt32BE() / 2 ** 32
}

export function scopeValue(value) {
  const text = String(value ?? '').trim().replace(/\s+/g, '')
  return /^(?:待补充|未知|不详|xxx|n\/?a|[-/]+)$/i.test(text) ? '' : text
}

export function normalizeReplayCode(value) {
  return String(value ?? '').replace(/\s+/g, '').toUpperCase()
}

export function normalizeReplayName(value) {
  return String(value ?? '').replace(/\s+/g, '').replace(/[。；;，,]+$/g, '')
}

export function buildReplayDataset(records, seed, { includeCitationOnly = false } = {}) {
  const catalog = new Map()
  const seen = new Set()
  for (const record of records) {
    const code = normalizeReplayCode(record.code)
    const name = normalizeReplayName(record.name)
    const source = String(record.source ?? '').trim()
    if (!code || !name || !source) continue
    const scope = Object.fromEntries(SCOPE_FIELDS.map(field => [field, scopeValue(record[field])]))
    const key = JSON.stringify([code, name, scope])
    if (seen.has(key)) continue
    seen.add(key)
    if (!catalog.has(code)) catalog.set(code, [])
    catalog.get(code).push({ code, name, source, ...scope })
  }

  const index = buildFaultAmbiguityIndex(records)
  const splits = { train: [], validation: [], test: [] }
  for (const [code, rows] of catalog) {
    if (summarize(rows).entropy === 0
      && !(includeCitationOnly && rows.some(target => rows.some(answer => !evidenceApplies(answer, target))))) continue
    const bucket = splitBucket(code, seed)
    const episodes = bucket < 0.7 ? splits.train : bucket < 0.85 ? splits.validation : splits.test
    for (const target of rows) {
      for (const profile of PROFILES) episodes.push({ target, profile })
    }
  }
  return { catalog, index, splits, scopeStats: new Map() }
}

export function matchingRows(rows, scope) {
  return rows.filter(row => Object.entries(scope).every(([field, value]) => row[field] === value))
}

function summarize(rows) {
  const counts = new Map()
  for (const row of rows) counts.set(row.name, (counts.get(row.name) || 0) + 1)
  const ranked = [...counts].sort(([aName, a], [bName, b]) => b - a || compareNames(aName, bName))
  let entropy = 0
  for (const [, count] of ranked) {
    const probability = count / rows.length
    entropy -= probability * Math.log2(probability)
  }
  return {
    entropy,
    confidence: ranked.length ? ranked[0][1] / rows.length : 0,
    bestName: ranked[0]?.[0] ?? '',
  }
}

function informationGain(rows, field, entropy) {
  const groups = new Map()
  for (const row of rows) {
    const value = row[field]
    if (!groups.has(value)) groups.set(value, [])
    groups.get(value).push(row)
  }
  let remaining = 0
  for (const [value, group] of groups) {
    remaining += group.length / rows.length * (value ? summarize(group).entropy : entropy)
  }
  return Math.max(0, entropy - remaining)
}

export function getScopeStats(dataset, code, scope) {
  const key = JSON.stringify([code, ...SCOPE_FIELDS.map(field => scope[field] ?? '')])
  if (!dataset.scopeStats.has(key)) {
    const rows = matchingRows(dataset.catalog.get(code), scope)
    const prior = summarize(rows)
    const gain = Object.freeze(Object.fromEntries(
      SCOPE_FIELDS.map(field => [field, informationGain(rows, field, prior.entropy)]),
    ))
    const bestEvidence = rows.find(row => row.name === prior.bestName)
    dataset.scopeStats.set(key, { prior, gain, bestEvidence })
  }
  return dataset.scopeStats.get(key)
}

export function evidenceApplies(answer, target) {
  return answer.brand === target.brand && (target.model ? answer.model === target.model : answer.site === target.site)
}

export function createReplayEnvironment(dataset, episode, askBudget, { interactive = false } = {}) {
  const { target, profile, recorded } = episode
  const code = target.code
  const query = `故障码 ${code} 是什么？`
  const safety = buildWindOpsSafetyGate(query, { missing: [] })
  const rows = dataset.catalog.get(code)
  const scope = recorded
    ? { ...recorded.initialScope }
    : Object.fromEntries((profile.initialFields ?? []).filter(field => target[field]).map(field => [field, target[field]]))
  const hasAlarm = Boolean(recorded ? recorded.alarmSnapshot : profile.alarm)
  const initialContext = { hasAlarm, scoped: Object.keys(scope).length > 0 }
  const asked = new Set()
  let evidence = null
  let manualLookedUp = false
  let toolCalls = 0
  let clarifications = 0
  let alarmRead = false
  let unavailableReplies = 0
  let cost = 0
  let result = null
  const trace = []

  function observe() {
    const { prior, gain, bestEvidence } = getScopeStats(dataset, code, scope)
    const grounded = evidence?.includes(bestEvidence)
    const actions = result ? [] : ['abstain']
    if (!result) {
      if (grounded) actions.unshift('diagnose')
      if (trace.length < MAX_STEPS - 1) {
        if (!manualLookedUp) actions.push('lookup_manual')
        if (hasAlarm && !alarmRead) actions.push('lookup_alarm')
        if (clarifications < askBudget) {
          if (!asked.has('ask_scope') && SCOPE_FIELDS.some(field => !scope[field])) actions.push('ask_scope')
          for (const field of SCOPE_FIELDS) {
            if (!scope[field] && !asked.has(`ask_${field}`)) actions.push(`ask_${field}`)
          }
        }
      }
    }
    return {
      code,
      query,
      scope: { ...scope },
      initialContext,
      priorConfidence: prior.confidence,
      entropy: prior.entropy,
      gain,
      confidence: grounded ? prior.confidence : 0,
      bestEvidence: grounded ? { ...bestEvidence } : null,
      alarmAvailable: hasAlarm && !alarmRead,
      manualLookedUp,
      unavailableReplies,
      remainingSteps: MAX_STEPS - trace.length,
      remainingClarifications: askBudget - clarifications,
      safetyDecision: safety.decision,
      actions,
    }
  }

  async function readTool(name, args, connector) {
    if (safety.canExecuteControl || getToolSpec(name)?.risk !== TOOL_RISK.READ_ONLY) {
      throw new Error(`Replay tool must be read-only: ${name}`)
    }
    const output = await runTool({ name, arguments: args }, { connectors: { [name]: connector } })
    if (!output.executed) throw new Error(`Replay tool did not execute: ${name}`)
    // Elapsed time does not affect the policy or the reproducible trajectory.
    const { durationMs, ...tool } = output.observation
    return { value: output.result, tool }
  }

  let currentState = observe()

  function replyOptions(action) {
    const requested = action === 'ask_scope' ? SCOPE_FIELDS : ASK_ACTIONS.includes(action) ? [action.slice(4)] : []
    return requested.filter(field => !scope[field]).flatMap(field => {
      const value = recorded ? recorded.clarifications[field] : profile.replies.includes(field) && target[field]
      return value ? [{ field, value }] : []
    })
  }

  async function step(action, reply) {
    const state = currentState
    if (!state.actions.includes(action)) throw new Error(`Invalid replay action: ${action}`)
    let observation = null
    let stepReward = 0
    if (action === 'diagnose' || action === 'abstain') {
      const answer = action === 'diagnose' ? state.bestEvidence : null
      const evidenceScopeMatches = answer ? evidenceApplies(answer, target) : null
      const nameMatches = answer ? answer.name === target.name : null
      const outcome = answer ? (nameMatches && evidenceScopeMatches ? 'correct' : 'wrong') : 'abstain'
      stepReward = OUTCOME_REWARDS[outcome]
      result = { outcome, answer, nameMatches, evidenceScopeMatches, clarifications, toolCalls, cost }
    } else if (action === 'lookup_manual') {
      observation = await readTool('retrieve_sop', { system: 'fault_code', component: code }, () => matchingRows(rows, scope))
      evidence = observation.value
      manualLookedUp = true
      toolCalls++
      stepReward = -COSTS.manual
    } else if (action === 'lookup_alarm') {
      const snapshot = recorded ? { ...recorded.alarmSnapshot.scope } : {}
      if (!recorded && !profile.alarmMissing && target[profile.alarm]) snapshot[profile.alarm] = target[profile.alarm]
      observation = await readTool('query_active_alarms', { turbine_id: 'offline-replay', window: 'saved' }, () => snapshot)
      for (const [field, value] of Object.entries(observation.value)) {
        if (!scope[field]) scope[field] = value
      }
      alarmRead = true
      toolCalls++
      stepReward = -COSTS.alarm
    } else if (action === 'ask_scope' || ASK_ACTIONS.includes(action)) {
      const available = replyOptions(action)
      const supplied = interactive ? available.find(option => option.field === reply) : available[0]
      if (interactive && reply !== 'unknown' && !supplied) throw new Error('Invalid clarification reply')
      observation = supplied ?? { unavailable: true }
      if (supplied) scope[supplied.field] = supplied.value
      else unavailableReplies++
      asked.add(action)
      clarifications++
      stepReward = -COSTS.clarification
    }

    if (!result) cost -= stepReward
    trace.push({ action, observation, reward: stepReward })
    currentState = observe()
    return { reward: stepReward, done: result !== null, state: currentState }
  }

  return { observe: () => currentState, step, replyOptions, trace, get result() { return result } }
}
