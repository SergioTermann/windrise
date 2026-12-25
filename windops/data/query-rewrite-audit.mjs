// ② 数据层 · Query Rewrite Audit
// Windrise 当前用确定性规则做故障 Query 标准化；本模块把抽取结果包装成可审计改写记录。
// 对应项目文档 Query 改写要求：rewritten_query、slots、source_span、rewrite_status、版本字段。

import { SYSTEM_RULES, matchedHighRiskActions } from '../domain.mjs'

export const WINDOPS_REWRITE_VERSION = 'windops-rewrite-v1'
export const WINDOPS_REWRITE_MODEL = 'deterministic-rules+Qwen3.5-9B-compatible-schema'

const UNKNOWN_VALUES = new Set(['', '待补充', '待识别', '未知', 'n/a', 'N/A'])

export function buildQueryRewriteAudit(query = '', context = {}, caseInfo = {}) {
  const originalQuery = String(query || '').trim()
  const slots = {}

  addScalarSlot(slots, 'turbine_id', caseInfo.turbineId, originalQuery, {
    label: '风机ID',
    confidence: 0.95,
    contextValue: context.turbineId,
  })
  addScalarSlot(slots, 'wind_farm_id', caseInfo.windFarmId, originalQuery, {
    label: '风场ID',
    confidence: 0.9,
    contextValue: context.windFarmId,
  })
  addScalarSlot(slots, 'wind_farm_name', caseInfo.windFarmName, originalQuery, {
    label: '风场名称',
    confidence: 0.85,
    contextValue: context.windFarmName,
  })
  addListSlot(slots, 'models', caseInfo.models, originalQuery, {
    label: '机型',
    confidence: 0.9,
    contextValues: context.models,
  })
  addListSlot(slots, 'vendors', caseInfo.vendors, originalQuery, {
    label: '厂家',
    confidence: 0.9,
  })
  addScalarSlot(slots, 'system', caseInfo.system, originalQuery, {
    label: '系统',
    confidence: 0.82,
    sourceSpan: systemSourceSpan(originalQuery, caseInfo.system),
  })
  addScalarSlot(slots, 'component', caseInfo.component, originalQuery, {
    label: '部件',
    confidence: caseInfo.system && caseInfo.system !== '待识别' ? 0.72 : 0,
    sourceSpan: systemSourceSpan(originalQuery, caseInfo.system),
    derived: true,
  })
  addScalarSlot(slots, 'fault_code', caseInfo.faultCode, originalQuery, {
    label: '故障码',
    confidence: 0.96,
  })
  addScalarSlot(slots, 'time_window', caseInfo.timeWindow, originalQuery, {
    label: '运行时间窗',
    confidence: 0.86,
  })
  addListSlot(slots, 'operating_signals', caseInfo.operatingSignals, originalQuery, {
    label: '运行状态/CMS或SCADA趋势',
    confidence: 0.78,
  })
  addListSlot(slots, 'safety_signals', caseInfo.safetySignals, originalQuery, {
    label: '安全前置条件',
    confidence: 0.82,
  })

  const missingSlots = normalizeMissing(caseInfo.missing)
  const slotCoverage = computeSlotCoverage(slots)
  const slotConfidence = averageConfidence(slots)
  const status = !originalQuery
    ? 'skipped'
    : missingSlots.length
      ? 'needs_input'
      : 'success'
  const riskTags = matchedHighRiskActions(originalQuery)
  const rewrittenQuery = buildRewrittenQuery(originalQuery, slots, riskTags)

  return {
    version: WINDOPS_REWRITE_VERSION,
    model: WINDOPS_REWRITE_MODEL,
    promptVersion: 'windops_rewrite_prompt_v1',
    schemaVersion: 'windops_rewrite_schema_v1',
    status,
    originalQuery,
    rewrittenQuery,
    slots,
    riskTags,
    missingSlots,
    quality: {
      status: status === 'success' ? 'pass' : status,
      slotCoverage,
      slotConfidence,
      failedReasons: missingSlots.map(item => `missing:${item}`),
      guards: buildRewriteGuards({ originalQuery, rewrittenQuery, slots }),
    },
  }
}

export function summarizeQueryRewriteForTrace(rewrite = null) {
  if (!rewrite) return null
  return {
    version: rewrite.version || WINDOPS_REWRITE_VERSION,
    status: rewrite.status || 'unknown',
    slotCoverage: rewrite.quality?.slotCoverage ?? null,
    slotConfidence: rewrite.quality?.slotConfidence ?? null,
    missingSlots: Array.isArray(rewrite.missingSlots) ? rewrite.missingSlots : [],
    riskTags: Array.isArray(rewrite.riskTags) ? rewrite.riskTags : [],
  }
}

function addScalarSlot(slots, key, value, query, options = {}) {
  const known = knownValue(value)
  if (!known) return
  const sourceFromContext = knownValue(options.contextValue) && sameComparable(known, options.contextValue)
  const sourceSpan = options.sourceSpan ?? findSourceSpan(query, known)
  slots[key] = {
    label: options.label || key,
    value: known,
    confidence: round(sourceFromContext ? Math.max(options.confidence || 0.75, 0.88) : options.confidence || 0.75),
    source: sourceFromContext ? 'context' : options.derived ? 'derived_from_query' : 'query',
    sourceSpan: sourceFromContext ? '' : sourceSpan,
  }
}

