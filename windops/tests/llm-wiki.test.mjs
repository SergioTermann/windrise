// ④ 模型应用层 —— LLM Wiki 三层知识组织（L1缓存 / L2多路召回 / L3分级重排）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createLlmWiki,
  createVectorIndex,
  createKnowledgeGraph,
  createSemanticCache,
  buildWindOpsCase,
  SEED_KNOWLEDGE_GRAPH,
} from '../index.mjs'

test('createVectorIndex 语义相近召回，非零分且降序', () => {
  const idx = createVectorIndex([
    { id: 'a', text: '变桨系统 24V 电源模块低压 充电器 保险' },
    { id: 'b', text: '齿轮箱 油温高 冷却风扇 滤芯' },
  ])
  const hits = idx.search('变桨柜 24V 电压低', 5)
  assert.equal(hits[0].id, 'a')
  assert.ok(hits[0].score > 0)
  if (hits[1]) assert.ok(hits[0].score >= hits[1].score)
})

test('createVectorIndex 空查询返回空', () => {
  const idx = createVectorIndex([{ id: 'a', text: '变桨 24V' }])
  assert.deepEqual(idx.search('', 5), [])
})

test('createKnowledgeGraph 沿部件-故障-措施-备件邻接产出清单', () => {
  const kg = createKnowledgeGraph(SEED_KNOWLEDGE_GRAPH)
  const n = kg.neighborsForCase({ component: '变桨系统', faultCode: '303804' })
  assert.ok(n.parts.some(p => p.key === 'PS-24V-01'))
  assert.ok(n.measures.length >= 1)
  assert.ok(n.points.some(p => p.key === 'pitch_24v_voltage'))
})

test('createKnowledgeGraph evidenceForCase 标注 via=graph 与来源分级', () => {
  const kg = createKnowledgeGraph(SEED_KNOWLEDGE_GRAPH)
  const ev = kg.evidenceForCase({ component: '变桨系统', faultCode: '303804' })
  assert.ok(ev.length > 0)
  assert.ok(ev.every(e => e.via.includes('graph')))
  assert.ok(ev.some(e => e.source === 'manual'))
})

test('createKnowledgeGraph 未命中部件返回空清单', () => {
  const kg = createKnowledgeGraph(SEED_KNOWLEDGE_GRAPH)
  const n = kg.neighborsForCase({ component: '不存在部件' })
  assert.equal(n.parts.length, 0)
  assert.equal(n.measures.length, 0)
})

test('LLM Wiki L2 命中：多路召回 + 官方手册优先 + 历史工单标注', () => {
  const wiki = createLlmWiki()
  const c = buildWindOpsCase('3号机变桨24V低压 303804')
  const r = wiki.lookup(c, { query: '变桨24V低压怎么处理' })
  assert.equal(r.hit, 'L2')
  assert.ok(r.citations.length > 0)
  // 官方手册排在最前。
  assert.equal(r.citations[0].source, 'manual')
  // 历史工单必须标注“历史案例”。
  const wo = r.citations.find(ci => ci.source === 'closed_work_order')
  if (wo) assert.match(wo.note, /历史案例/)
  // 图谱同步产出备件清单。
  assert.ok(r.partsAndPoints.parts.some(p => p.key === 'PS-24V-01'))
})

test('LLM Wiki 多路一致的文档命中通路数 > 1', () => {
  const wiki = createLlmWiki()
  const c = buildWindOpsCase('变桨24V低压 303804')
  const r = wiki.lookup(c, { query: '变桨 24V 电源模块 充电器 保险' })
  const manual = r.evidence.find(e => e.id === 'manual-pitch-24v')
  assert.ok(manual, '应命中手册文档')
  assert.ok(manual.via.length >= 2, `多路召回应命中多个通路，实际 via=${manual.via}`)
})

test('LLM Wiki 适用条件门控：剔除跨部件/跨故障码的不适用证据', () => {
  const wiki = createLlmWiki()
  const c = buildWindOpsCase('3号机变桨24V低压 303804 近30分钟电压波动 停机')
  const r = wiki.lookup(c, { query: '变桨24V低压怎么处理' })
  const ids = r.citations.map(ci => ci.id)
  // 齿轮箱(512006)、偏航等跨部件文档在有在案证据时应被剔除。
  assert.ok(!ids.some(id => id.includes('gearbox')), `不应含齿轮箱证据：${ids}`)
  assert.ok(!ids.some(id => id.includes('yaw')), `不应含偏航证据：${ids}`)
  // 同故障码的手册排在最前。
  assert.equal(r.citations[0].id, 'manual-pitch-24v')
})

test('LLM Wiki 范围限定检索：同码按机型保留匹配证据并剔除冲突手册', () => {
  const wiki = createLlmWiki({
    graph: { nodes: [], edges: [] },
    documents: [
      {
        id: 'manual-100-hw',
        source: 'manual',
        component: '变桨系统',
        faultCode: '100',
        model: 'HW2S2000',
        applicability: '华仪 HW2S2000',
        text: '华仪 HW2S2000 变桨系统 故障码100：塔筒摆动偏移量超限。',
      },
      {
        id: 'manual-100-gw',
        source: 'manual',
        component: '变桨系统',
        faultCode: '100',
        model: 'GW82-1500',
        applicability: '金风 GW82-1500',
        text: '金风 GW82-1500 变桨系统 故障码100：网侧L1相A/D电流不平衡。',
      },
      {
        id: 'sop-100-generic',
        source: 'sop',
        component: '变桨系统',
        faultCode: '100',
        applicability: '全场站通用',
        text: '故障码100 现场处置通用 SOP：先确认停机、作业票和伴随告警。',
      },
    ],
  })
  const c = buildWindOpsCase('GW82-1500 故障码100 变桨报警')
  const r = wiki.lookup(c, { query: '故障码100 变桨怎么处理' })
  const ids = r.citations.map(ci => ci.id)
  assert.equal(r.citations[0].id, 'manual-100-gw')
  assert.equal(r.citations[0].scopeMatched, true)
  assert.ok(!ids.includes('manual-100-hw'), `不应含冲突机型手册：${ids}`)
  assert.ok(ids.includes('sop-100-generic'), `通用SOP应保留：${ids}`)
})

test('LLM Wiki 无部件对齐信息时不做适用性剔除（宽召回）', () => {
  const wiki = createLlmWiki()
  // 无法识别部件/故障码的泛查询：仍按文本相似返回，不因门控清空。
  const c = buildWindOpsCase('油温')
  const r = wiki.lookup(c, { query: '油温高' })
  assert.ok(r.citations.length > 0)
})

test('LLM Wiki L1 语义缓存命中优先于多路召回', () => {
  const cache = createSemanticCache()
  const wiki = createLlmWiki({ cache })
  const c = buildWindOpsCase('齿轮箱油温高 512006')
  wiki.promoteToCache(c, { text: '标准处置卡：先查冷却回路', citations: [{ id: 'faq-1' }] })
  const r = wiki.lookup(c, { query: '齿轮箱油温高' })
  assert.equal(r.hit, 'L1')
  assert.equal(r.cached, true)
  assert.equal(r.answer.text, '标准处置卡：先查冷却回路')
})

test('LLM Wiki 无关查询无命中', () => {
  const wiki = createLlmWiki()
  const c = buildWindOpsCase('食堂今天吃什么')
  const r = wiki.lookup(c, { query: '食堂今天吃什么' })
  assert.equal(r.hit, 'none')
  assert.equal(r.citations.length, 0)
})
