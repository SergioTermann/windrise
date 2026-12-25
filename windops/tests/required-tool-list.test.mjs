// ④ 模型应用层 —— Required Tool List / 工具覆盖审计
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  auditRequiredToolCoverage,
  buildWindOpsArchitecturePayload,
  buildWindOpsArchitectureContext,
  runTool,
  WINDOPS_REQUIRED_TOOL_LIST_VERSION,
} from '../index.mjs'

test('故障码 + SCADA 趋势场景要求证据检索与运行趋势工具', () => {
  const payload = buildWindOpsArchitecturePayload(
    '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变',
    { windFarmId: '12', models: ['机型X'] },
    '最可能判断：故障码303804按变桨24V低压处理。',
  )
  assert.equal(payload.required_tool_list.version, WINDOPS_REQUIRED_TOOL_LIST_VERSION)
  assert.deepEqual(
    payload.required_tool_list.requiredTools.map(item => item.id),
    ['evidence_retrieval', 'operating_timeseries'],
  )
  assert.ok(payload.planner.requiredTools.some(item => item.id === 'operating_timeseries'))
  assert.ok(payload.trace.requiredToolList.requiredTools.some(item => item.id === 'evidence_retrieval'))
})

test('LLMWiki 证据可覆盖 evidence_retrieval，但缺 SCADA Observation 进入 warning', () => {
  const payload = buildWindOpsArchitecturePayload(
    '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变',
    { windFarmId: '12', models: ['机型X'] },
    '最可能判断：故障码303804按变桨24V低压处理。',
  )
  const audit = auditRequiredToolCoverage({
    requiredToolList: payload.required_tool_list,
    architecture: payload,
    toolObservations: [],
    answer: '最可能判断：故障码303804按变桨24V低压处理。',
  })
  assert.equal(audit.status, 'warning')
  assert.ok(audit.results.find(item => item.id === 'evidence_retrieval').covered)
  assert.ok(audit.missingRequiredTools.some(item => item.id === 'operating_timeseries'))
})

test('补齐 get_operating_timeseries Observation 后 required-tool 审计通过', async () => {
  const payload = buildWindOpsArchitecturePayload(
    '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变',
    { windFarmId: '12', models: ['机型X'] },
    '最可能判断：故障码303804按变桨24V低压处理。',
  )
  const tool = await runTool(
    { name: 'get_operating_timeseries', arguments: { turbine_id: 'WTG-003', points: ['pitch_24v_voltage'], window: 'last_30m' } },
    { connectors: { get_operating_timeseries: async () => ({ series: [23.8, 21.1] }) } },
  )
  const audit = auditRequiredToolCoverage({
    requiredToolList: payload.required_tool_list,
    architecture: payload,
    toolObservations: [tool.observation],
    answer: '最可能判断：故障码303804按变桨24V低压处理。',
  })
  assert.equal(audit.status, 'pass')
  assert.equal(audit.coveredCount, 2)
})

test('架构上下文输出 Required Tool List 摘要', () => {
  const context = buildWindOpsArchitectureContext(
    '3号机变桨24V低压 303804 近30分钟SCADA趋势跳变',
    { windFarmId: '12', models: ['机型X'] },
  )
  assert.match(context, /Required Tool List/)
  assert.match(context, /operating_timeseries/)
})
