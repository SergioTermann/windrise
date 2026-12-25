/**
 * Simplified reward sensitivity analysis
 * Re-evaluates existing policies under different reward/cost configurations
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { buildReplayDataset, COSTS, OUTCOME_REWARDS } from './agentic-rl-environment.mjs'
import { evaluatePolicy, learnedPolicy, loadPolicyArtifact } from './agentic-rl-policy.mjs'

// Domain-specific reward variants
const REWARD_CONFIGS = {
  baseline: { rewards: { correct: 1, wrong: -2, abstain: -0.3 }, costs: COSTS, name: 'Baseline' },
  safety: { rewards: { correct: 1, wrong: -5, abstain: -0.2 }, costs: COSTS, name: 'Safety-critical (5× wrong penalty)' },
  productivity: { rewards: { correct: 1, wrong: -2, abstain: -0.9 }, costs: COSTS, name: 'Productivity (3× abstain penalty)' },
  conservative: { rewards: { correct: 1, wrong: -2, abstain: -0.1 }, costs: COSTS, name: 'Conservative' },
  highCost: {
    rewards: { correct: 1, wrong: -2, abstain: -0.3 },
    costs: { clarification: 0.24, manual: 0.08, alarm: 0.18 },
    name: 'High interaction cost (2×)'
  },
}

async function computeReturn(dataset, episodes, budget, policy, config) {
  let totalReward = 0
  let totalCost = 0
  const outcomes = { correct: 0, wrong: 0, abstain: 0 }

  for (const episode of episodes) {
    const env = dataset.createEnvironment(episode, budget, config.costs)
    let state = env.reset()
    let episodeCost = 0

    while (!state.terminal) {
      const action = policy(state)
      const { nextState, cost } = env.step(action)
      episodeCost += cost
      state = nextState
    }

    outcomes[state.outcome]++
    totalCost += episodeCost
    totalReward += config.rewards[state.outcome] - episodeCost
  }

  const n = episodes.length
  return {
    n,
    outcomes,
    correctRate: outcomes.correct / n,
    wrongRate: outcomes.wrong / n,
    abstainRate: outcomes.abstain / n,
    meanCost: totalCost / n,
    meanReward: totalReward / n,
  }
}

async function main() {
  const policyDir = resolve('generated-knowledge/windops-training/fixed-holdout-benchmark')
  const output = resolve('generated-knowledge/windops-training/reward-sensitivity')

  const baselineReport = JSON.parse(await readFile(join(policyDir, 'report.json'), 'utf8'))
  const records = readDefaultFaultIndexRecords()
  const dataset = buildReplayDataset(records, baselineReport.splitSeed)
  const test = dataset.splits.test

  console.log('\\nReward Sensitivity Analysis')
  console.log('===========================\\n')

  const results = []

  for (const policySeed of baselineReport.policySeeds) {
    console.log(`Policy seed ${policySeed}:`)
    const artifact = await loadPolicyArtifact(join(policyDir, `policy-${policySeed}.json`))
    const policy = learnedPolicy(artifact.weights)

    for (const [configKey, config] of Object.entries(REWARD_CONFIGS)) {
      const budgetResults = []
      for (const budget of [0, 1, 2]) {
        const metrics = await computeReturn(dataset, test, budget, policy, config)
        budgetResults.push({ budget, ...metrics })
      }
      results.push({ policySeed, config: configKey, configName: config.name, budgets: budgetResults })
      console.log(`  ${config.name}: mean reward @ budget=1: ${budgetResults[1].meanReward.toFixed(3)}`)
    }
    console.log('')
  }

  await mkdir(output, { recursive: true })
  await writeFile(join(output, 'reward-sensitivity.json'), JSON.stringify({
    description: 'Policy evaluation under domain-specific reward configurations',
    configs: REWARD_CONFIGS,
    test: { episodes: test.length, codes: new Set(test.map(ep => ep.target.code)).size },
    results,
  }, null, 2) + '\n')

  console.log(`Results saved to: ${output}\\n`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
