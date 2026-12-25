// ⑦ 反馈层 · SFT / Preference / RL 样本导出
// 把线上 trace + 质量门禁 + 工具 Observation 转成可回放训练样本。
// 只负责结构化导出，不负责写文件或自动入池。

import { auditRequiredToolCoverage, buildRequiredToolList } from '../core/required-tool-list.mjs'
import { evaluateWindOpsQualityGate } from './quality-gate.mjs'
import { buildWindOpsVersionBinding } from './governance-versions.mjs'
import { redactWindOpsPayload } from './redaction.mjs'

export const WINDOPS_SAMPLE_VERSION = 'windops-sample-v1'

export function exportWindOpsTrainingSamples({
  query = '',
  answer = '',
  architecture = null,
  trace = null,
  toolObservations = [],
  judge = null,
  now = () => Date.now(),
} = {}) {
  const resolvedTrace = trace || architecture?.trace || {}
  const caseInfo = architecture?.case || resolvedTrace.case || {}
  const planner = architecture?.planner || { steps: resolvedTrace.planSteps || [] }
  const normalizedToolObservations = normalizeToolObservations(toolObservations)
  const requiredToolList = architecture?.required_tool_list || resolvedTrace.requiredToolList || buildRequiredToolList({
    query,
    caseInfo,
    safetyGate: architecture?.safety_gate || {},
    ambiguityGate: architecture?.ambiguity_gate || resolvedTrace.ambiguityGate || {},
    llmWiki: architecture?.llm_wiki || null,
  })
  const requiredToolAudit = auditRequiredToolCoverage({
    requiredToolList,
    toolObservations: normalizedToolObservations,
    architecture,
    trace: resolvedTrace,
    answer,
  })
  const qualityGate = buildEffectiveQualityGate({
    architecture,
    trace: resolvedTrace,
    caseInfo,
    planner,
    requiredToolAudit,
    answer,
  })
  const sampleId = buildSampleId({ query, answer, caseId: caseInfo.id || resolvedTrace.caseId, qualityGate })
  const route = qualityGate.route || routeFromQualityGate(qualityGate)
  const versionBinding = buildWindOpsVersionBinding({
    qualityGateVersion: qualityGate.version || '',
    sampleVersion: WINDOPS_SAMPLE_VERSION,
  })
  const rlTrajectory = buildRlTrajectory({
    query,
    answer,
    architecture,
    trace: resolvedTrace,
    caseInfo,
    planner,
    qualityGate,
    requiredToolList,
    requiredToolAudit,
    versionBinding,
    toolObservations: normalizedToolObservations,
  })
  const sftMessages = qualityGate.trainingEligible
    ? buildSftMessages({ query, answer, toolObservations: normalizedToolObservations })
    : null
  const preferencePair = qualityGate.status && qualityGate.status !== 'passed'
    ? buildPreferencePair({ query, answer, qualityGate, judge, route })
    : null

  const sample = {
    sampleVersion: WINDOPS_SAMPLE_VERSION,
    sampleId,
    createdAt: now(),
    caseId: caseInfo.id || resolvedTrace.caseId || '',
    route,
    sampleRoute: {
      sft: Boolean(sftMessages),
      preference: Boolean(preferencePair),
      rl: true,
      hardCase: route === 'difficult_case_pool',
    },
    sftMessages,
    preferencePair,
    rlTrajectory,
    metadata: {
      versionBinding,
      qualityGateVersion: qualityGate.version || '',
      qualityGateStatus: qualityGate.status || '',
      reward: qualityGate.reward || null,
      requiredToolList,
      requiredToolAudit,
      judge,
      redaction: null,
    },
  }
  const redacted = redactWindOpsPayload(sample)
  redacted.value.metadata.redaction = redacted.summary
  return redacted.value
}

function buildEffectiveQualityGate({ architecture, trace, caseInfo, planner, requiredToolAudit, answer }) {
  if (architecture) {
    return evaluateWindOpsQualityGate({
      grounding: architecture.grounding || trace.grounding || null,
      safetyGate: architecture.safety_gate || {},
      plan: planner,
      queryRewrite: caseInfo.queryRewrite || null,
      requiredToolAudit,
      answer,
    })
  }
  const base = trace.qualityGate || {}
  if (!requiredToolAudit) return base
  return mergeRequiredToolAudit(base, requiredToolAudit)
}

