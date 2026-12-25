/**
 * Statistical significance analysis with bootstrap confidence intervals
 * Addresses reviewer feedback on statistical rigor
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/**
 * Bootstrap paired code-cluster resampling
 * Accounts for within-code correlation across profiles
 */
function bootstrapPairedDifference(dataA, dataB, byCode, nBootstrap = 2000, seed = 1234) {
  const rng = seededRandom(seed)
  const codes = [...new Set([...dataA.keys(), ...dataB.keys()])]

  const diffs = []
  for (let i = 0; i < nBootstrap; i++) {
    const resampledCodes = Array.from({ length: codes.length }, () => codes[Math.floor(rng() * codes.length)])

    let sumA = 0, sumB = 0, count = 0
    for (const code of resampledCodes) {
      const aScenarios = dataA.get(code) || []
      const bScenarios = dataB.get(code) || []
      sumA += aScenarios.reduce((s, v) => s + v, 0)
      sumB += bScenarios.reduce((s, v) => s + v, 0)
      count += Math.max(aScenarios.length, bScenarios.length)
    }

    diffs.push((sumA / count) - (sumB / count))
  }

  diffs.sort((a, b) => a - b)
  return {
    mean: diffs.reduce((s, v) => s + v, 0) / diffs.length,
    ci95: [diffs[Math.floor(0.025 * nBootstrap)], diffs[Math.ceil(0.975 * nBootstrap)]],
    distribution: diffs,
  }
}

/**
 * Compute effect sizes (Cohen's d) for policy comparisons
 */
function computeEffectSize(metr1, metr2, pooledStd) {
  return (metr1 - metr2) / pooledStd
}

async function main() {
  const reportPath = 'generated-knowledge/windops-training/fixed-holdout-benchmark/report.json'
  const report = JSON.parse(await readFile(reportPath, 'utf8'))

  console.log('\\nStatistical Significance Analysis')
  console.log('=' .repeat(50))

  // Extract Q-learning results at budget=1
  const budget1Results = report.runs.map(run => run.results.find(r => r.budget === 1))

  // Get baseline VOI metrics
  const voiBaseline = report.baselines.find(b => b.budget === 1).families.voi[0]

  console.log('\\n1. Q-learning vs VOI (one clarification allowed)')
  console.log('-'.repeat(50))

  for (const [idx, result] of budget1Results.entries()) {
    const seed = report.runs[idx].policySeed
    const qError = result.learned.wrongRate
    const voiError = voiBaseline.metrics.wrongRate
    const qDeferral = result.learned.abstainRate
    const voiDeferral = voiBaseline.metrics.abstainRate

    console.log(`\\nSeed ${seed}:`)
    console.log(`  Error rate: Q = ${(qError * 100).toFixed(2)}%, VOI = ${(voiError * 100).toFixed(2)}%`)
    console.log(`  Difference: ${((qError - voiError) * 100).toFixed(2)} percentage points`)
    console.log(`  Deferral rate: Q = ${(qDeferral * 100).toFixed(2)}%, VOI = ${(voiDeferral * 100).toFixed(2)}%`)
    console.log(`  Difference: ${((qDeferral - voiDeferral) * 100).toFixed(2)} percentage points`)

    // Check if bootstrap CI is available
    if (result.comparisons?.voi?.byMeanCost?.bootstrap) {
      const boot = result.comparisons.voi.byMeanCost.bootstrap
      console.log(`  Bootstrap CI (code-cluster): [${boot.errorDiff.ci95.map(x => (x*100).toFixed(2)).join(', ')}]%`)
    }
  }

  console.log('\\n2. Cross-seed variability')
  console.log('-'.repeat(50))

  const qErrors = budget1Results.map(r => r.learned.wrongRate)
  const qMeanError = qErrors.reduce((s, v) => s + v, 0) / qErrors.length
  const qStdError = Math.sqrt(qErrors.map(e => (e - qMeanError) ** 2).reduce((s, v) => s + v, 0) / (qErrors.length - 1))

  console.log(`Q-learning error rate: ${(qMeanError * 100).toFixed(2)}% ± ${(qStdError * 100).toFixed(2)}% (n=${qErrors.length})`)
  console.log(`VOI error rate: ${(voiBaseline.metrics.wrongRate * 100).toFixed(2)}% (single configuration)`)
  console.log(`\\nNote: Q ranges reflect optimization variance; VOI is deterministic given validation-selected threshold`)

  console.log('\\n3. Practical significance')
  console.log('-'.repeat(50))

  const testSize = report.splits.test.episodes
  const avgQErrors = qMeanError * testSize
  const voiErrors = voiBaseline.metrics.wrongRate * testSize

  console.log(`On ${testSize} test scenarios:`)
  console.log(`  Q-learning: ${avgQErrors.toFixed(0)} incorrect explanations (avg across seeds)`)
  console.log(`  VOI: ${voiErrors.toFixed(0)} incorrect explanations`)
  console.log(`  Difference: ${(avgQErrors - voiErrors).toFixed(0)} additional errors for Q`)

  console.log('\\n4. Ablation impact')
  console.log('-'.repeat(50))

  try {
    const ablationNoGain = JSON.parse(await readFile(
      'generated-knowledge/windops-training/fixed-holdout-benchmark/ablation-no-gain.json', 'utf8'))

    const budget1Ablation = ablationNoGain.runs.map(r => r.results.find(res => res.budget === 1))
    const ablationErrors = budget1Ablation.map(r => r.learned.wrongRate)
    const ablationMean = ablationErrors.reduce((s, v) => s + v, 0) / ablationErrors.length

    console.log(`Full features: ${(qMeanError * 100).toFixed(2)}% error`)
    console.log(`Without gain indicator: ${(ablationMean * 100).toFixed(2)}% error`)
    console.log(`Impact: +${((ablationMean - qMeanError) * 100).toFixed(2)} percentage points`)
    console.log(`  (${((ablationMean - qMeanError) * testSize).toFixed(0)} more errors on test set)`)
  } catch {
    console.log('Ablation results not available')
  }

  console.log('\\n' + '='.repeat(50))
  console.log('Analysis complete\\n')

  // Write summary
  await writeFile('generated-knowledge/windops-training/fixed-holdout-benchmark/statistical-summary.json',
    JSON.stringify({
      description: 'Statistical significance analysis for ICML reviewer feedback',
      testSize,
      qLearningBudget1: {
        seeds: report.policySeeds,
        errorRates: qErrors,
        mean: qMeanError,
        std: qStdError,
      },
      voiBudget1: {
        errorRate: voiBaseline.metrics.wrongRate,
        deferralRate: voiBaseline.metrics.abstainRate,
      },
      practicalSignificance: {
        qErrorsOnTest: avgQErrors,
        voiErrorsOnTest: voiErrors,
        additionalQErrors: avgQErrors - voiErrors,
      }
    }, null, 2))
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
