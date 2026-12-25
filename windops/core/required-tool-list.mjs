// ④ 模型应用层 · Required Tool List / Planner 覆盖审计
// 从场景推导必须覆盖的工具能力，并在训练导出时校验真实工具 Observation。
// 对应项目文档中的 required_tool_list、工具白名单和数据飞轮 Tool 使用率门禁。

import { WIND_OPS_TOOL_REGISTRY, getToolSpec } from '../tools/tool-registry.mjs'

export const WINDOPS_REQUIRED_TOOL_LIST_VERSION = 'windops-required-tools-v1'

const EXPLICIT_MISSING_DATA_PATTERN = /待补充|无法确认|暂不可确认|需补充|需要补充|需人工核实|先补充|缺少|未提供|无可用|未接入|不能确认/
const ASSERTIVE_DIAGNOSIS_PATTERN = /最可能|判断为|结论|直接|立即|建议执行|可以复位|可以启动|可以改参数|按.+处理/

export function buildRequiredToolList({
  query = '',
  caseInfo = {},
  safetyGate = {},
  ambiguityGate = {},
  llmWiki = null,
} = {}) {
  const text = String(query || '')
  const blockedByAmbiguity = ambiguityGate?.decision === 'clarify_before_retrieval'
  const items = []

  if (blockedByAmbiguity) {
    items.push({
      id: 'clarify_scope_before_retrieval',
      type: 'clarification',
      required: true,
      severity: 'blocking',
      tools: [],
      coveredBy: ['ambiguity_gate'],
      reason: '同一故障码存在跨机型/厂家歧义，检索前必须先澄清范围。',
      missingPrerequisites: ['model_or_vendor_or_wind_farm'],
    })
  }

  const hasFaultScope = hasKnown(caseInfo.faultCode) || hasKnown(caseInfo.system) || /故障码|故障|告警|报警|怎么处理|如何处理|排查|诊断|处置/.test(text)
  if (hasFaultScope && !blockedByAmbiguity) {
    items.push({
      id: 'evidence_retrieval',
      type: 'tool_capability',
      required: true,
      severity: 'critical',
      tools: ['retrieve_sop'],
      coveredBy: ['llm_wiki', 'retrieve_sop'],
      reason: '故障码/现象处置必须先命中故障码表、厂家手册、SOP 或历史工单证据。',
      missingPrerequisites: missingForTool('retrieve_sop', caseInfo),
    })
  }

  if (!blockedByAmbiguity && needsTimeseries(text, caseInfo)) {
    items.push({
      id: 'operating_timeseries',
      type: 'tool',
      required: true,
      severity: 'important',
      tools: ['get_operating_timeseries'],
      coveredBy: ['get_operating_timeseries'],
      reason: '用户提到 SCADA/CMS/趋势/运行量，回答应引用运行曲线或明确说明缺少数据。',
      missingPrerequisites: missingForTool('get_operating_timeseries', caseInfo),
    })
  }

  if (!blockedByAmbiguity && needsAlarmSnapshot(text, safetyGate)) {
    items.push({
      id: 'active_alarm_snapshot',
      type: 'tool',
      required: true,
      severity: 'important',
      tools: ['query_active_alarms'],
      coveredBy: ['query_active_alarms'],
      reason: '涉及当前告警、伴随告警或复位/启停机前判断，必须核对活动告警快照或说明缺口。',
      missingPrerequisites: missingForTool('query_active_alarms', caseInfo),
    })
  }

  if (!blockedByAmbiguity && /历史|复发|同类|案例|工单|闭环|曾经|上次/.test(text)) {
    items.push({
      id: 'work_order_history',
      type: 'tool',
      required: true,
      severity: 'important',
      tools: ['search_work_orders'],
      coveredBy: ['search_work_orders'],
      reason: '用户需要历史案例/复发判断时，应检索已关闭工单或明确说明工单缺失。',
      missingPrerequisites: missingForTool('search_work_orders', caseInfo),
    })
  }

  if (!blockedByAmbiguity && /备件|物料|库存|更换|清单|领料|型号/.test(text)) {
    items.push({
      id: 'spare_parts_readiness',
      type: 'tool',
      required: true,
      severity: 'important',
      tools: ['check_spare_parts'],
      coveredBy: ['check_spare_parts', 'build_spare_parts_list'],
      reason: '备件/更换类回答需要备件库或本地草稿支撑，不能编造库存状态。',
      missingPrerequisites: missingForTool('check_spare_parts', caseInfo),
    })
  }

  if (!blockedByAmbiguity && /派单|开工单|生成.*工单|维修单|闭环单|处置单/.test(text)) {
    items.push({
      id: 'work_order_draft',
      type: 'tool',
      required: true,
      severity: 'critical',
      tools: ['create_work_order_draft'],
      coveredBy: ['create_work_order_draft'],
      reason: '工单草稿必须通过 EAM/CMMS 草稿工具生成或明确降级为本地草稿。',
      missingPrerequisites: missingForTool('create_work_order_draft', caseInfo),
    })
  }

  const riskActions = Array.isArray(safetyGate?.riskActions) ? safetyGate.riskActions : []
  if (!blockedByAmbiguity && riskActions.includes('远程复位/启停机')) {
    items.push({
      id: 'remote_reset_advice',
      type: 'tool',
      required: true,
      severity: 'critical',
      tools: ['build_remote_reset_suggestion'],
      coveredBy: ['build_remote_reset_suggestion'],
      reason: '复位/启停机只能生成建议和安全校验清单，不能绕过高风险工具治理。',
      missingPrerequisites: missingForTool('build_remote_reset_suggestion', caseInfo),
    })
  }

  if (!blockedByAmbiguity && riskActions.includes('参数调整/屏蔽保护')) {
    items.push({
      id: 'parameter_change_advice',
      type: 'tool',
      required: true,
      severity: 'critical',
      tools: ['build_parameter_change_suggestion'],
      coveredBy: ['build_parameter_change_suggestion'],
      reason: '参数调整/屏蔽保护必须走仅建议模式，并绑定审批、备份和回退方案。',
      missingPrerequisites: missingForTool('build_parameter_change_suggestion', caseInfo),
    })
  }

  return {
    version: WINDOPS_REQUIRED_TOOL_LIST_VERSION,
    allowedTools: WIND_OPS_TOOL_REGISTRY.map(tool => tool.name),
    requiredTools: dedupeItems(items),
    knownEvidence: {
      llmWikiHit: llmWiki?.hit || '',
      citationCount: Array.isArray(llmWiki?.citations) ? llmWiki.citations.length : 0,
    },
    plannerPolicy: {
      maxSteps: 8,
      unknownToolAllowed: false,
      repeatedToolAllowed: false,
      highRiskDirectExecutionAllowed: false,
    },
  }
}

