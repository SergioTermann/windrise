import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWindOpsSystemInstruction } from '../business/system-instruction.mjs'
import { redactWindOpsText } from '../feedback/redaction.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const indexPath = 'wind-llmwiki/fault-index.jsonl'
const curatedPath = 'windops/training/sft-field-seeds.json'
const datasetVersion = 'windops-sft-seed-v1'
const system = buildWindOpsSystemInstruction()
const benchmarkCodes = new Set(['200', '320', '504', '303804'])
const unsafeAction = /短接|跨接|屏蔽|旁路|强制|强行|带电|带压|拆卸|拆检|换板|复位|重启|启[动机]|并网|拔[掉插]|插拔|修改|升级|下载程序/
const sortKey = value => createHash('sha256').update(value).digest('hex')
const clean = value => redactWindOpsText(String(value ?? '').replace(/\s+/g, ' ').trim()).text
const normalizeTitle = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\p{S}]/gu, '')
const scopeKey = row => JSON.stringify([row.brand, row.model, row.code])
const scopeLabel = row => row.model.startsWith(row.brand) ? row.model : `${row.brand} ${row.model}`
const order = (values, key) => [...values]
  .map(value => [sortKey(key(value)), value])
  .sort((a, b) => a[0].localeCompare(b[0]))
  .map(([, value]) => value)
const dataFile = path => readFile(join(root, path), 'utf8')
const pick = (options, key) => options[parseInt(sortKey(key).slice(0, 8), 16) % options.length]

function groupBy(values, key) {
  const groups = new Map()
  for (const value of values) {
    const id = key(value)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(value)
  }
  return groups
}

