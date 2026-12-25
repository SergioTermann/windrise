// ② 数据层 —— Query Rewrite Audit（槽位来源 / source span / 质量状态）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildQueryRewriteAudit,
  buildWindOpsArchitecturePayload,
  buildWindOpsCase,
  WINDOPS_REWRITE_VERSION,
} from '../index.mjs'

test('buildQueryRewriteAudit 产出版本、改写Query、槽位来源和 source span', () => {
  const c = buildWindOpsCase('12号风场 WTG-003 金风 GW82-1500 故障码100 近30分钟变桨报警 SCADA趋势跳变')
  const audit = c.queryRewrite
  assert.equal(audit.version, WINDOPS_REWRITE_VERSION)
  assert.equal(audit.status, 'success')
  assert.match(audit.rewrittenQuery, /WTG-003/)
  assert.equal(audit.slots.turbine_id.value, 'WTG-003')
  assert.match(audit.slots.turbine_id.sourceSpan, /WTG-003/)
  assert.equal(audit.slots.fault_code.value, '100')
  assert.match(audit.slots.fault_code.sourceSpan, /100/)
  assert.equal(audit.slots.models.values[0].value, 'GW82-1500')
  assert.match(audit.slots.models.values[0].sourceSpan, /GW82-1500/)
  assert.ok(audit.quality.slotCoverage >= 0.8)
})

test('buildQueryRewriteAudit 上下文槽位标记为 context，不伪造 source span', () => {
  const c = buildWindOpsCase('变桨低压 近30分钟 SCADA趋势跳变', {
    windFarmId: '12',
    windFarmName: '示范风场',
    models: ['机型X'],
  })
  assert.equal(c.queryRewrite.slots.wind_farm_id.source, 'context')
  assert.equal(c.queryRewrite.slots.wind_farm_id.sourceSpan, '')
  assert.equal(c.queryRewrite.slots.models.values[0].source, 'context')
  assert.equal(c.queryRewrite.slots.models.values[0].sourceSpan, '')
})

test('buildQueryRewriteAudit 不把纯故障码幻觉成机型', () => {
  const c = buildWindOpsCase('故障码303804怎么处理')
  assert.equal(c.faultCode, '303804')
  assert.equal(c.queryRewrite.slots.models, undefined)
  assert.ok(c.queryRewrite.quality.guards.some(guard => guard.id === 'no_hallucinated_model' && guard.status === 'pass'))
})

test('缺失关键槽位时 queryRewrite 标记 needs_input', () => {
  const audit = buildQueryRewriteAudit('随便说点什么', {}, buildWindOpsCase('随便说点什么'))
  assert.equal(audit.status, 'needs_input')
  assert.ok(audit.missingSlots.includes('系统/部件'))
  assert.ok(audit.quality.failedReasons.some(item => item.includes('系统/部件')))
})

test('buildWindOpsArchitecturePayload trace 写入 queryRewrite 摘要', () => {
  const payload = buildWindOpsArchitecturePayload('3号机变桨24V低压 303804 近30分钟SCADA趋势跳变')
  assert.equal(payload.case.queryRewrite.version, WINDOPS_REWRITE_VERSION)
  assert.ok(payload.trace.queryRewrite)
  assert.equal(payload.trace.queryRewrite.version, WINDOPS_REWRITE_VERSION)
  assert.ok(Number.isFinite(payload.trace.queryRewrite.slotCoverage))
})
