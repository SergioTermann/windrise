import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildReplayDataset, COSTS, createReplayEnvironment, OUTCOME_REWARDS } from '../training/agentic-rl-environment.mjs'
import { aegPolicy, bootstrapPairedOutcomeRates, evaluatePolicy, learnedPolicy, matchAegEffort, trainPolicy } from '../training/agentic-rl-policy.mjs'
import { createAgenticReplayDemo } from '../training/agentic-rl-demo.mjs'
import { readArchiveEpisodes } from '../training/agentic-rl-archive.mjs'
import { fitRuleBaselines } from '../training/agentic-rl-rule-baselines.mjs'

const records = Array.from({ length: 50 }, (_, offset) => {
  const code = String(300 + offset)
  return [
    { code, name: '故障甲', model: 'AA1', brand: 'A', site: '场站甲', source: `${code}:1` },
    { code, name: '故障乙', model: 'BB1', brand: 'B', site: '场站乙', source: `${code}:2` },
  ]
}).flat()
const seed = 42

function findEpisode(dataset, profile) {
  return dataset.splits.train.find(episode => episode.profile.id === profile && episode.target.model === 'BB1')
}

test('splits keep all scenarios and duplicate labels for a full code together', () => {
  const dataset = buildReplayDataset([...records, { ...records[0], source: 'duplicate:3' }], seed)
  const codes = new Set()
  for (const split of Object.values(dataset.splits)) {
    assert.ok(split.length > 0)
    for (const code of new Set(split.map(episode => episode.target.code))) {
      assert.ok(!codes.has(code))
      assert.equal(split.filter(episode => episode.target.code === code).length, 12)
      codes.add(code)
    }
  }
  assert.equal(codes.size, 50)
})

test('scope replies change the grounded diagnosis and consume the ask budget', async () => {
  const dataset = buildReplayDataset(records, seed)
  const episode = findEpisode(dataset, 'model')
  const environment = createReplayEnvironment(dataset, episode, 1)
  assert.equal(environment.observe().bestEvidence, null)
  await assert.rejects(environment.step('diagnose'), /Invalid replay action/)
  const manual = await environment.step('lookup_manual')
  assert.equal(manual.reward, -COSTS.manual)
  assert.equal(manual.state.confidence, 0.5)
  const clarified = await environment.step('ask_model')
  assert.deepEqual(clarified.state.scope, { model: 'BB1' })
  assert.ok(!clarified.state.actions.some(action => action.startsWith('ask_')))
  assert.equal(clarified.state.confidence, 1)
  const terminal = await environment.step('diagnose')
  assert.equal(terminal.reward, OUTCOME_REWARDS.correct)
  assert.deepEqual(terminal.state.actions, [])
  assert.equal(environment.result.answer.source, episode.target.source)
  assert.equal(environment.result.cost, COSTS.manual + COSTS.clarification)
})

test('citation-only ambiguity is opt-in and keeps all profiles together', () => {
  const citationAmbiguity = [
    { ...records[0], code: 'CITATION' },
    { ...records[0], code: 'CITATION', model: 'AA2' },
  ]
  const sameCitation = [
    { ...records[0], code: 'SAME' },
    { ...records[0], code: 'SAME', site: 'other site' },
  ]
  const input = [...records, ...citationAmbiguity, ...sameCitation]
  const original = Object.values(buildReplayDataset(input, seed).splits).flat()
  assert.ok(!original.some(({ target }) => ['CITATION', 'SAME'].includes(target.code)))
  const extended = Object.values(buildReplayDataset(input, seed, { includeCitationOnly: true }).splits)
  const counts = extended.map(split => split.filter(({ target }) => target.code === 'CITATION').length)
  assert.deepEqual(counts.filter(Boolean), [12])
  assert.ok(!extended.flat().some(({ target }) => target.code === 'SAME'))
})

