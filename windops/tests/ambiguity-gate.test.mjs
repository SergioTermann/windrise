// ④ 模型应用层 —— AEG 歧义熵门控（检索前主动澄清）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAmbiguityClarificationAnswer,
  buildAmbiguityEntropyGate,
  buildFaultAmbiguityIndex,
  buildWindOpsArchitecturePayload,
  buildWindOpsCase,
} from '../index.mjs'

const AMBIGUOUS_RECORDS = [
  { code: '100', name: '塔筒非驱动侧摆动偏移量超限', brand: '华仪', model: 'HW2S2000' },
  { code: '100', name: '网侧L1相A/D电流不平衡', brand: '金风', model: 'GW82-1500' },
  { code: '100', name: '网侧L1相A/D电流不平衡', brand: '金风', model: 'GW82-1500' },
  { code: '303804', name: '24V主电源开关故障', brand: '华仪', model: 'HW2S2000' },
  { code: '303804', name: '24V主电源开关故障', brand: '华仪', model: '华仪风机' },
]

test('buildFaultAmbiguityIndex 按故障码含义分布计算香农熵', () => {
  const index = buildFaultAmbiguityIndex(AMBIGUOUS_RECORDS)
  const code100 = index.lookup('100')
  assert.equal(code100.totalRecords, 3)
  assert.equal(code100.meaningCount, 2)
  assert.ok(code100.entropy > 0.9 && code100.entropy < 0.92)
  assert.deepEqual(code100.topMeanings.map(item => item.count), [2, 1])

  const code303804 = index.lookup('303804')
  assert.equal(code303804.meaningCount, 1)
  assert.equal(code303804.entropy, 0)
})

test('buildAmbiguityEntropyGate 高熵且缺少机型时检索前要求澄清', () => {
  const index = buildFaultAmbiguityIndex(AMBIGUOUS_RECORDS)
  const gate = buildAmbiguityEntropyGate(buildWindOpsCase('故障码100是什么'), {
    query: '故障码100是什么',
    index,
  })
  assert.equal(gate.decision, 'clarify_before_retrieval')
  assert.equal(gate.code, '100')
  assert.equal(gate.shouldClarify, true)
  assert.match(gate.question, /机型|厂家|风场/)
  assert.ok(gate.candidates.length >= 2)
})

test('buildAmbiguityEntropyGate 有机型或单义码时放行', () => {
  const index = buildFaultAmbiguityIndex(AMBIGUOUS_RECORDS)
  const scopedCase = buildWindOpsCase('故障码100是什么', { models: ['GW82-1500'] })
  const scoped = buildAmbiguityEntropyGate(scopedCase, {
    query: '故障码100是什么',
    context: { models: ['GW82-1500'] },
    index,
  })
  assert.equal(scoped.decision, 'pass')
  assert.equal(scoped.reason, 'scope_present')

  const singleMeaning = buildAmbiguityEntropyGate(buildWindOpsCase('303804 怎么处理'), {
    query: '303804 怎么处理',
    index,
  })
  assert.equal(singleMeaning.decision, 'pass')
  assert.equal(singleMeaning.reason, 'low_entropy')
})

test('buildWindOpsArchitecturePayload 门控命中时阻断 LLM Wiki 检索并插入 Planner 步骤', () => {
  const index = buildFaultAmbiguityIndex(AMBIGUOUS_RECORDS)
  const payload = buildWindOpsArchitecturePayload('故障码100怎么处理', { ambiguityIndex: index })
  assert.equal(payload.ambiguity_gate.decision, 'clarify_before_retrieval')
  assert.equal(payload.llm_wiki.hit, 'blocked')
  assert.ok(payload.planner.steps.some(step => step.id === 'ambiguity_gate' && step.status === 'needs_input'))
  assert.equal(payload.planner.steps.find(step => step.id === 'retrieve_evidence').status, 'blocked_until_clarified')

  const answer = buildAmbiguityClarificationAnswer(payload.ambiguity_gate)
  assert.match(answer, /避免同一故障码跨机型误命中/)
  assert.match(answer, /故障码|机型|厂家/)
})