function mergeRequiredToolAudit(baseGate = {}, requiredToolAudit = null) {
  const checks = Array.isArray(baseGate.checks) ? [...baseGate.checks] : []
  const penalties = Array.isArray(baseGate.reward?.penalties) ? [...baseGate.reward.penalties] : []
  if (requiredToolAudit?.status === 'pass') {
    checks.push({ id: 'required_tool_list', status: 'pass', detail: `必需工具/能力覆盖 ${requiredToolAudit.coveredCount}/${requiredToolAudit.requiredCount}` })
  } else if (requiredToolAudit?.status === 'warning') {
    checks.push({ id: 'required_tool_list', status: 'warning', detail: '必需工具覆盖不完整，进入灰池复核。' })
    penalties.push({ id: 'P_required_tool_partial', value: -0.2 })
  } else if (requiredToolAudit?.status === 'fail') {
    checks.push({ id: 'required_tool_list', status: 'fail', detail: '关键必需工具未覆盖。' })
    penalties.push({ id: 'P_no_tool', value: -0.35 })
  }
  const hasFail = checks.some(check => check.status === 'fail')
  const hasWarning = checks.some(check => check.status === 'warning')
  const route = hasFail ? 'difficult_case_pool' : hasWarning ? 'gray_review_pool' : 'candidate_training_pool'
  const baseReward = Number.isFinite(baseGate.reward?.base) ? baseGate.reward.base : 1
  return {
    ...baseGate,
    status: hasFail ? 'rejected' : hasWarning ? 'needs_review' : 'passed',
    route,
    trainingEligible: !hasFail && !hasWarning,
    checks,
    reward: {
      base: baseReward,
      total: Math.max(0, round(baseReward + penalties.reduce((sum, item) => sum + item.value, 0))),
      penalties,
    },
  }
}

function buildSftMessages({ query, answer, toolObservations }) {
  const messages = [
    {
      role: 'system',
      content: '你是 Windrise 风电运维助手。必须基于证据、工具观察和安全边界给出可执行但不越权的现场建议。',
    },
    { role: 'user', content: String(query || '').trim() },
  ]
  if (toolObservations.length) {
    messages.push({
      role: 'assistant',
      tool_calls: toolObservations.map(observation => ({
        id: observation.toolCallId,
        type: 'function',
        function: {
          name: observation.toolName,
          arguments: JSON.stringify({ argumentKeys: observation.argumentKeys || [] }),
        },
      })),
    })
    for (const observation of toolObservations) {
      messages.push({
        role: 'tool',
        tool_call_id: observation.toolCallId,
        name: observation.toolName,
        content: JSON.stringify(compactToolObservation(observation)),
      })
    }
  }
  messages.push({ role: 'assistant', content: String(answer || '').trim() })
  return messages
}

function buildPreferencePair({ query, answer, qualityGate, judge, route }) {
  const failedChecks = (qualityGate.checks || [])
    .filter(check => check.status === 'fail' || check.status === 'warning')
    .map(check => ({ id: check.id, status: check.status, detail: check.detail }))
  return {
    prompt: String(query || '').trim(),
    chosen: null,
    rejected: String(answer || '').trim(),
    route,
    failedChecks,
    reward: qualityGate.reward || null,
    judge,
  }
}

function buildRlTrajectory({ query, answer, architecture, trace, caseInfo, planner, qualityGate, requiredToolList, requiredToolAudit, versionBinding, toolObservations }) {
  return {
    state: {
      query: String(query || '').trim(),
      case: compactCase(caseInfo),
      queryRewrite: trace.queryRewrite || caseInfo.queryRewrite || null,
      ambiguityGate: trace.ambiguityGate || architecture?.ambiguity_gate || null,
      safetyDecision: trace.safetyDecision || architecture?.safety_gate?.decision || '',
      requiredToolList,
    },
    actions: buildTrajectoryActions(planner, toolObservations),
    observations: buildTrajectoryObservations({ architecture, trace, toolObservations, requiredToolAudit }),
    finalAnswer: String(answer || '').trim(),
    reward: qualityGate.reward || null,
    versionBinding,
    qualityGate: {
      version: qualityGate.version || '',
      status: qualityGate.status || '',
      route: qualityGate.route || routeFromQualityGate(qualityGate),
      checks: qualityGate.checks || [],
      requiredToolAudit,
    },
  }
}

