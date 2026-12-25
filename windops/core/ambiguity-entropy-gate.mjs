// ④ 模型应用层 · AEG 歧义熵门控
// 根据本地故障码库的 code -> fault meaning 分布计算香农熵。
// 高熵且缺少机型/厂家/风场约束时，在 LLM Wiki 检索前先澄清，避免同码异义误命中。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_INDEX_RELATIVE_PATH = join('wind-llmwiki', 'fault-index.jsonl')
const DEFAULT_THRESHOLD = 0

let defaultAmbiguityIndex = null

export function getDefaultFaultAmbiguityIndex() {
  if (!defaultAmbiguityIndex) {
    defaultAmbiguityIndex = buildFaultAmbiguityIndex(readDefaultFaultIndexRecords())
  }
  return defaultAmbiguityIndex
}

export function readDefaultFaultIndexRecords() {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
  const filePath = join(root, DEFAULT_INDEX_RELATIVE_PATH)
  try {
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean)
    const records = []
    for (const line of lines) {
      try {
        records.push(JSON.parse(line))
      } catch {
        // 忽略单条脏记录，避免索引构建被局部格式问题阻断。
      }
    }
    return records
  } catch {
    return []
  }
}

export function buildFaultAmbiguityIndex(records = []) {
  const byCode = new Map()
  let acceptedRecords = 0

  for (const record of records || []) {
    const code = normalizeFaultCodeKey(record?.code ?? record?.faultCode)
    const meaning = normalizeFaultMeaning(record?.name ?? record?.faultName ?? record?.label)
    if (!code || !meaning) continue

    acceptedRecords += 1
    const bucket = byCode.get(code) || {
      code,
      totalRecords: 0,
      meanings: new Map(),
      models: new Set(),
      brands: new Set(),
      sites: new Set(),
    }
    bucket.totalRecords += 1
    bucket.meanings.set(meaning, (bucket.meanings.get(meaning) || 0) + 1)
    addClean(bucket.models, record?.model)
    addClean(bucket.brands, record?.brand ?? record?.vendor)
    addClean(bucket.sites, record?.site ?? record?.windFarm)
    byCode.set(code, bucket)
  }

  const codes = new Map()
  for (const bucket of byCode.values()) {
    const topMeanings = [...bucket.meanings.entries()]
      .map(([name, count]) => ({
        name,
        count,
        probability: round(count / bucket.totalRecords, 4),
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'))
    const entropy = topMeanings.reduce((sum, item) => {
      const p = item.count / bucket.totalRecords
      return sum - p * Math.log2(p)
    }, 0)
    codes.set(bucket.code, {
      code: bucket.code,
      totalRecords: bucket.totalRecords,
      meaningCount: topMeanings.length,
      entropy: round(entropy, 4),
      topMeanings,
      models: [...bucket.models].sort(localeSort),
      brands: [...bucket.brands].sort(localeSort),
      sites: [...bucket.sites].sort(localeSort),
    })
  }

  return {
    size: codes.size,
    records: acceptedRecords,
    codes,
    lookup(code) {
      return codes.get(normalizeFaultCodeKey(code)) || null
    },
    topAmbiguous(limit = 10) {
      return [...codes.values()]
        .filter(item => item.entropy > 0)
        .sort((a, b) => b.entropy - a.entropy || b.totalRecords - a.totalRecords)
        .slice(0, limit)
    },
  }
}

export function buildAmbiguityEntropyGate(caseInfo = {}, options = {}) {
  const query = String(options.query || '')
  const context = options.context || {}
  const threshold = Number.isFinite(options.threshold)
    ? options.threshold
    : parseThreshold(process.env.WINDRISE_AEG_ENTROPY_THRESHOLD, DEFAULT_THRESHOLD)
  const enabled = options.enabled ?? context.aegEnabled ?? process.env.WINDRISE_AEG_ENABLED !== '0'
  const code = normalizeFaultCodeKey(caseInfo.faultCode)

  if (!enabled) return passGate({ code, reason: 'disabled', threshold })
  if (!code || code === '待补充') return passGate({ code: '', reason: 'no_fault_code', threshold })

  const index = options.index || context.ambiguityIndex || getDefaultFaultAmbiguityIndex()
  const stats = typeof index?.lookup === 'function' ? index.lookup(code) : null
  if (!stats) return passGate({ code, reason: 'unknown_fault_code', threshold })
  if (stats.meaningCount <= 1 || stats.entropy <= threshold) {
    return passGate({ code, reason: 'low_entropy', threshold, stats })
  }

  const scope = detectFaultScope({ caseInfo, query, context, stats })
  if (scope.present) {
    return passGate({ code, reason: 'scope_present', threshold, stats, scope })
  }

  return {
    decision: 'clarify_before_retrieval',
    shouldClarify: true,
    reason: 'high_entropy_missing_scope',
    code,
    entropy: stats.entropy,
    threshold,
    meaningCount: stats.meaningCount,
    totalRecords: stats.totalRecords,
    scope,
    question: buildClarificationQuestion(stats),
    candidates: stats.topMeanings.slice(0, 5),
    suggestedScopes: {
      models: stats.models.slice(0, 6),
      brands: stats.brands.slice(0, 6),
      sites: stats.sites.slice(0, 6),
    },
  }
}

export function buildAmbiguityClarificationAnswer(gate = {}) {
  const code = gate.code || '该故障码'
  const meanings = (gate.candidates || [])
    .slice(0, 3)
    .map(item => item.name)
    .filter(Boolean)
  const meaningText = meanings.length ? `本地库里它可能对应：${meanings.join('；')}。` : ''
  const entropyText = Number.isFinite(gate.entropy)
    ? `当前歧义熵 H=${gate.entropy}，超过门控阈值 ${gate.threshold ?? 0}。`
    : ''
  return [
    `为了避免同一故障码跨机型误命中，先补充 ${code} 所在机型或厂家/风场。`,
    [entropyText, meaningText].filter(Boolean).join(' '),
    gate.question || '请回复机型、厂家或风场名称；我再按对应资料给处理建议。',
  ].filter(Boolean).join('\n')
}

function passGate({ code = '', reason, threshold, stats = null, scope = null }) {
  return {
    decision: 'pass',
    shouldClarify: false,
    reason,
    code,
    entropy: stats?.entropy ?? 0,
    threshold,
    meaningCount: stats?.meaningCount ?? 0,
    totalRecords: stats?.totalRecords ?? 0,
    scope: scope || { present: false, terms: [], source: '' },
  }
}

function detectFaultScope({ caseInfo = {}, query = '', context = {}, stats = {} }) {
  const explicitTerms = [
    ...(Array.isArray(caseInfo.models) ? caseInfo.models : []),
    ...(Array.isArray(context.models) ? context.models : []),
    ...(Array.isArray(caseInfo.vendors) ? caseInfo.vendors : []),
    ...(Array.isArray(context.vendors) ? context.vendors : []),
    context.model,
    context.turbineModel,
    context.vendor,
    context.brand,
  ].map(normalizeScopeTerm).filter(Boolean)
  if (explicitTerms.length) {
    return { present: true, source: 'context', terms: [...new Set(explicitTerms)] }
  }

  const text = normalizeComparable(query)
  const knownModels = (stats.models || []).filter(term => scopeTermInText(text, term))
  if (knownModels.length) {
    return { present: true, source: 'query_model', terms: knownModels.slice(0, 4) }
  }

  const knownBrands = (stats.brands || []).filter(term => scopeTermInText(text, term))
  if (knownBrands.length) {
    return { present: true, source: 'query_brand', terms: knownBrands.slice(0, 4) }
  }

  const knownSites = (stats.sites || []).filter(term => scopeTermInText(text, term))
  if (knownSites.length) {
    return { present: true, source: 'query_site', terms: knownSites.slice(0, 4) }
  }

  return { present: false, source: '', terms: [] }
}

function buildClarificationQuestion(stats) {
  const models = stats.models?.slice(0, 3) || []
  const brands = stats.brands?.slice(0, 3) || []
  const examples = models.length
    ? `例如：${models.join('、')}`
    : brands.length
      ? `例如厂家：${brands.join('、')}`
      : ''
  return `请补充机型、厂家或风场名称${examples ? `（${examples}）` : ''}。`
}

function addClean(set, value) {
  const normalized = String(value || '').trim()
  if (normalized) set.add(normalized)
}

function normalizeFaultCodeKey(value) {
  return String(value || '').trim().replace(/\s+/g, '').toUpperCase()
}

function normalizeFaultMeaning(value) {
  return String(value || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[。；;，,]+$/g, '')
}

function normalizeScopeTerm(value) {
  return String(value || '').trim().replace(/\s+/g, '')
}

function normalizeComparable(value) {
  return String(value || '').toUpperCase().replace(/[\s_.,，。:：;；()/（）\-[\]【】]+/g, '')
}

function scopeTermInText(normalizedText, term) {
  const normalizedTerm = normalizeComparable(term)
  return Boolean(normalizedTerm && normalizedTerm.length >= 2 && normalizedText.includes(normalizedTerm))
}

function parseThreshold(value, fallback) {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function localeSort(a, b) {
  return String(a).localeCompare(String(b), 'zh-Hans-CN')
}

function round(value, digits = 3) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