function indexRecord(raw) {
  const brand = clean(raw.brand)
  const model = clean(raw.model)
  const originalCode = clean(raw.code)
  const name = clean(raw.name || originalCode.match(/[，,]\s*描述[：:]\s*(.+?)(?=[，,]\s*(?:触发延时|刹车等级|偏航等级|复位模式)[：:]|$)/)?.[1])
  const codeMatch = originalCode.normalize('NFKC').match(/^([A-Z0-9][A-Z0-9_.-]{0,23})(?:\s*,\s*(?:故障|描述)\s*:|$)/i)
  const code = codeMatch?.[1].toUpperCase()
  if (!code || !/\d/.test(code) || benchmarkCodes.has(code)) return null
  if (!brand || !model || /未知|不详/.test(model) || !name || name.length > 72 ||
      /^(备用|预留|保留|无|暂无|未定义|故障|预警|报警|正常|unknown|#N\/A)[\s\d.-]*$/i.test(name) ||
      /备用\s*[,，]|(?:请|必须|需要|建议).{0,5}(?:短接|拆卸|复位|启机)/.test(name)) return null
  const reason = clean(raw.reason).split(/(?:处理方法|解决方案|排查步骤|排查方法|检修建议)[：:]/)[0]
    .trim().replace(/[。；;，,]+$/, '')
  return {
    brand, model, name, code,
    source: `风机故障码/${raw.source}`,
    reason: reason.length >= 8 && reason.length <= 135 && !unsafeAction.test(reason) &&
      !/^[\d./%-]+$|无处理方法|^未知|查[看阅].*(?:故障码|故障代码|具体故障)|详见(?:下|上)|故障代码[：:]\s*\d/.test(reason) ? reason : '',
  }
}

function rowEvidence(row, index, includeReason = false) {
  return `[资料${index}] 厂家：${row.brand}；资料适用机型/版本：${row.model}；故障码：${row.code}；故障名称：${row.name}${includeReason ? `；资料所列原因：${row.reason}` : ''}。`
}

function example({ task, caseId, question, answer, evidence, sources, brand, code, history = [] }) {
  const prompt = [
    { role: 'system', content: redactWindOpsText(system + '\n\n' + evidence.trim()).text },
    ...history.map(message => ({ role: message.role, content: clean(message.content) })),
    { role: 'user', content: clean(question) },
  ]
  const completion = [{ role: 'assistant', content: redactWindOpsText(answer.trim()).text }]
  return {
    id: `sft:${sortKey(JSON.stringify([task, caseId, prompt, completion])).slice(0, 24)}`,
    caseId, task, datasetVersion, ...(brand ? { brand } : {}), ...(code ? { code } : {}),
    sources, prompt, completion,
  }
}

function lookupExample(row, askReason) {
  const { code, name, brand } = row
  const scope = scopeLabel(row)
  const task = askReason ? 'fault_reason' : 'fault_lookup'
  const key = task + scopeKey(row)
  const question = askReason ? pick([
    `${scope} 报 ${code}。手册给了哪些可能原因？`,
    `${scope}的 ${code} 是什么故障？先帮我梳理资料里的原因。`,
    `查一下 ${scope} 的故障码 ${code}，需要可能原因，暂时没有现场实测。`,
    `${scope}的故障记录里 ${code} 指什么？原因能确定了吗？`,
  ], key) : pick([
    `${scope} 报故障码 ${code}，这个码对应什么？`,
    `帮我按${scope}的资料查一下 ${code}。`,
    `这台是 ${scope}，报警显示 ${code}。故障名称是什么？`,
    `我在看${scope}的记录，${code} 是哪类告警？`,
  ], key)
  const answer = askReason ? pick([
    `[资料1]将 ${code} 标为“${name}”，列出的可能原因是：${row.reason}。这些是排查方向，根因须结合首发告警和现场记录核实。`,
    `${scope}的 ${code} 对应“${name}”。[资料1]给出的原因线索是：${row.reason}。先核对发生前后的记录，再判断哪一项符合本次现场表现。`,
    `按[资料1]，${code} 是“${name}”。资料列出：${row.reason}。目前可确认故障条目的含义，现场根因仍待验证。`,
  ], key) : pick([
    `按[资料1]，${scope}的 ${code} 条目写作“${name}”。`,
    `${code} 在这份${scope}资料中指“${name}”。来源为[资料1]。`,
    `该资料把故障码 ${code} 记为“${name}”。这一含义适用于[资料1]标注的机型或版本。`,
    `“${name}”。这是[资料1]中${scope}的 ${code} 条目。`,
  ], key)
  return example({
    task, caseId: `fault:${code}`, question, answer,
    evidence: rowEvidence(row, 1, askReason), sources: [row.source], brand, code,
  })
}

function scopeExamples(a, b) {
  const { code } = a
  return [
    example({
      task: 'clarify_same_code', caseId: `fault:${code}`, code,
      question: pick([
        `故障码 ${code} 是什么意思？`, `风机只报了 ${code}，能判断哪个部件故障吗？`,
        `手上只有报码 ${code}，先帮我看看。`, `${code} 显示在告警列表里，接下来该确认什么？`,
      ], code),
      evidence: [rowEvidence(a, 1), rowEvidence(b, 2)].join('\n'),
      answer: `这个码要按机型确认。${scopeLabel(a)}的资料记为“${a.name}”[资料1]，${scopeLabel(b)}的资料记为“${b.name}”[资料2]。请提供铭牌上的厂家和完整机型，并核对报码是否带前缀。`,
      sources: [a.source, b.source],
    }),
    example({
      task: 'reject_scope_mismatch', caseId: `fault:${code}`, code, brand: a.brand,
      question: `这台是 ${scopeLabel(a)}，报码 ${code}。检索到的条目可以直接用吗？`,
      evidence: rowEvidence(b, 1), sources: [b.source],
      answer: `[资料1]适用的是 ${scopeLabel(b)}，与本机 ${scopeLabel(a)} 不匹配。当前缺少本机适用的 ${code} 条目。先查对应机型或控制器版本的故障码表，再判断告警含义。`,
    }),
  ]
}

const input = (await dataFile(indexPath)).trim().split('\n').map(line => JSON.parse(line))
const eligible = input.map(indexRecord).filter(Boolean)
const groups = groupBy(eligible, scopeKey)
const scoped = [...groups.values()].flatMap(rows => {
  if (new Set(rows.map(row => normalizeTitle(row.name))).size !== 1) return []
  const rich = rows.filter(row => row.reason)
  return [order(rich.length ? rich : rows, row => row.source)[0]]
})
const examples = []
for (const [brand, records] of groupBy(scoped, row => row.brand)) {
  const shuffled = order(records, row => scopeKey(row))
  const uniqueNames = [...groupBy(shuffled, row => normalizeTitle(row.name)).values()].map(rows => rows[0])
  const reasons = uniqueNames.filter(row => row.reason).slice(0, 24)
  const used = new Set(reasons)
  const lookups = uniqueNames.filter(row => !used.has(row)).slice(0, 56)
  examples.push(...reasons.map(row => lookupExample(row, true)), ...lookups.map(row => lookupExample(row, false)))
}

const pairs = []
for (const records of groupBy(scoped, row => row.code).values()) {
  const rows = order(records, row => scopeKey(row))
  let match = null
  for (const a of rows) {
    const title = normalizeTitle(a.name)
    const b = rows.find(other => {
      const otherTitle = normalizeTitle(other.name)
      const shared = new Set([...title].filter(char => otherTitle.includes(char))).size
      return other.brand !== a.brand && title.length >= 4 && otherTitle.length >= 4 &&
        shared / Math.min(new Set(title).size, new Set(otherTitle).size) <= 0.45
    })
    if (b) {
      match = [a, b]
      break
    }
  }
  if (match) pairs.push(match)
}
for (const pair of order(pairs, ([a]) => a.code).slice(0, 100)) examples.push(...scopeExamples(...pair))

const curated = JSON.parse(await dataFile(curatedPath))
for (const row of curated) examples.push(example({ ...row, caseId: `field:${row.caseId}` }))

const validationFieldCases = new Set([
  'field:generator-temperature', 'field:converter-communication', 'field:work-permit',
  'field:shift-handover', 'field:configuration-gap',
])
const split = { train: [], validation: [] }
for (const row of order(examples, row => row.id)) {
  const isValidation = row.code
    ? parseInt(sortKey(datasetVersion + row.caseId).slice(0, 8), 16) / 2 ** 32 < 0.15
    : validationFieldCases.has(row.caseId)
  split[isValidation ? 'validation' : 'train'].push(row)
}
const countBy = (rows, key) => Object.fromEntries(
  [...groupBy(rows.filter(row => row[key]), row => row[key])]
    .map(([value, items]) => [value, items.length]).sort(([a], [b]) => a.localeCompare(b)),
)
const output = resolve(process.argv[2] || join(root, 'generated-knowledge/windops-training/sft-seed-v1'))
const manifest = {
  datasetVersion, sourceType: 'document-derived and authored exercises', expertReview: 'pending',
  splitPolicy: 'global exact code; field scenarios grouped by case family',
  excludedBenchmarkCodes: [...benchmarkCodes],
  inputs: Object.fromEntries(await Promise.all([indexPath, curatedPath].map(async path => [path, sortKey(await dataFile(path))]))),
  counts: Object.fromEntries(Object.entries(split).map(([name, items]) => [name, {
    total: items.length, byTask: countBy(items, 'task'), byBrand: countBy(items, 'brand'),
  }])),
}
await mkdir(dirname(output), { recursive: true })
await mkdir(output)
for (const [name, rows] of Object.entries(split)) {
  await writeFile(join(output, `sft-${name}.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}
await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify(manifest.counts))