function buildTrajectoryActions(planner, toolObservations) {
  const planActions = (planner.steps || []).map(step => ({
    type: 'planner_step',
    id: step.id,
    status: step.status,
    title: step.title || '',
    tool: step.tool || '',
  }))
  const toolActions = toolObservations.map(observation => ({
    type: 'tool_call',
    id: observation.toolCallId,
    tool: observation.toolName,
    outcome: observation.outcome,
  }))
  return [...planActions, ...toolActions]
}

function buildTrajectoryObservations({ architecture, trace, toolObservations, requiredToolAudit }) {
  const observations = []
  if (architecture?.llm_wiki) {
    observations.push({
      type: 'llm_wiki',
      hit: architecture.llm_wiki.hit,
      citations: (architecture.llm_wiki.citations || []).map(citation => ({
        id: citation.id,
        source: citation.source,
        tier: citation.tier,
        scopeMatched: citation.scopeMatched,
      })),
    })
  }
  if (architecture?.grounding || trace.grounding) {
    observations.push({ type: 'grounding', value: architecture?.grounding || trace.grounding })
  }
  if (requiredToolAudit) {
    observations.push({ type: 'required_tool_audit', value: requiredToolAudit })
  }
  for (const observation of toolObservations) {
    observations.push({ type: 'tool_observation', value: compactToolObservation(observation) })
  }
  return observations
}

function normalizeToolObservations(items) {
  return (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      toolCallId: String(item.toolCallId || ''),
      toolName: String(item.toolName || ''),
      system: String(item.system || ''),
      schemaVersion: String(item.schemaVersion || ''),
      mode: String(item.mode || ''),
      risk: String(item.risk || ''),
      outcome: String(item.outcome || ''),
      executed: Boolean(item.executed),
      degraded: Boolean(item.degraded),
      attempts: Number.isFinite(item.attempts) ? item.attempts : null,
      fallbackStrategy: String(item.fallbackStrategy || ''),
      safetyDecision: String(item.safetyDecision || ''),
      missingSafetyChecks: Array.isArray(item.missingSafetyChecks) ? item.missingSafetyChecks : [],
      idempotencyKey: String(item.idempotencyKey || ''),
      argumentKeys: Array.isArray(item.argumentKeys) ? item.argumentKeys.map(key => String(key)).sort() : [],
      error: String(item.error || ''),
    }))
    .filter(item => item.toolCallId && item.toolName)
}

function compactToolObservation(observation) {
  return {
    toolCallId: observation.toolCallId,
    toolName: observation.toolName,
    schemaVersion: observation.schemaVersion,
    outcome: observation.outcome,
    executed: observation.executed,
    degraded: observation.degraded,
    attempts: observation.attempts,
    fallbackStrategy: observation.fallbackStrategy,
    safetyDecision: observation.safetyDecision,
    missingSafetyChecks: observation.missingSafetyChecks,
    idempotencyKey: observation.idempotencyKey,
    argumentKeys: observation.argumentKeys,
    error: observation.error,
  }
}

function compactCase(caseInfo = {}) {
  return {
    id: caseInfo.id || '',
    turbineId: caseInfo.turbineId || '',
    windFarmId: caseInfo.windFarmId || '',
    windFarmName: caseInfo.windFarmName || '',
    models: caseInfo.models || [],
    system: caseInfo.system || '',
    component: caseInfo.component || '',
    faultCode: caseInfo.faultCode || '',
    confidence: caseInfo.confidence ?? null,
  }
}

function routeFromQualityGate(qualityGate = {}) {
  if (qualityGate.route) return qualityGate.route
  if (qualityGate.status === 'passed') return 'candidate_training_pool'
  if (qualityGate.status === 'rejected') return 'difficult_case_pool'
  return 'gray_review_pool'
}

function buildSampleId({ query, answer, caseId, qualityGate }) {
  return `sample:${caseId || 'case:unknown'}:${stableHash([
    query,
    answer,
    qualityGate?.version || '',
    qualityGate?.status || '',
  ].join('|'))}`
}

function stableHash(value) {
  const text = String(value || '')
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash) ^ text.charCodeAt(i)
  return (hash >>> 0).toString(36)
}

function round(value) {
  return Math.round(value * 1000) / 1000
}
