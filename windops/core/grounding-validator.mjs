// ④ 模型应用层 · Grounding Validator
// 最终回答出站前，把故障码、厂家/机型范围和 LLMWiki 引用做确定性一致性校验。
// 对应项目文档“商品图谱与 Grounding 机制”：模型负责表达，事实字段必须回指证据源。

const UNKNOWN_VALUES = new Set(['', '待补充', '待识别', '未知', 'n/a', 'N/A'])
const GENERIC_APPLICABILITY_PATTERN = /全场站|通用|所有机型|需结合现场|历史案例|专家经验/i

export function validateWindOpsGrounding({
  caseInfo = {},
  citations = [],
  answer = '',
  ambiguityGate = null,
  llmWikiHit = '',
} = {}) {
  const normalizedCitations = normalizeCitations(citations)
  const checks = []
  const faultCode = knownValue(caseInfo.faultCode)
  const scopeTerms = unique([
    ...normalizeList(caseInfo.models),
    ...normalizeList(caseInfo.vendors),
  ])
  const isDomainCase = Boolean(
    faultCode ||
    knownValue(caseInfo.system) ||
    knownValue(caseInfo.component) ||
    normalizedCitations.length,
  )

  if (ambiguityGate?.decision === 'clarify_before_retrieval') {
    checks.push({
      id: 'ambiguity_gate',
      status: 'blocked',
      detail: `故障码 ${ambiguityGate.code || faultCode || '待识别'} 存在同码异义风险，已在检索前拦截。`,
    })
    return buildGroundingResult({
      status: 'blocked',
      decision: 'block_until_clarified',
      caseInfo,
      faultCode,
      scopeTerms,
      citations: normalizedCitations,
      checks,
      suitabilityLine: '资料适配性：故障码存在跨机型异义，已暂停检索，需先补齐机型、厂家或风场。',
    })
  }

  if (!isDomainCase) {
    return buildGroundingResult({
      status: 'not_applicable',
      decision: 'not_domain',
      caseInfo,
      faultCode,
      scopeTerms,
      citations: normalizedCitations,
      checks: [{ id: 'domain_case', status: 'skipped', detail: '非风电故障诊断回答，不执行证据适配校验。' }],
      suitabilityLine: '',
    })
  }

  const answerFaultCodes = extractAnswerFaultCodes(answer)
  const evidenceNeeded = Boolean(faultCode || knownValue(caseInfo.system) || knownValue(caseInfo.component))
  if (evidenceNeeded) {
    checks.push(normalizedCitations.length
      ? {
          id: 'evidence_presence',
          status: 'pass',
          detail: `已命中 ${normalizedCitations.length} 条 LLMWiki 分级证据。`,
        }
      : {
          id: 'evidence_presence',
          status: llmWikiHit === 'blocked' ? 'blocked' : 'warning',
          detail: '当前未命中可引用 LLMWiki 证据，只能按专家规则给出排查路径。',
        })
  }

  if (faultCode) {
    const citationCodeMatched = !normalizedCitations.length ||
      normalizedCitations.some(citation => citationMatchesFaultCode(citation, faultCode))
    checks.push(citationCodeMatched
      ? {
          id: 'fault_code_evidence',
          status: 'pass',
          detail: `证据与故障码 ${faultCode} 对齐。`,
        }
      : {
          id: 'fault_code_evidence',
          status: 'warning',
          detail: `未找到与故障码 ${faultCode} 完全一致的引用证据。`,
        })

    const answerCodeMismatch = answerFaultCodes.length > 0 &&
      !answerFaultCodes.some(code => sameFaultCode(code, faultCode))
    checks.push(answerCodeMismatch
      ? {
          id: 'answer_fault_code',
          status: 'fail',
          detail: `回答显式提到的故障码 ${answerFaultCodes.join('、')} 与 Case 故障码 ${faultCode} 不一致。`,
        }
      : {
          id: 'answer_fault_code',
          status: 'pass',
          detail: answerFaultCodes.length
            ? `回答显式故障码与 ${faultCode} 一致。`
            : '回答未额外声明其他故障码。',
        })
  } else if (answerFaultCodes.length) {
    checks.push({
      id: 'answer_fault_code',
      status: 'warning',
      detail: `回答提到故障码 ${answerFaultCodes.join('、')}，但 Case 未抽取到故障码。`,
    })
  }

  if (scopeTerms.length && normalizedCitations.length) {
    const scopedMatch = normalizedCitations.some(citation => citation.scopeMatched || citationMatchesAnyScope(citation, scopeTerms))
    const allGeneric = normalizedCitations.every(citation => isGenericCitation(citation))
    checks.push(scopedMatch
      ? {
          id: 'scope_evidence',
          status: 'pass',
          detail: `证据适用范围已匹配 ${scopeTerms.join(' / ')}。`,
        }
      : {
          id: 'scope_evidence',
          status: 'warning',
          detail: allGeneric
            ? `当前只命中通用资料，未命中 ${scopeTerms.join(' / ')} 专属证据。`
            : `当前引用证据未完全匹配 ${scopeTerms.join(' / ')}。`,
        })
  }

  const hasFail = checks.some(check => check.status === 'fail')
  const hasWarning = checks.some(check => check.status === 'warning')
  const status = hasFail ? 'ungrounded' : hasWarning ? 'partially_grounded' : 'grounded'
  const decision = hasFail
    ? 'reject_code_mismatch'
    : hasWarning
      ? 'answer_with_scope_warning'
      : 'use_as_grounded_answer'

  return buildGroundingResult({
    status,
    decision,
    caseInfo,
    faultCode,
    scopeTerms,
    citations: normalizedCitations,
    checks,
    answerFaultCodes,
    suitabilityLine: buildSuitabilityLine({ status, faultCode, scopeTerms, citations: normalizedCitations, checks }),
  })
}

