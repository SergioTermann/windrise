import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { buildReplayDataset } from './agentic-rl-environment.mjs'
import { ASK_BUDGETS, evaluatePolicy, learnedPolicy, trainPolicy } from './agentic-rl-policy.mjs'

const { values } = parseArgs({
  options: { variant: { type: 'string' } },
})
const variant = values.variant
if (!['no-gain', 'no-interactions'].includes(variant)) {
  throw new Error('Specify --variant no-gain or --variant no-interactions')
}

const splitSeed = 47
const epochs = 12
const records = readDefaultFaultIndexRecords()
const dataset = buildReplayDataset(records, splitSeed)
for (const episodes of Object.values(dataset.splits)) {
  if (!episodes.length) throw new Error('Expected a nonempty train, validation, and test split')
}
const runs = []
for (const policySeed of [42, 43, 44, 45]) {
  const model = await trainPolicy(dataset, { epochs, seed: policySeed, variant })
  const policy = learnedPolicy(model.weights, { variant })
  const results = []
  for (const budget of ASK_BUDGETS) {
    const metrics = await evaluatePolicy(dataset, dataset.splits.test, budget, policy)
    results.push({ budget, metrics })
  }
  runs.push({ policySeed, selectedEpoch: model.epoch, validationReward: model.validationReward, results })
  console.log(`Evaluated ${variant}, seed ${policySeed}, epoch ${model.epoch}`)
}
const out = 'generated-knowledge/windops-training/fixed-holdout-benchmark'
await mkdir(out, { recursive: true })
await writeFile(join(out, `ablation-${variant}.json`), JSON.stringify({
  variant, splitSeed, epochs, catalogSha256: createHash('sha256').update(JSON.stringify(records)).digest('hex'), runs,
}, null, 2) + '\n')
