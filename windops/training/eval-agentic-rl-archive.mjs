import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readDefaultFaultIndexRecords } from '../core/ambiguity-entropy-gate.mjs'
import { readArchiveEpisodes } from './agentic-rl-archive.mjs'
import { buildReplayDataset, REPLAY_VERSION } from './agentic-rl-environment.mjs'
import { ASK_BUDGETS, calibrateAeg, evaluateComparison, learnedPolicy, loadPolicyArtifact } from './agentic-rl-policy.mjs'

const { values } = parseArgs({
  options: {
    archive: { type: 'string' },
    policy: { type: 'string', default: 'generated-knowledge/windops-training/agentic-rl-v2/policy.json' },
    out: { type: 'string', default: 'generated-knowledge/windops-training/agentic-rl-v2/archive-report.json' },
    help: { type: 'boolean', default: false },
  },
})

if (values.help) console.log('Usage: npm run eval:agentic-rl:archive -- --archive CASES_JSONL [--policy POLICY_JSON] [--out REPORT_JSON]')
else await main()

async function main() {
  if (!values.archive) throw new Error('--archive is required')
  const output = resolve(values.out)
  if ([values.archive, values.policy].some(input => resolve(input) === output)) {
    throw new Error('--out must differ from the archive and policy input paths')
  }
  const [text, policy] = await Promise.all([readFile(values.archive, 'utf8'), loadPolicyArtifact(values.policy)])
  const dataset = buildReplayDataset(readDefaultFaultIndexRecords(), policy.seed)
  const { episodes, rows, excluded } = readArchiveEpisodes(text, dataset)
  if (!episodes.length) throw new Error(`No archive cases in the policy holdout (${JSON.stringify({ rows, excluded })})`)

  const results = []
  for (const budget of ASK_BUDGETS) {
    const settings = await calibrateAeg(dataset, budget)
    results.push(await evaluateComparison(dataset, episodes, budget, learnedPolicy(policy.weights), settings))
  }
  const report = {
    version: REPLAY_VERSION,
    source: 'user-supplied work orders and read-only alarm exports',
    policySeed: policy.seed,
    rows,
    evaluated: episodes.length,
    codes: new Set(episodes.map(episode => episode.target.code)).size,
    casesWithAlarmSnapshot: episodes.filter(episode => episode.recorded.alarmSnapshot).length,
    casesWithRecordedClarification: episodes.filter(episode => Object.keys(episode.recorded.clarifications).length).length,
    excluded,
    results,
  }
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, JSON.stringify(report, null, 2) + '\n')
  console.log(`Evaluated ${episodes.length} archived cases. Report: ${output}`)
}
