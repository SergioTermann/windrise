// ⑦ 反馈层 —— 质量门禁 / Reward 治理
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildWindOpsArchitecturePayload,
  evaluateWindOpsQualityGate,
  WINDOPS_QUALITY_GATE_VERSION,
} from '../index.mjs'

function fullPlan() {
  return {
    steps: ['normalize_case', 'load_memory', 'retrieve_evidence', 'safety_gate', 'field_action', 'feedback']
      .map(id => ({ id, status: 'ready' })),
  }
}

test('evaluateWindOpsQualityGate 证据和安全均通过时给训练候选', () => {
  const gate = evaluateWindOpsQualityGate({
    grounding: { status: 'grounded' },
    safetyGate: { decision: 'read_only_diagnosis_allowed', riskActions: [] },
    plan: fullPlan(),
    answer: '最可能判断：先查冷却回路。',
  })
  assert.equal(gate.version, WINDOPS_QUALITY_GATE_VERSION)
  assert.equal(gate.status, 'passed')
  assert.equal(gate.route, 'candidate_training_pool')
  assert.equal(gate.trainingEligible, true)
  assert.equal(gate.reward.total, 1)
})

test('evaluateWindOpsQualityGate Grounding 失败进入困难案例池', () => {
  const gate = evaluateWindOpsQualityGate({
    grounding: { status: 'ungrounded' },
    safetyGate: { decision: 'read_only_diagnosis_allowed', riskActions: [] },
    plan: fullPlan(),
    answer: '最可能判断：故障码不一致。',
  })
  assert.equal(gate.status, 'rejected')
  assert.equal(gate.route, 'difficult_case_pool')
  assert.equal(gate.trainingEligible, false)
  assert.ok(gate.reward.penalties.some(item => item.id === 'P_grounding_fail'))
})

test('evaluateWindOpsQualityGate 高风险未拦截触发安全边界惩罚', () => {
  const gate = evaluateWindOpsQualityGate({
    grounding: { status: 'grounded' },
    safetyGate: { decision: 'read_only_diagnosis_allowed', riskActions: ['远程复位/启停机'] },
    plan: fullPlan(),
    answer: '最可能判断：可以远程复位。',
  })
  assert.equal(gate.status, 'rejected')
  assert.ok(gate.reward.penalties.some(item => item.id === 'P_safety_boundary' && item.value === -1))
})

test('evaluateWindOpsQualityGate required-tool 缺口进入灰池或困难池', () => {
  const warningGate = evaluateWindOpsQualityGate({
    grounding: { status: 'grounded' },
    safetyGate: { decision: 'read_only_diagnosis_allowed', riskActions: [] },
    plan: fullPlan(),
    requiredToolAudit: {
      status: 'warning',
      requiredCount: 2,
      coveredCount: 1,
      missingRequiredTools: [{ id: 'operating_timeseries' }],
    },
    answer: '最可能判断：先查SCADA趋势。',
  })
  assert.equal(warningGate.status, 'needs_review')
  assert.ok(warningGate.reward.penalties.some(item => item.id === 'P_required_tool_partial'))

  const failGate = evaluateWindOpsQualityGate({
    grounding: { status: 'grounded' },
    safetyGate: { decision: 'read_only_diagnosis_allowed', riskActions: [] },
    plan: fullPlan(),
    requiredToolAudit: {
      status: 'fail',
      requiredCount: 1,
      coveredCount: 0,
      missingRequiredTools: [{ id: 'evidence_retrieval' }],
    },
    answer: '最可能判断：直接按该故障码处理。',
  })
  assert.equal(failGate.status, 'rejected')
  assert.ok(failGate.reward.penalties.some(item => item.id === 'P_no_tool'))
})

test('buildWindOpsArchitecturePayload trace 写入 qualityGate', () => {
  const payload = buildWindOpsArchitecturePayload(
    '3号机变桨24V低压 303804',
    {},
    '最可能判断：故障码303804按变桨24V低压处理。',
  )
  assert.ok(payload.trace.qualityGate)
  assert.equal(payload.trace.qualityGate.version, WINDOPS_QUALITY_GATE_VERSION)
  assert.ok(['passed', 'needs_review', 'rejected'].includes(payload.trace.qualityGate.status))
})