test('alarm observations are read-only and may return no scope', async () => {
  const dataset = buildReplayDataset(records, seed)
  for (const [profile, scope] of [['alarm-only', { model: 'BB1' }], ['unavailable', {}]]) {
    const environment = createReplayEnvironment(dataset, findEpisode(dataset, profile), 0)
    assert.ok(!environment.observe().actions.some(action => action.startsWith('ask_')))
    await assert.rejects(environment.step('build_remote_reset_suggestion'), /Invalid replay action/)
    const result = await environment.step('lookup_alarm')
    assert.deepEqual(result.state.scope, scope)
    assert.equal(result.state.bestEvidence, null)
    assert.equal(environment.trace[0].observation.tool.risk, 'read_only')
  }
})

test('a matching fault name still fails when the cited model is inapplicable', async () => {
  const dataset = buildReplayDataset([...records,
    { ...records[0], model: 'AA2', source: '300:3' },
  ], seed)
  const episode = Object.values(dataset.splits).flat().find(({ target, profile }) => target.model === 'AA2' && profile.id === 'model')
  const environment = createReplayEnvironment(dataset, episode, 1)
  await environment.step('lookup_manual')
  const terminal = await environment.step('diagnose')
  assert.equal(terminal.reward, OUTCOME_REWARDS.wrong)
  assert.equal(environment.result.nameMatches, true)
  assert.equal(environment.result.evidenceScopeMatches, false)
})

test('demo waits for a person and replays different branches from the same case', async () => {
  const dataset = buildReplayDataset(records.flatMap(record => [record, {
    ...record, model: record.model + '2', source: record.source + ':2',
  }]), seed)
  const demo = createAgenticReplayDemo(dataset)
  const run = { caseId: 'model', mode: 'aeg', budget: 1 }
  const first = await demo.replay({ ...run, replies: [] })
  assert.equal(first.pending.action, 'ask_scope')
  assert.equal(first.result, null)
  assert.deepEqual(first.trace, [])
  const replied = await demo.replay({ ...run, replies: ['model'] })
  const unknown = await demo.replay({ ...run, replies: ['unknown'] })
  assert.equal(replied.result.outcome, 'correct')
  assert.equal(replied.trace.find(step => step.action === 'lookup_manual').observation.rows, 1)
  assert.equal(unknown.trace.find(step => step.action === 'lookup_manual').observation.rows, 4)
  assert.ok((await demo.replay({ ...run, replies: ['site'] })).error)
})

test('effort matching interpolates between fixed comparators and does not extrapolate', () => {
  const base = { correctRate: 0.4, wrongRate: 0.1, abstainRate: 0.5, meanToolCalls: 1, meanCost: 0.1, meanReward: 0 }
  const variants = [
    { mode: 'none', metrics: { ...base, meanClarifications: 0 } },
    { mode: 'gate', metrics: { ...base, meanClarifications: 0.8, wrongRate: 0.06 } },
    { mode: 'max', metrics: { ...base, meanClarifications: 1, wrongRate: 0.02 } },
  ]
  const match = matchAegEffort(variants, 'meanClarifications', 0.9)
  assert.equal(match.available, true)
  assert.equal(match.lower, 'gate')
  assert.equal(match.upper, 'max')
  assert.equal(match.metrics.meanClarifications, 0.9)
  assert.equal(match.metrics.wrongRate, 0.04)
  assert.equal(matchAegEffort(variants, 'meanClarifications', 1.1).available, false)
})

test('paired bootstrap keeps each fault code together and preserves fixed mixture weights', () => {
  const counts = (wrong, abstain) => new Map([
    ['300', { total: 8, wrong, abstain }],
    ['301', { total: 16, wrong: 2 * wrong, abstain: 2 * abstain }],
  ])
  const learned = counts(1, 3)
  const lower = counts(1, 1)
  const upper = counts(3, 3)
  const result = bootstrapPairedOutcomeRates(learned, lower, upper, 0.5, { draws: 100, seed })
  assert.equal(result.codes, 2)
  assert.deepEqual(result.intervals, { wrong: [-0.125, -0.125], abstain: [0.125, 0.125] })
  assert.throws(() => bootstrapPairedOutcomeRates(learned, new Map(), upper, 0.5), /identical evaluation groups/)
})

