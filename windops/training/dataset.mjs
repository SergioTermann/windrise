import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { buildWindOpsArchitecturePayload } from '../core/orchestrator.mjs'
import { redactWindOpsText } from '../feedback/redaction.mjs'
import { createReviewPool } from '../feedback/review-pool.mjs'
import { buildTrainingCandidate } from './candidate.mjs'

const defaultPool = 'generated-knowledge/windops-review-pool.jsonl'
const usage = `Usage:
  npm run training:windops -- ingest --input PATH [--pool PATH]
  npm run training:windops -- candidates [--pool PATH]
  npm run training:windops -- build --reviews PATH --out DIR [--pool PATH] [--validation 0.1] [--seed windrise-v1]`

async function readJsonl(path) {
  const lines = (await readFile(path, 'utf8')).split(/\r?\n/)
  return lines.flatMap((line, index) => {
    if (!line.trim()) return []
    try {
      const entry = JSON.parse(line)
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) return [entry]
    } catch {
      // Report location without printing the content of the record.
    }
    throw new Error(`${path}:${index + 1} 需要一个 JSON 对象`)
  })
}

function toJsonl(rows) {
  return rows.map(row => `${JSON.stringify(row)}\n`).join('')
}

async function ingest(input, poolPath) {
  const entries = await readJsonl(input)
  const candidates = entries.map((entry, index) => {
    const { query, answer, context = {}, toolObservations = [] } = entry
    if (typeof query !== 'string' || !query.trim() || typeof answer !== 'string' || !answer.trim() ||
        !context || typeof context !== 'object' || Array.isArray(context) || !Array.isArray(toolObservations)) {
      throw new Error(`第 ${index + 1} 条记录需要非空 query、answer、可选 context 对象和 toolObservations 数组`)
    }
    const architecture = buildWindOpsArchitecturePayload(query, context, answer)
    return buildTrainingCandidate({ query, answer, architecture, toolObservations })
  })
  const pool = createReviewPool({ path: poolPath })
  const existing = new Set((await pool.list()).map(record => record.trainingCandidate?.reviewId))
  let added = 0
  for (const trainingCandidate of candidates) {
    if (existing.has(trainingCandidate.reviewId)) continue
    await pool.append({ caseId: trainingCandidate.caseId, trainingCandidate })
    existing.add(trainingCandidate.reviewId)
    added++
  }
  console.log(JSON.stringify({ imported: added, duplicates: candidates.length - added }))
}

function buildDatasets(candidates, reviews, { validation, seed }) {
  const seenReviews = new Set()
  const seenExamples = new Set()
  const splits = { sft: { train: [], validation: [] }, dpo: { train: [], validation: [] } }
  for (const review of reviews) {
    const { reviewId, use, reviewer, chosen } = review
    const candidate = candidates.get(reviewId)
    if (!candidate) throw new Error(`找不到复核样本 ${reviewId}`)
    if (seenReviews.has(reviewId)) throw new Error(`重复复核 ${reviewId}`)
    seenReviews.add(reviewId)
    if (typeof reviewer !== 'string' || !reviewer.trim()) throw new Error(`需要 reviewer ${reviewId}`)
    if (use === 'skip') continue
    const { prompt, answer, caseId, eligibleForSft, qualityGate, versionBinding } = candidate
    const example = { id: reviewId, caseId, versionBinding, prompt }
    if (use === 'sft') {
      if (!eligibleForSft || qualityGate?.status !== 'passed') throw new Error(`SFT 门禁未通过 ${reviewId}`)
      example.completion = [{ role: 'assistant', content: answer }]
    } else if (use === 'dpo') {
      if (typeof chosen !== 'string' || !chosen.trim()) throw new Error(`DPO 需要专家填写 chosen ${reviewId}`)
      const preferred = redactWindOpsText(chosen.trim()).text
      if (preferred === answer) throw new Error(`chosen 与原回答相同 ${reviewId}`)
      example.chosen = [{ role: 'assistant', content: preferred }]
      example.rejected = [{ role: 'assistant', content: answer }]
    } else {
      throw new Error(`use 需要是 sft、dpo 或 skip ${reviewId}`)
    }
    const fingerprint = JSON.stringify([use, prompt, example.completion || example.chosen, example.rejected])
    if (seenExamples.has(fingerprint)) continue
    seenExamples.add(fingerprint)
    const groupKey = caseId && caseId !== 'case:unclassified' ? caseId : prompt.at(-1).content
    const hash = createHash('sha256').update(JSON.stringify([seed, groupKey])).digest().readUInt32BE(0)
    splits[use][hash / 2 ** 32 < validation ? 'validation' : 'train'].push(example)
  }
  return splits
}

async function main(args) {
  const command = args.shift()
  const { values } = parseArgs({ args, options: {
    pool: { type: 'string', default: process.env.WINDOPS_REVIEW_POOL_PATH || defaultPool },
    input: { type: 'string' },
    reviews: { type: 'string' },
    out: { type: 'string' },
    validation: { type: 'string', default: '0.1' },
    seed: { type: 'string', default: 'windrise-v1' },
    help: { type: 'boolean' },
  } })
  if (!command || command === '--help' || values.help) return console.log(usage)
  if (command === 'ingest') {
    if (!values.input) throw new Error(usage)
    return ingest(values.input, values.pool)
  }
  if (!['candidates', 'build'].includes(command)) throw new Error(usage)
  const records = await readJsonl(values.pool)
  const candidates = new Map(records.flatMap(record => {
    const candidate = record.trainingCandidate
    return candidate?.reviewId ? [[candidate.reviewId, candidate]] : []
  }))
  if (command === 'candidates') {
    process.stdout.write(toJsonl([...candidates.values()]))
    return
  }
  if (!values.reviews || !values.out) throw new Error(usage)
  const validation = Number(values.validation)
  if (!values.validation.trim() || !Number.isFinite(validation) || validation < 0 || validation >= 1) {
    throw new Error('--validation 需要位于 [0, 1)')
  }
  const reviews = await readJsonl(values.reviews)
  const splits = buildDatasets(candidates, reviews, { validation, seed: values.seed })
  const datasets = Object.entries(splits).flatMap(([stage, rows]) =>
    Object.entries(rows).map(([split, entries]) => [`${stage}-${split}.jsonl`, entries]))
  const counts = Object.fromEntries(datasets.map(([filename, entries]) => [filename, entries.length]))
  if (!Object.values(counts).some(Boolean)) throw new Error('复核结果没有可导出的样本')
  await mkdir(dirname(values.out), { recursive: true })
  await mkdir(values.out)
  try {
    for (const [filename, entries] of datasets) await writeFile(join(values.out, filename), toJsonl(entries))
    await writeFile(join(values.out, 'manifest.json'), JSON.stringify({
      seed: values.seed, validation, candidates: candidates.size, reviews: reviews.length, counts,
    }, null, 2) + '\n')
  } catch (error) {
    await rm(values.out, { recursive: true, force: true })
    throw error
  }
  console.log(JSON.stringify(counts))
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
