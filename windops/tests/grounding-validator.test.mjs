// ④ 模型应用层 —— Grounding Validator（故障码 / 机型 / 引用一致性）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyGroundingSuitabilityLine,
  buildAmbiguityEntropyGate,
  buildFaultAmbiguityIndex,
  buildWindOpsCase,
  validateWindOpsGrounding,
} from '../index.mjs'

test('validateWindOpsGrounding 故障码和机型都匹配时放行', () => {
  const grounding = validateWindOpsGrounding({
    caseInfo: buildWindOpsCase('金风 GW82-1500 故障码100 变桨报警'),
    answer: '最可能判断：故障码100按网侧L1相A/D电流不平衡处理。',
    citations: [{
      id: 'manual-100-gw',
      source: 'manual',
      tier: '厂家手册/故障码表',
      faultCode: '100',
      model: 'GW82-1500',
      applicability: '金风 GW82-1500',
      snippet: '金风 GW82-1500 故障码100：网侧L1相A/D电流不平衡。',
      scopeMatched: true,
    }],
  })
  assert.equal(grounding.status, 'grounded')
  assert.equal(grounding.decision, 'use_as_grounded_answer')
  assert.match(grounding.suitabilityLine, /GW82-1500/)
})

test('validateWindOpsGrounding 回答显式错码时标记未通过', () => {
  const grounding = validateWindOpsGrounding({
    caseInfo: buildWindOpsCase('故障码100 变桨报警'),
    answer: '最可能判断：故障码303804是24V主电源开关故障。',
    citations: [{
      id: 'manual-100',
      source: 'manual',
      faultCode: '100',
      snippet: '故障码100：网侧L1相A/D电流不平衡。',
    }],
  })
  assert.equal(grounding.status, 'ungrounded')
  assert.equal(grounding.decision, 'reject_code_mismatch')
  assert.ok(grounding.checks.some(check => check.id === 'answer_fault_code' && check.status === 'fail'))
})

test('validateWindOpsGrounding 只有通用资料时给相近参考提示', () => {
  const grounding = validateWindOpsGrounding({
    caseInfo: buildWindOpsCase('GW82-1500 故障码100 变桨报警'),
    answer: '最可能判断：故障码100先按通用SOP核查伴随告警。',
    citations: [{
      id: 'sop-100-generic',
      source: 'sop',
      faultCode: '100',
      applicability: '全场站通用',
      snippet: '故障码100 现场处置通用 SOP。',
    }],
  })
  assert.equal(grounding.status, 'partially_grounded')
  assert.equal(grounding.decision, 'answer_with_scope_warning')
  assert.match(grounding.suitabilityLine, /仅作为相近资料参考/)
})

test('validateWindOpsGrounding AEG 阻断时返回 block_until_clarified', () => {
  const index = buildFaultAmbiguityIndex([
    { code: '100', name: '塔筒摆动偏移量超限', brand: '华仪', model: 'HW2S2000' },
    { code: '100', name: '网侧L1相A/D电流不平衡', brand: '金风', model: 'GW82-1500' },
  ])
  const caseInfo = buildWindOpsCase('故障码100怎么处理')
  const gate = buildAmbiguityEntropyGate(caseInfo, { query: '故障码100怎么处理', index })
  const grounding = validateWindOpsGrounding({ caseInfo, ambiguityGate: gate, citations: [] })
  assert.equal(grounding.status, 'blocked')
  assert.equal(grounding.decision, 'block_until_clarified')
  assert.match(grounding.suitabilityLine, /已暂停检索/)
})

test('applyGroundingSuitabilityLine 插入或替换资料适配性行', () => {
  const grounding = {
    status: 'grounded',
    decision: 'use_as_grounded_answer',
    suitabilityLine: '资料适配性：已按 303804 与 LLMWiki 证据对齐。',
  }
  const inserted = applyGroundingSuitabilityLine([
    '最可能判断：先查变桨24V电源。',
    '现场验证：测量母线电压。',
  ].join('\n'), grounding)
  assert.match(inserted.split('\n')[1], /资料适配性/)

  const replaced = applyGroundingSuitabilityLine([
    '最可能判断：先查变桨24V电源。',
    '资料适配性：旧提示。',
    '现场验证：测量母线电压。',
  ].join('\n'), grounding)
  assert.equal((replaced.match(/资料适配性/g) || []).length, 1)
  assert.match(replaced, /303804/)
})
