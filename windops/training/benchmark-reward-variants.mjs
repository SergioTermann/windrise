/**
 * Benchmark script for evaluating policies under different reward structures
 *
 * Addresses ICML reviewer feedback:
 * "深化算法贡献：设计风电特定的奖励函数"
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { buildReplayDataset, COSTS as BASE_COSTS } from './agentic-rl-environment.mjs'
import { evaluatePolicy, learnedPolicy, loadPolicyArtifact } from './agentic-rl-policy.mjs'
import { applyRewardVariant, REWARD_VARIANTS } from './domain-reward-variants.mjs'
import { createReplayEnvironment } from './agentic-rl-environment.mjs'

const { values } = parseArgs({
  options: {
    'policy-dir': { type: 'string', default: 'generated-knowledge/windops-training/fixed-holdout-benchmark' },
    'out': { type: 'string', default: 'generated-knowledge/windops-training/reward-sensitivity' },
    'variants': { type: 'string', default: 'baseline,safetyCritical,productivityFocused,conservative,highInteractionCost' },
  },
})

async function main() {
  const policyDir = resolve(values['policy-dir'])
  const output = resolve(values.out)
  const variantKeys = values.variants.split(',').map(s => s.trim())

  // Load baseline report to get split seed
  const baselineReport = JSON.parse(await readFile(join(policyDir, 'report.json'), 'utf8'))
  const records = readDefaultFaultIndexRecords()
  const dataset = buildReplayDataset(records, baselineReport.splitSeed)
  const test = dataset.splits.test

  console.log(`Evaluating ${baselineReport.policySeeds.length} policies under ${variantKeys.length} reward variants...`)

  const results = []

  for (const policySeed of baselineReport.policySeeds) {
    const policyArtifact = await loadPolicyArtifact(join(policyDir, `policy-${policySeed}.json`))
    const policy = learnedPolicy(policyArtifact.weights)

    for (const variantKey of variantKeys) {
      const { rewards, costs, metadata } = applyRewardVariant(variantKey, BASE_COSTS)

      // Re-evaluate under new reward structure
      const budgetResults = []
      for (const budget of [0, 1, 2]) {
        // Create temporary environment with variant rewards/costs
        const envBuilder = (episode) => {
          const env = createReplayEnvironment(dataset, episode, budget)
          // Override rewards
          env._rewardOverride = rewards
          env._costOverride = costs
          return env
        }

        // Custom evaluator with reward override
        let total = 0
        const outcomes = { correct: 0, wrong: 0, abstain: 0 }
        let totalCost = 0
        let totalReward = 0
        let totalClarifications = 0
        let totalToolCalls = 0

        for (const episode of test) {
          const env = envBuilder(episode)
          let state = env.reset()
          let episodeCost = 0

          while (!state.terminal) {
            const action = policy(state)
            const { nextState, cost } = env.step(action)
            episodeCost += cost
            state = nextState
          }

          total++
          outcomes[state.outcome]++
          totalCost += episodeCost
          totalClarifications += state.clarificationsUsed || 0
          totalToolCalls += state.toolCallsUsed || 0

          // Apply variant reward
          const outcomeReward = rewards[state.outcome]
          totalReward += outcomeReward - episodeCost
        }

        budgetResults.push({
          budget,
          total,
          outcomes,
          correctRate: outcomes.correct / total,
          wrongRate: outcomes.wrong / total,
          abstainRate: outcomes.abstain / total,
          meanCost: totalCost / total,
          meanReward: totalReward / total,
          meanClarifications: totalClarifications / total,
          meanToolCalls: totalToolCalls / total,
        })
      }

      results.push({
        policySeed,
        variant: variantKey,
        metadata,
        budgets: budgetResults,
      })

      console.log(`  ✓ seed ${policySeed} × ${metadata.name}`)
    }
  }

  await mkdir(output, { recursive: true })
  await writeFile(join(output, 'reward-sensitivity.json'), JSON.stringify({
    description: 'Policy performance under domain-specific reward structures',
    baselineReport: join(policyDir, 'report.json'),
    variants: Object.fromEntries(variantKeys.map(k => [k, REWARD_VARIANTS[k]])),
    results,
  }, null, 2) + '\n')

  console.log(`\nResults written to: ${output}`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
