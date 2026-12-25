import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { buildReplayDataset, COSTS, MAX_STEPS, OUTCOME_REWARDS, REPLAY_VERSION } from './agentic-rl-environment.mjs'
import { ASK_BUDGETS, calibrateAeg, evaluateComparison, learnedPolicy, loadPolicyArtifact, trainPolicy } from './agentic-rl-policy.mjs'

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: '42' },
    epochs: { type: 'string', default: '12' },
    out: { type: 'string', default: 'generated-knowledge/windops-training/agentic-rl-v2' },
    policy: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
})

if (values.help) {
  console.log('Usage: npm run training:agentic-rl -- [--seed 42] [--epochs 12] [--policy POLICY_JSON] [--out DIRECTORY]')
} else {
  await main()
}

async function main() {
  const seed = Number(values.seed)
  const epochs = Number(values.epochs)
  if (!/^\d+$/.test(values.seed) || !Number.isSafeInteger(seed) || seed > 0xffffffff) {
    throw new Error('--seed must be an unsigned 32-bit integer')
  }
  if (!/^\d+$/.test(values.epochs) || !Number.isSafeInteger(epochs) || epochs < 1) {
    throw new Error('--epochs must be a positive integer')
  }

  const records = readDefaultFaultIndexRecords()
  const dataset = buildReplayDataset(records, seed)
  const splits = Object.fromEntries(Object.entries(dataset.splits).map(([name, episodes]) => [name, {
    codes: new Set(episodes.map(episode => episode.target.code)).size,
    catalogCases: new Set(episodes.map(episode => episode.target)).size,
    episodes: episodes.length,
  }]))
  if (Object.values(splits).some(split => split.episodes === 0)) {
    throw new Error('The fault index did not produce nonempty train, validation, and test splits')
  }
  console.log(JSON.stringify(splits))
  const model = values.policy ? await loadPolicyArtifact(values.policy) : await trainPolicy(dataset, { epochs, seed })
  if (values.policy && model.seed !== seed) {
    throw new Error('Loaded policy must match the split seed')
  }
  console.log(`Selected Q-learning checkpoint at epoch ${model.epoch} using validation reward.`)

  const results = []
  for (const budget of ASK_BUDGETS) {
    const calibrated = await calibrateAeg(dataset, budget)
    results.push(await evaluateComparison(dataset, dataset.splits.test, budget, learnedPolicy(model.weights), calibrated, {
      saveExample: budget === 2,
    }))
  }

  const report = {
    version: REPLAY_VERSION,
    seed,
    epochs: values.policy ? model.epochs ?? null : epochs,
    index: {
      path: 'wind-llmwiki/fault-index.jsonl',
      parsedRecords: records.length,
      digest: createHash('sha256').update(JSON.stringify(records)).digest('hex'),
    },
    scenario: 'Catalog-backed replay with simulated user replies and alarm scope hints',
    splitRule: 'Hash of normalized full code; the same read-only catalog is available to all policies',
    splits,
    costs: COSTS,
    outcomeRewards: OUTCOME_REWARDS,
    maxSteps: MAX_STEPS,
    correctness: 'Fault name and manufacturer must match; model must match when known, otherwise site must match.',
    selectedEpoch: model.epoch,
    validationReward: model.validationReward,
    results,
  }
  const output = resolve(values.out)
  await mkdir(output, { recursive: true })
  if (!values.policy) {
    await writeFile(join(output, 'policy.json'), JSON.stringify({ version: report.version, seed, epochs, ...model }, null, 2) + '\n')
  }
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.table(results.flatMap(row => ['learned', 'aeg', 'calibratedAeg'].map(name => ({
    budget: row.budget,
    policy: name,
    correct: row[name].correctRate.toFixed(4),
    wrong: row[name].wrongRate.toFixed(4),
    abstain: row[name].abstainRate.toFixed(4),
    asks: row[name].meanClarifications.toFixed(3),
    tools: row[name].meanToolCalls.toFixed(3),
    cost: row[name].meanCost.toFixed(4),
    reward: row[name].meanReward.toFixed(4),
  }))))
  console.log(output)
}