export function applyGroundingSuitabilityLine(answer, grounding = null) {
  const text = String(answer || '').trim()
  const line = grounding?.suitabilityLine || ''
  if (!text || !line || grounding?.decision === 'block_until_clarified' || grounding?.status === 'not_applicable') return text
  if (/^资料适配性[:：]/m.test(text)) {
    return text.replace(/^资料适配性[:：].*$/m, line)
  }
  const lines = text.split(/\r?\n/)
  const judgmentIndex = lines.findIndex(item => /^最可能判断[:：]/.test(item.trim()))
  if (judgmentIndex >= 0) {
    lines.splice(judgmentIndex + 1, 0, line)
    return lines.join('\n')
  }
  return `${text}\n${line}`
}

export function summarizeGroundingForTrace(grounding = null) {
  if (!grounding) return null
  return {
    status: grounding.status,
    decision: grounding.decision,
    evidenceCount: grounding.evidenceCount || 0,
    failedChecks: grounding.checks?.filter(check => check.status === 'fail').map(check => check.id) || [],
    warningChecks: grounding.checks?.filter(check => check.status === 'warning').map(check => check.id) || [],
  }
}

function buildGroundingResult({
  status,
  decision,
  caseInfo,
  faultCode,
  scopeTerms,
  citations,
  checks,
  answerFaultCodes = [],
  suitabilityLine = '',
}) {
  return {
    status,
    decision,
    caseId: caseInfo.id || '',
    faultCode: faultCode || '',
    scopeTerms,
    evidenceCount: citations.length,
    sourceIds: citations.map(citation => citation.id).filter(Boolean),
    answerFaultCodes,
    checks,
    suitabilityLine,
  }
}

function buildSuitabilityLine({ status, faultCode, scopeTerms, citations, checks }) {
  if (status === 'grounded') {
    const terms = [faultCode, ...scopeTerms].filter(Boolean)
    return terms.length
      ? `资料适配性：已按 ${terms.join(' / ')} 与 LLMWiki 证据对齐。`
      : '资料适配性：已命中 LLMWiki 分级证据。'
  }
  if (checks.some(check => check.id === 'answer_fault_code' && check.status === 'fail')) {
    return '资料适配性：回答中的故障码与结构化 Case 不一致，已标记为未通过 Grounding。'
  }
  if (!citations.length) {
    return '资料适配性：当前未命中可引用本地证据，按专家规则给出排查路径。'
  }
  if (scopeTerms.length) {
    return '资料适配性：当前厂家/机型证据未完全匹配，仅作为相近资料参考。'
  }
  if (faultCode) {
    return '资料适配性：当前故障码证据未完全匹配，仅作为相近资料参考。'
  }
  return '资料适配性：当前证据未完全对齐，仅作为相近资料参考。'
}