test('adaptive rules acquire available information, cite the matching manual, and abstain without sufficient evidence', async () => {
  const dataset = buildReplayDataset(records, seed)
  const episode = dataset.splits.test.find(({ profile }) => profile.id === 'model')
  const rules = fitRuleBaselines(dataset)
  for (const kind of ['entropy', 'voi']) {
    const policy = rules.policy({ kind, minConfidence: 0.57, cutoff: 0.5 })
    const environment = createReplayEnvironment(dataset, episode, 1)
    const first = policy(environment.observe())
    assert.ok(['ask_scope', 'ask_model'].includes(first))
    await environment.step(first)
    assert.equal(policy(environment.observe()), 'lookup_manual')
    await environment.step('lookup_manual')
    assert.equal(policy(environment.observe()), 'diagnose')
    await environment.step('diagnose')
    assert.equal(environment.result.outcome, 'correct')
    assert.equal(policy(createReplayEnvironment(dataset, episode, 0).observe()), 'abstain')
  }
})

test('archive replay only reveals recorded pre-resolution observations and retains code holdout', async () => {
  const dataset = buildReplayDataset(records, seed)
  const code = dataset.splits.test[0].target.code
  const row = {
    caseId: 'fixture-1',
    workOrderRef: 'test-registry/1',
    code,
    openedAt: '2025-01-10T10:00:00Z',
    resolvedAt: '2025-01-10T11:30:00Z',
    diagnosis: { name: '故障乙', scope: { brand: 'B', model: 'BB1' } },
    clarifications: [{ field: 'site', value: '场站乙', observedAt: '2025-01-10T10:05:00Z' }],
    alarmSnapshot: {
      sourceRef: 'test-alarm/1',
      observedAt: '2025-01-10T09:55:00Z',
      availableAt: '2025-01-10T09:56:00Z',
      scope: { model: 'AA1' },
    },
  }
  const { episodes, excluded } = readArchiveEpisodes([
    row, { ...row, caseId: 'fixture-2', code: dataset.splits.train[0].target.code },
  ].map(item => JSON.stringify(item)).join('\n'), dataset)
  assert.equal(excluded.outsidePolicyHoldout, 1)
  const environment = createReplayEnvironment(dataset, episodes[0], 2)
  assert.deepEqual(environment.observe().scope, {})
  assert.equal((await environment.step('ask_model')).state.unavailableReplies, 1)
  assert.deepEqual((await environment.step('lookup_alarm')).state.scope, { model: 'AA1' })
  assert.deepEqual((await environment.step('ask_site')).state.scope, { model: 'AA1', site: '场站乙' })
  await environment.step('lookup_manual')
  assert.deepEqual(environment.observe().actions, ['abstain'])
  assert.throws(() => readArchiveEpisodes(JSON.stringify({
    ...row, alarmSnapshot: { ...row.alarmSnapshot, availableAt: '2025-01-10T11:30:01Z' },
  }), dataset), /available by case opening/)
  assert.throws(() => readArchiveEpisodes([row, row].map(item => JSON.stringify(item)).join('\n'), dataset), /duplicated/)
  const after = readArchiveEpisodes(JSON.stringify(row), dataset, { openedAfter: '2025-01-11T00:00:00Z' })
  assert.equal(after.episodes.length, 0)
  assert.equal(after.excluded.beforeCutoff, 1)
})

test('rollout training is reproducible and evaluation counts each terminal outcome once', async () => {
  const dataset = buildReplayDataset(records, seed)
  const model = await trainPolicy(dataset, { epochs: 2, seed })
  assert.deepEqual(model, await trainPolicy(dataset, { epochs: 2, seed }))
  assert.ok(Object.values(model.weights).some(weight => weight !== 0))
  for (const policy of [learnedPolicy(model.weights), aegPolicy(dataset.index)]) {
    const metrics = await evaluatePolicy(dataset, dataset.splits.test, 1, policy)
    assert.equal(Object.values(metrics.outcomes).reduce((sum, count) => sum + count, 0), metrics.total)
    assert.ok(metrics.meanClarifications <= 1)
    assert.ok(metrics.meanToolCalls <= 2)
  }
})
