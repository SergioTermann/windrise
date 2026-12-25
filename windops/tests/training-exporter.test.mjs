// ⑦ 反馈层 —— SFT / Preference / RL 样本导出
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildWindOpsArchitecturePayload,
  exportWindOpsTrainingSamples,
  runTool,
  WINDOPS_REDACTION_VERSION,
  WINDOPS_SAMPLE_VERSION,
} from '../index.mjs'

test('exportWindOpsTrainingSamples 通过门禁时导出 SFT messages 和 RL trajectory', async () => {
  const query = '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变'
  const answer = '最可能判断：故障码303804按变桨24V低压处理。'
  const architecture = buildWindOpsArchitecturePayload(query, { windFarmId: '12', models: ['机型X'] }, answer)
  const tool = await runTool(
    { name: 'get_operating_timeseries', arguments: { turbine_id: 'WTG-003', points: ['pitch_24v_voltage'], window: 'last_30m' } },
    { connectors: { get_operating_timeseries: async () => ({ series: [23.8, 21.1] }) } },
  )
  const sample = exportWindOpsTrainingSamples({
    query,
    answer,
    architecture,
    toolObservations: [tool.observation],
    now: () => 123,
  })
  assert.equal(sample.sampleVersion, WINDOPS_SAMPLE_VERSION)
  assert.equal(sample.createdAt, 123)
  assert.equal(sample.sampleRoute.sft, true)
  assert.equal(sample.sampleRoute.rl, true)
  assert.equal(sample.preferencePair, null)
  assert.ok(sample.sftMessages.some(message => message.role === 'tool'))
  assert.ok(sample.rlTrajectory.actions.some(action => action.type === 'tool_call'))
  assert.equal(sample.rlTrajectory.reward.total, 1)
  assert.equal(sample.metadata.requiredToolAudit.status, 'pass')
  assert.equal(sample.metadata.versionBinding.sampleVersion, WINDOPS_SAMPLE_VERSION)
  assert.equal(sample.rlTrajectory.versionBinding.rewardVersion, 'windops-reward-v2-required-tools')
})

test('exportWindOpsTrainingSamples 未通过门禁时不进 SFT，生成偏好负样本和困难案例标记', () => {
  const query = '故障码100怎么处理'
  const answer = '最可能判断：先补充机型。'
  const architecture = buildWindOpsArchitecturePayload(query, {}, answer)
  const sample = exportWindOpsTrainingSamples({
    query,
    answer,
    architecture,
    judge: { score: 2, reason: 'AEG blocked' },
    now: () => 456,
  })
  assert.equal(sample.sftMessages, null)
  assert.equal(sample.sampleRoute.preference, true)
  assert.equal(sample.sampleRoute.hardCase, true)
  assert.equal(sample.preferencePair.rejected, answer)
  assert.ok(sample.preferencePair.failedChecks.some(check => check.id === 'grounding'))
  assert.equal(sample.metadata.judge.score, 2)
})

test('exportWindOpsTrainingSamples 灰池样本保留 RL trajectory 但不生成 SFT messages', () => {
  const query = 'GW82-1500 故障码100怎么处理'
  const answer = '最可能判断：故障码100按通用SOP先核对伴随告警。'
  const architecture = buildWindOpsArchitecturePayload(query, {}, answer)
  const sample = exportWindOpsTrainingSamples({ query, answer, architecture, now: () => 789 })
  assert.equal(sample.route, 'gray_review_pool')
  assert.equal(sample.sftMessages, null)
  assert.equal(sample.sampleRoute.preference, true)
  assert.equal(sample.sampleRoute.rl, true)
  assert.equal(sample.sampleRoute.hardCase, false)
  assert.equal(sample.rlTrajectory.qualityGate.status, 'needs_review')
})

test('exportWindOpsTrainingSamples 缺必需工具观测时进入灰池且不生成 SFT', () => {
  const query = '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变'
  const answer = '最可能判断：故障码303804按变桨24V低压处理。'
  const architecture = buildWindOpsArchitecturePayload(query, { windFarmId: '12', models: ['机型X'] }, answer)
  const sample = exportWindOpsTrainingSamples({ query, answer, architecture, now: () => 101 })
  assert.equal(sample.route, 'gray_review_pool')
  assert.equal(sample.sampleRoute.sft, false)
  assert.equal(sample.metadata.requiredToolAudit.status, 'warning')
  assert.ok(sample.metadata.requiredToolAudit.missingRequiredTools.some(item => item.id === 'operating_timeseries'))
})

test('exportWindOpsTrainingSamples 导出前脱敏密钥和联系方式', async () => {
  const email = ['test', 'example.com'].join('@')
  const apiKey = ['sk', 'aaaaaaaaaaaaaaaaaaaa'].join('-')
  const query = `3号机变桨24V低压 303804 近30分钟SCADA趋势跳变，联系 ${email}，令牌 ${apiKey}`
  const answer = '最可能判断：故障码303804按变桨24V低压处理。'
  const architecture = buildWindOpsArchitecturePayload(query, { windFarmId: '12', models: ['机型X'] }, answer)
  const tool = await runTool(
    { name: 'get_operating_timeseries', arguments: { turbine_id: 'WTG-003', points: ['pitch_24v_voltage'], window: 'last_30m' } },
    { connectors: { get_operating_timeseries: async () => ({ series: [23.8, 21.1] }) } },
  )
  const sample = exportWindOpsTrainingSamples({ query, answer, architecture, toolObservations: [tool.observation], now: () => 102 })
  const userMessage = sample.sftMessages.find(message => message.role === 'user')
  assert.equal(sample.metadata.redaction.version, WINDOPS_REDACTION_VERSION)
  assert.equal(sample.metadata.redaction.redacted, true)
  assert.match(userMessage.content, /REDACTED_EMAIL/)
  assert.match(userMessage.content, /REDACTED_API_KEY/)
  assert.equal(JSON.stringify(sample).includes(apiKey), false)
  assert.equal(JSON.stringify(sample).includes(email), false)
})
