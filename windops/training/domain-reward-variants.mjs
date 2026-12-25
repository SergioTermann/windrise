/**
 * Domain-specific reward function variants for wind turbine fault diagnosis
 *
 * Addresses reviewer feedback on algorithmic contribution by exploring
 * reward shaping that reflects operational priorities in wind energy domain.
 */

export const REWARD_VARIANTS = {
  // Baseline from paper
  baseline: {
    name: 'Baseline (symmetric)',
    correct: 1,
    wrong: -2,
    abstain: -0.3,
    rationale: 'Original experimental setting',
  },

  // Safety-critical: heavily penalize incorrect diagnoses
  safetyCritical: {
    name: 'Safety-critical (5× wrong penalty)',
    correct: 1,
    wrong: -5,
    abstain: -0.2,
    rationale: 'Reflects high cost of misdiagnosis in safety systems (e.g., pitch control, emergency braking)',
  },

  // Productivity-focused: minimize downtime via fewer deferrals
  productivityFocused: {
    name: 'Productivity-focused (3× abstain penalty)',
    correct: 1,
    wrong: -2,
    abstain: -0.9,
    rationale: 'Penalizes excessive deferral to encourage action in high-throughput environments',
  },

  // Conservative: prefer deferral over incorrect action
  conservative: {
    name: 'Conservative (low abstain penalty)',
    correct: 1,
    wrong: -2,
    abstain: -0.1,
    rationale: 'Encourages escalation to human experts when uncertain',
  },

  // Asymmetric costs: clarification time dominates
  highInteractionCost: {
    name: 'High interaction cost (2× acquisition costs)',
    correct: 1,
    wrong: -2,
    abstain: -0.3,
    rationale: 'Models scenarios where operator time is expensive (offshore sites, limited staffing)',
    costMultiplier: 2.0,
  },
}

/**
 * Apply reward variant to environment configuration
 */
export function applyRewardVariant(variantKey, baseCosts) {
  const variant = REWARD_VARIANTS[variantKey]
  if (!variant) throw new Error(`Unknown reward variant: ${variantKey}`)

  const rewards = {
    correct: variant.correct,
    wrong: variant.wrong,
    abstain: variant.abstain,
  }

  const costs = variant.costMultiplier
    ? Object.fromEntries(Object.entries(baseCosts).map(([k, v]) => [k, v * variant.costMultiplier]))
    : baseCosts

  return { rewards, costs, metadata: { variant: variantKey, name: variant.name, rationale: variant.rationale } }
}