export function auditRequiredToolCoverage({
  requiredToolList = null,
  toolObservations = [],
  architecture = null,
  trace = null,
  answer = '',
} = {}) {
  const list = requiredToolList || architecture?.required_tool_list || trace?.requiredToolList || null
  const requiredTools = Array.isArray(list?.requiredTools) ? list.requiredTools : []
  const observations = normalizeObservations(toolObservations)
  const observedTools = new Set(observations.map(item => item.toolName).filter(Boolean))
  const llmWiki = architecture?.llm_wiki || {}
  const llmWikiCovered = Boolean(
    (llmWiki.hit === 'L1' || llmWiki.hit === 'L2') &&
    Array.isArray(llmWiki.citations) &&
    llmWiki.citations.length > 0,
  )
  const text = String(answer || '')
  const hasMissingDataNote = EXPLICIT_MISSING_DATA_PATTERN.test(text)
  const hasAssertiveDiagnosis = ASSERTIVE_DIAGNOSIS_PATTERN.test(text)
  const results = requiredTools.map(item => {
    const coveredByTool = (item.coveredBy || item.tools || []).some(name => observedTools.has(name))
    const coveredByLlmWiki = (item.coveredBy || []).includes('llm_wiki') && llmWikiCovered
    const coveredByAmbiguity = item.id === 'clarify_scope_before_retrieval' &&
      (architecture?.ambiguity_gate?.decision === 'clarify_before_retrieval' || trace?.ambiguityGate?.decision === 'clarify_before_retrieval')
    const covered = Boolean(coveredByTool || coveredByLlmWiki || coveredByAmbiguity)
    const missingPrerequisites = Array.isArray(item.missingPrerequisites) ? item.missingPrerequisites : []
    const canDeferWithNote = missingPrerequisites.length > 0 && hasMissingDataNote
    const missing = !covered && !canDeferWithNote
    const status = covered
      ? 'covered'
      : canDeferWithNote
        ? 'deferred_with_missing_data_note'
        : missingPrerequisites.length
          ? 'missing_prerequisites'
          : 'missing_tool_observation'
    return {
      ...item,
      status,
      covered,
      coverage: {
        observedTools: [...observedTools].sort(),
        llmWikiCovered: item.id === 'evidence_retrieval' ? llmWikiCovered : undefined,
        explicitMissingDataNote: hasMissingDataNote,
      },
      missing,
    }
  })

  const missing = results.filter(item => item.missing)
  const hardMissing = missing.filter(item => item.severity === 'critical' || (item.id === 'evidence_retrieval' && hasAssertiveDiagnosis))
  const status = hardMissing.length ? 'fail' : missing.length ? 'warning' : 'pass'
  return {
    version: list?.version || WINDOPS_REQUIRED_TOOL_LIST_VERSION,
    status,
    requiredCount: requiredTools.length,
    coveredCount: results.filter(item => item.covered || item.status === 'deferred_with_missing_data_note').length,
    missingCount: missing.length,
    observedTools: [...observedTools].sort(),
    results,
    missingRequiredTools: missing.map(item => ({
      id: item.id,
      tools: item.tools || [],
      severity: item.severity,
      reason: item.reason,
      missingPrerequisites: item.missingPrerequisites || [],
      status: item.status,
    })),
  }
}

