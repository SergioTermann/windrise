import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../training/dataset.mjs', import.meta.url))

test('离线导入保留已执行工具的观测并跳过重复候选', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'windops-training-ingest-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pool = join(dir, 'pool.jsonl')
  const input = join(dir, 'turns.jsonl')
  const observation = {
    toolCallId: 'tool:timeseries:fixture',
    toolName: 'get_operating_timeseries',
    outcome: 'executed',
    executed: true,
    evidence: '测试观测显示电压由 23.8V 降至 21.1V。',
  }
  const entry = {
    query: '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变',
    answer: '最可能判断：故障码303804按变桨24V低压处理。',
    context: { windFarmId: '12', models: ['机型X'] },
    toolObservations: [observation],
  }
  await writeFile(input, [
    JSON.stringify(entry),
    JSON.stringify({ ...entry, toolObservations: [{ ...observation, outcome: 'degraded', executed: false }] }),
  ].join('\n'))
  const ingest = () => exec(process.execPath, [cli, 'ingest', '--pool', pool, '--input', input])
  assert.deepEqual(JSON.parse((await ingest()).stdout), { imported: 2, duplicates: 0 })
  assert.deepEqual(JSON.parse((await ingest()).stdout), { imported: 0, duplicates: 2 })
  const candidates = (await readFile(pool, 'utf8')).trim().split('\n').map(line => JSON.parse(line).trainingCandidate)
  assert.equal(candidates[0].eligibleForSft, true)
  assert.match(candidates[0].prompt[0].content, /23\.8V/)
  assert.equal(candidates[1].eligibleForSft, false)
  assert.doesNotMatch(candidates[1].prompt[0].content, /23\.8V/)
})

test('训练数据构建执行复核规则、保留同案例划分并脱敏专家答案', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'windops-training-dataset-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pool = join(dir, 'pool.jsonl')
  const reviews = join(dir, 'reviews.jsonl')
  const output = join(dir, 'dataset')
  const rows = [
    { reviewId: 'passed', eligibleForSft: true, status: 'passed', answer: '已核对适用资料。' },
    { reviewId: 'rejected', eligibleForSft: false, status: 'rejected', answer: '所有机型含义相同。' },
    { reviewId: 'unreviewed', eligibleForSft: true, status: 'passed', answer: '未审核。' },
  ].map(({ status, ...record }) => ({
    trainingCandidate: {
      ...record,
      caseId: 'case:303804',
      qualityGate: { status },
      prompt: [{ role: 'user', content: '故障码303804是什么意思？' }],
    },
  }))
  const writeJsonl = (path, entries) => writeFile(path, entries.map(row => JSON.stringify(row)).join('\n'))
  const build = () => exec(process.execPath, [
    cli, 'build', '--pool', pool, '--reviews', reviews, '--out', output, '--validation', '0.5',
  ])
  await writeJsonl(pool, rows)
  await writeJsonl(reviews, [{ reviewId: 'rejected', reviewer: 'expert', use: 'sft' }])
  await assert.rejects(build, /SFT 门禁未通过/)
  await writeJsonl(reviews, [
    { reviewId: 'passed', reviewer: 'expert', use: 'sft' },
    { reviewId: 'rejected', reviewer: 'expert', use: 'dpo', chosen: '请先核对机型。联系 expert@example.org。' },
  ])
  await build()
  const { counts } = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
  const split = counts['sft-train.jsonl'] ? 'train' : 'validation'
  assert.equal(Object.values(counts).reduce((sum, count) => sum + count, 0), 2)
  assert.equal(counts[`dpo-${split}.jsonl`], 1)
  const sft = JSON.parse(await readFile(join(output, `sft-${split}.jsonl`), 'utf8'))
  const dpo = JSON.parse(await readFile(join(output, `dpo-${split}.jsonl`), 'utf8'))
  assert.equal(sft.completion[0].content, '已核对适用资料。')
  assert.equal(dpo.rejected[0].content, '所有机型含义相同。')
  assert.match(dpo.chosen[0].content, /REDACTED_EMAIL/)
})
