// ⑦ 反馈层 · 训练样本脱敏
// 线上 trace 进入 SFT / Preference / RL 前统一替换密钥、联系方式和身份类字段。

export const WINDOPS_REDACTION_VERSION = 'windops-redaction-v1'

const REDACTION_RULES = [
  {
    id: 'api_key',
    pattern: /\b(?:sk|rk|ak)-[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED_API_KEY]',
    severity: 'secret',
  },
  {
    id: 'bearer_token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
    replacement: 'Bearer [REDACTED_TOKEN]',
    severity: 'secret',
  },
  {
    id: 'email',
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: '[REDACTED_EMAIL]',
    severity: 'personal',
  },
  {
    id: 'phone_cn',
    pattern: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g,
    replacement: '[REDACTED_PHONE]',
    severity: 'personal',
  },
  {
    id: 'phone_intl',
    pattern: /(?<!\d)\+\d{1,3}[-\s]?(?:\d[-\s]?){8,14}\d(?!\d)/g,
    replacement: '[REDACTED_PHONE]',
    severity: 'personal',
  },
  {
    id: 'id_card_cn',
    pattern: /(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    replacement: '[REDACTED_ID]',
    severity: 'personal',
  },
]

export function redactWindOpsText(value = '') {
  let text = String(value ?? '')
  const hits = []
  for (const rule of REDACTION_RULES) {
    let count = 0
    text = text.replace(rule.pattern, () => {
      count += 1
      return rule.replacement
    })
    if (count) hits.push({ id: rule.id, count, severity: rule.severity })
  }
  return {
    text,
    hits,
    redacted: hits.length > 0,
    version: WINDOPS_REDACTION_VERSION,
  }
}

export function redactWindOpsPayload(payload, { path = '$' } = {}) {
  const summary = {
    version: WINDOPS_REDACTION_VERSION,
    redacted: false,
    redactedFields: [],
    hitCounts: {},
    safeForTraining: true,
  }
  const value = visit(payload, path, summary)
  return { value, summary }
}

function visit(value, path, summary) {
  if (typeof value === 'string') {
    const redacted = redactWindOpsText(value)
    if (redacted.redacted) {
      summary.redacted = true
      summary.redactedFields.push(path)
      for (const hit of redacted.hits) {
        summary.hitCounts[hit.id] = (summary.hitCounts[hit.id] || 0) + hit.count
      }
    }
    return redacted.text
  }
  if (Array.isArray(value)) return value.map((item, index) => visit(item, `${path}[${index}]`, summary))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = visit(item, `${path}.${key}`, summary)
    return out
  }
  return value
}