function needsTimeseries(text, caseInfo = {}) {
  return Boolean(
    (Array.isArray(caseInfo.operatingSignals) && caseInfo.operatingSignals.length > 0) ||
    /SCADA|CMS|趋势|曲线|电压|电流|温度|振动|转速|功率|液压|压力|近\d+|分钟|小时/.test(text),
  )
}

function needsAlarmSnapshot(text, safetyGate = {}) {
  const riskActions = Array.isArray(safetyGate?.riskActions) ? safetyGate.riskActions : []
  return Boolean(/伴随告警|当前告警|活动告警|告警快照|报警|复位|启机|启动|停机/.test(text) || riskActions.length)
}

function missingForTool(toolName, caseInfo = {}) {
  const spec = getToolSpec(toolName)
  if (!spec) return []
  const missing = []
  for (const key of spec.requiredArgs || []) {
    if (key === 'turbine_id' && !hasKnown(caseInfo.turbineId)) missing.push('turbine_id')
    else if (key === 'system' && !hasKnown(caseInfo.system)) missing.push('system')
    else if (key === 'component' && !hasKnown(caseInfo.component)) missing.push('component')
    else if (key === 'fault_code' && !hasKnown(caseInfo.faultCode)) missing.push('fault_code')
    else if (key === 'window' && !hasKnown(caseInfo.timeWindow)) missing.push('window')
    else if (key === 'points' && !(Array.isArray(caseInfo.operatingSignals) && caseInfo.operatingSignals.length)) missing.push('points')
    else if (key === 'parameter' && !caseInfo.parameter) missing.push('parameter')
  }
  return [...new Set(missing)]
}

function hasKnown(value) {
  return Boolean(value && value !== '待补充' && value !== '待识别')
}

function normalizeObservations(items) {
  return (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      toolName: String(item.toolName || item.name || ''),
      outcome: String(item.outcome || ''),
      executed: Boolean(item.executed),
      degraded: Boolean(item.degraded),
    }))
}

function dedupeItems(items) {
  const byId = new Map()
  for (const item of items) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  return [...byId.values()]
}