function normalizeCitations(citations) {
  return (Array.isArray(citations) ? citations : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      ...item,
      id: String(item.id || ''),
      source: String(item.source || ''),
      tier: String(item.tier || ''),
      faultCode: knownValue(item.faultCode),
      model: String(item.model || ''),
      vendor: String(item.vendor || item.brand || ''),
      component: String(item.component || ''),
      applicability: String(item.applicability || ''),
      version: String(item.version || ''),
      snippet: String(item.snippet || item.text || ''),
      scopeMatched: Boolean(item.scopeMatched),
    }))
}

function citationMatchesFaultCode(citation, faultCode) {
  if (citation.faultCode && sameFaultCode(citation.faultCode, faultCode)) return true
  return textHasFaultCode([
    citation.id,
    citation.snippet,
    citation.applicability,
    citation.version,
  ].join(' '), faultCode)
}

function citationMatchesAnyScope(citation, scopeTerms) {
  const sourceText = [
    citation.model,
    citation.vendor,
    citation.component,
    citation.applicability,
    citation.version,
    citation.snippet,
  ].join(' ')
  return scopeTerms.some(term => comparableIncludes(sourceText, term))
}

function isGenericCitation(citation) {
  return GENERIC_APPLICABILITY_PATTERN.test(`${citation.applicability} ${citation.snippet}`)
}

function extractAnswerFaultCodes(answer) {
  const text = String(answer || '')
  const codes = []
  const labelled = /(?:故障码|故障代码|报码|报警码|告警码|代码)\s*[:：]?\s*([A-Za-z]{0,4}[_-]?\d{2,8}(?:\.\d{1,4})?(?:-[A-Za-z0-9]+)?)/gi
  for (const match of text.matchAll(labelled)) addCode(codes, match[1])
  const alnum = /\b(?!WTG\b)([A-Z]{1,4}[_-]?\d{2,8}(?:\.\d{1,4})?(?:-[A-Z0-9]+)?)\b/gi
  for (const match of text.matchAll(alnum)) addCode(codes, match[1])
  const longNumeric = /(?:^|[^A-Z0-9])(\d{5,8})(?!\s*(?:V|伏|℃|度|h|小时|分钟|天|号机|号风机))/gi
  for (const match of text.matchAll(longNumeric)) addCode(codes, match[1])
  return unique(codes.map(normalizeFaultCode).filter(Boolean))
}

function textHasFaultCode(text, faultCode) {
  const normalizedText = normalizeFaultCodeComparable(text)
  const normalizedCode = normalizeFaultCode(faultCode)
  return Boolean(normalizedCode && normalizedText.includes(normalizedCode))
}

function sameFaultCode(left, right) {
  return normalizeFaultCode(left) === normalizeFaultCode(right)
}

function normalizeFaultCode(value) {
  return String(value || '').toUpperCase().replace(/[\s_-]+/g, '').trim()
}

function normalizeFaultCodeComparable(value) {
  return String(value || '').toUpperCase().replace(/[\s_.,，。:：;；()/（）\-[\]【】]+/g, '')
}

function comparableIncludes(text, term) {
  const left = normalizeComparable(text)
  const right = normalizeComparable(term)
  return Boolean(left && right && left.includes(right))
}

function normalizeComparable(value) {
  return String(value || '').toUpperCase().replace(/[\s_.,，。:：;；()/（）\-[\]【】]+/g, '')
}

function knownValue(value) {
  const text = String(value || '').trim()
  return UNKNOWN_VALUES.has(text) ? '' : text
}

function normalizeList(values) {
  return (Array.isArray(values) ? values : [values])
    .map(value => knownValue(value))
    .filter(Boolean)
}

function addCode(codes, value) {
  const code = normalizeFaultCode(value)
  if (!code) return
  if (/^(V|KV|MW|HMI|PLC|CMS|SCADA)$/i.test(code)) return
  codes.push(code)
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}