function addListSlot(slots, key, values, query, options = {}) {
  const list = normalizeList(values)
  if (!list.length) return
  const contextValues = normalizeList(options.contextValues)
  slots[key] = {
    label: options.label || key,
    values: list.map(value => {
      const sourceFromContext = contextValues.some(item => sameComparable(value, item))
      return {
        value,
        confidence: round(sourceFromContext ? Math.max(options.confidence || 0.75, 0.88) : options.confidence || 0.75),
        source: sourceFromContext ? 'context' : 'query',
        sourceSpan: sourceFromContext ? '' : findSourceSpan(query, value),
      }
    }),
  }
}

function buildRewrittenQuery(originalQuery, slots, riskTags) {
  const parts = []
  pushSlot(parts, slots.wind_farm_name?.value)
  pushSlot(parts, slots.wind_farm_id?.value && `${slots.wind_farm_id.value}号风场`)
  pushSlot(parts, slots.turbine_id?.value)
  for (const item of slots.models?.values || []) pushSlot(parts, item.value)
  for (const item of slots.vendors?.values || []) pushSlot(parts, item.value)
  pushSlot(parts, slots.system?.value)
  pushSlot(parts, slots.component?.value)
  pushSlot(parts, slots.fault_code?.value && `故障码${slots.fault_code.value}`)
  pushSlot(parts, slots.time_window?.value)
  for (const item of slots.operating_signals?.values || []) pushSlot(parts, item.value)
  if (riskTags.length) pushSlot(parts, `高风险动作:${riskTags.join('/')}`)
  const rewritten = [...new Set(parts)].join(' ')
  return rewritten || originalQuery
}

function buildRewriteGuards({ originalQuery, rewrittenQuery, slots }) {
  const guards = []
  guards.push({
    id: 'length_guard',
    status: rewrittenQuery.length <= Math.max(80, originalQuery.length * 3) ? 'pass' : 'fallback',
  })
  guards.push({
    id: 'no_hallucinated_model',
    status: (slots.models?.values || []).every(item => item.source === 'context' || Boolean(item.sourceSpan)) ? 'pass' : 'fail',
  })
  guards.push({
    id: 'no_hallucinated_fault_code',
    status: !slots.fault_code || slots.fault_code.source === 'context' || Boolean(slots.fault_code.sourceSpan) ? 'pass' : 'fail',
  })
  return guards
}

function systemSourceSpan(query, system) {
  if (!knownValue(system)) return ''
  const rule = SYSTEM_RULES.find(item => item.system === system && item.pattern.test(query))
  return rule ? query.match(rule.pattern)?.[0] || '' : ''
}

function findSourceSpan(query, value) {
  const text = String(query || '')
  const term = String(value || '').trim()
  if (!text || !term) return ''
  if (text.includes(term)) return term
  const normalizedTerm = normalizeComparable(term)
  const tokens = text.match(/[A-Za-z0-9_.()-]+|[\u4e00-\u9fa5]+/g) || []
  for (const token of tokens) {
    if (normalizeComparable(token) === normalizedTerm || normalizeComparable(token).includes(normalizedTerm) || normalizedTerm.includes(normalizeComparable(token))) {
      return token
    }
  }
  const faultNumber = term.match(/\d{2,8}(?:\.\d+)?/)?.[0]
  if (faultNumber && text.includes(faultNumber)) return faultNumber
  return ''
}

function computeSlotCoverage(slots) {
  const required = ['turbine_id', 'system', 'fault_code', 'time_window', 'operating_signals']
  const present = required.filter(key => Boolean(slots[key])).length
  return round(present / required.length)
}

function averageConfidence(slots) {
  const values = []
  for (const slot of Object.values(slots)) {
    if (Number.isFinite(slot.confidence)) values.push(slot.confidence)
    for (const item of slot.values || []) {
      if (Number.isFinite(item.confidence)) values.push(item.confidence)
    }
  }
  return values.length ? round(values.reduce((sum, item) => sum + item, 0) / values.length) : null
}

function normalizeMissing(values) {
  return (Array.isArray(values) ? values : [])
    .map(value => String(value || '').trim())
    .filter(Boolean)
}

function normalizeList(values) {
  return (Array.isArray(values) ? values : [values])
    .map(value => knownValue(value))
    .filter(Boolean)
}

function knownValue(value) {
  const text = String(value || '').trim()
  return UNKNOWN_VALUES.has(text) ? '' : text
}

function pushSlot(parts, value) {
  const known = knownValue(value)
  if (known) parts.push(known)
}

function sameComparable(a, b) {
  return normalizeComparable(a) === normalizeComparable(b)
}

function normalizeComparable(value) {
  return String(value || '').toUpperCase().replace(/[\s_.,，。:：;；()/（）\-[\]【】#]+/g, '')
}

function round(value) {
  return Math.round(value * 1000) / 1000
}
