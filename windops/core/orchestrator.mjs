// ④ 模型应用层 · WindOpsAgent 编排（StateGraph）
// Case → Memory → Evidence/Model → Plan → SafetyGate → Recommendation → Feedback。
// 对应技术细节第 14 页自研最小可控内核与第 19 页“整体调用链路串讲”。

import { buildWindOpsCase } from '../data/case-builder.mjs'
import { buildWindOpsMemoryRouter } from '../memory/memory-router.mjs'
import { expertRuleFallback } from '../memory/cold-start.mjs'
import { buildWindOpsPlanner } from './planner.mjs'
import { buildWindOpsSafetyGate } from './safety-gate.mjs'
import { createLlmWiki } from './llm-wiki.mjs'
import { buildAmbiguityEntropyGate } from './ambiguity-entropy-gate.mjs'
import { validateWindOpsGrounding } from './grounding-validator.mjs'
import { buildRequiredToolList } from './required-tool-list.mjs'
import { routeWindOpsModel } from '../models/model-router.mjs'
import { evidencePriorityLabels } from '../models/evidence-grader.mjs'
import { analyzeInspection } from '../models/multimodal-inspection.mjs'
import { buildWindOpsFeedbackLoop } from '../feedback/feedback-loop.mjs'
import { buildWindOpsTrace } from '../feedback/trace-logger.mjs'
import { routeWindOpsIntent } from '../business/intent-router.mjs'

// 进程级单例 LLM Wiki（默认知识种子），避免每次编排重建索引。
// 反馈层知识飞轮通过 getWindOpsWiki() 拿到同一实例，把已验证处置卡写回 L1。
let sharedWiki = null
function getWiki() {
  if (!sharedWiki) sharedWiki = createLlmWiki()
  return sharedWiki
}

export function getWindOpsWiki() {
  return getWiki()
}

export const WIND_OPS_ARCHITECTURE_LAYERS = [
  { id: 'business', name: '业务层', responsibility: '接收告警、故障码、现场描述和工单诉求，区分聊天、知识查询、现场排查和复盘。' },
  { id: 'data', name: '数据层', responsibility: '把口语化问题改写为结构化故障Case，补齐风机、机型、部件、故障码、时间窗和运行状态。' },
  { id: 'memory', name: '记忆层', responsibility: '维护风机长期画像、场站上下文、当前故障工作记忆和Agent调用轨迹。' },
  { id: 'core', name: '模型应用层', responsibility: '由Planner拆解诊断路径，按证据、风险和缺口控制回答粒度。' },
  { id: 'tools', name: '工具层', responsibility: '只读接入CMS/SCADA、EAM/CMMS、备件、气象、告警平台和电子票。' },
  { id: 'models', name: '模型层', responsibility: '按任务路由LLM、LLMWiki、Reranker、时序异常检测和多模态识图能力。' },
  { id: 'feedback', name: '反馈层', responsibility: '把工单结果、专家复核、复发率、停机时长和备件结果沉淀回知识与记忆。' },
]

// 运行完整七层链路，返回结构化 payload。
export function runWindOpsAgent(query, context = {}, answer = '') {
  const faultCase = buildWindOpsCase(query, context)
  const intent = routeWindOpsIntent(query, faultCase)
  const memoryRouter = buildWindOpsMemoryRouter(faultCase, query, context)
  const modelRoute = routeWindOpsModel(query, faultCase)
  const ambiguityGate = buildAmbiguityEntropyGate(faultCase, { query, context })
  // LLM Wiki：Case + 记忆上下文 → 三层知识组织，产出分级证据与引用。
  const wiki = ambiguityGate.shouldClarify
    ? emptyWikiResult('AEG 检索前澄清门控')
    : (context.wiki || getWiki()).lookup(faultCase, { query })
  // 多模态巡检识图：现场上传的缺陷标签转结构化证据，进入诊断链。
  const inspection = context.inspection ? analyzeInspection(context.inspection) : null
  const safetyGate = buildWindOpsSafetyGate(query, faultCase)
  const requiredToolList = buildRequiredToolList({
    query,
    caseInfo: faultCase,
    safetyGate,
    ambiguityGate,
    llmWiki: { hit: wiki.hit, citations: wiki.citations },
  })
  // 专家规则兜底：证据为空或高风险时不下确定结论，只给排查路径与证据缺口。
  const fallback = expertRuleFallback(faultCase, {
    evidenceCount: (wiki.evidence?.length || 0) + (inspection?.evidence?.length || 0),
    highRisk: (safetyGate.riskActions?.length || 0) > 0 || Boolean(inspection?.needsExpertReview),
  })
  const planner = buildWindOpsPlanner(faultCase, query, context, {
    citations: wiki.citations,
    partsAndPoints: wiki.partsAndPoints,
    inspection,
    ambiguityGate,
    requiredToolList,
  })
  const grounding = validateWindOpsGrounding({
    caseInfo: faultCase,
    citations: wiki.citations,
    answer,
    ambiguityGate,
    llmWikiHit: wiki.hit,
  })
  const feedbackLoop = buildWindOpsFeedbackLoop(faultCase, answer)
  const trace = buildWindOpsTrace({ caseInfo: faultCase, plan: planner, safetyGate, modelRoute, ambiguityGate, grounding, requiredToolList, answer })
  return {
    layers: WIND_OPS_ARCHITECTURE_LAYERS,
    intent: intent.intent,
    case: faultCase,
    memory_router: memoryRouter,
    model_route: modelRoute,
    evidence_priority: evidencePriorityLabels(),
    ambiguity_gate: ambiguityGate,
    llm_wiki: {
      hit: wiki.hit,
      cached: wiki.cached,
      recall: wiki.recall,
      citations: wiki.citations,
      parts_and_points: wiki.partsAndPoints,
    },
    inspection: inspection
      ? { defects: inspection.defects, highest_severity: inspection.highestSeverity, needs_expert_review: inspection.needsExpertReview, summary: inspection.summary }
      : null,
    expert_fallback: fallback,
    planner,
    required_tool_list: requiredToolList,
    safety_gate: safetyGate,
    grounding,
    feedback_loop: feedbackLoop,
    trace,
  }
}

export function buildWindOpsArchitecturePayload(query, context = {}, answer = '') {
  const result = runWindOpsAgent(query, context, answer)
  // 保持对外 payload 字段稳定，供 CLI 与 HTTP 服务消费。
  return {
    layers: result.layers,
    intent: result.intent,
    case: result.case,
    memory_router: result.memory_router,
    model_route: result.model_route,
    evidence_priority: result.evidence_priority,
    ambiguity_gate: result.ambiguity_gate,
    llm_wiki: result.llm_wiki,
    inspection: result.inspection,
    expert_fallback: result.expert_fallback,
    planner: result.planner,
    required_tool_list: result.required_tool_list,
    safety_gate: result.safety_gate,
    grounding: result.grounding,
    feedback_loop: result.feedback_loop,
    trace: result.trace,
  }
}

export function buildWindOpsArchitectureContext(query, context = {}) {
  const faultCase = buildWindOpsCase(query, context)
  const safety = buildWindOpsSafetyGate(query, faultCase)
  const memoryRouter = buildWindOpsMemoryRouter(faultCase, query, context)
  const modelRoute = routeWindOpsModel(query, faultCase)
  const ambiguityGate = buildAmbiguityEntropyGate(faultCase, { query, context })
  const wiki = ambiguityGate.shouldClarify
    ? emptyWikiResult('AEG 检索前澄清门控')
    : (context.wiki || getWiki()).lookup(faultCase, { query })
  const inspection = context.inspection ? analyzeInspection(context.inspection) : null
  const requiredToolList = buildRequiredToolList({
    query,
    caseInfo: faultCase,
    safetyGate: safety,
    ambiguityGate,
    llmWiki: { hit: wiki.hit, citations: wiki.citations },
  })
  const plan = buildWindOpsPlanner(faultCase, query, context, {
    citations: wiki.citations,
    partsAndPoints: wiki.partsAndPoints,
    inspection,
    ambiguityGate,
    requiredToolList,
  })
  const ambiguityLine = ambiguityGate.shouldClarify
    ? `AEG：故障码=${ambiguityGate.code}；H=${ambiguityGate.entropy}；决策=先澄清机型/厂家/风场；问题=${ambiguityGate.question}`
    : `AEG：${ambiguityGate.reason}；H=${ambiguityGate.entropy}；决策=可进入检索`
  const citationLine = ambiguityGate.shouldClarify
    ? 'AEG 已在检索前拦截，待补充机型/厂家/风场后再查证据'
    : wiki.citations?.length
    ? wiki.citations.map(c => `${c.tier}「${c.snippet}」(${c.applicability || c.updatedAt || c.source})`).join('；')
    : '暂无命中，转专家规则兜底：只给排查路径与证据缺口'
  const partsLine = wiki.partsAndPoints?.parts?.length
    ? wiki.partsAndPoints.parts.map(p => p.name).join('、')
    : '无图谱备件命中'
  return [
    'WindOps 七层架构上下文：',
    `- 结构化 Case：风机=${faultCase.turbineId}；风场=${faultCase.windFarmName || faultCase.windFarmId}；系统=${faultCase.system}；部件=${faultCase.component}；故障码=${faultCase.faultCode}；时间窗=${faultCase.timeWindow}；缺失=${faultCase.missing.length ? faultCase.missing.join('、') : '无明显缺口'}；置信度=${faultCase.confidence}。`,
    `- Memory Router：作业阶段=${memoryRouter.workPhaseLabel}；路由键=${memoryRouter.routerKey}；优先保留=${memoryRouter.tokenBudgetPolicy.keep.join('、')}；可裁剪=${memoryRouter.tokenBudgetPolicy.trim.join('、')}。`,
    `- 模型路由：${modelRoute.label} → ${modelRoute.model}（${modelRoute.reason}）。`,
    `- ${ambiguityLine}。`,
    `- LLM Wiki（${wiki.hit} 命中）证据：${citationLine}。`,
    `- 图谱备件/BOM 建议：${partsLine}。`,
    `- Planner：${plan.steps.map(step => `${step.title}[${step.status}]`).join(' -> ')}。`,
    `- Required Tool List：${requiredToolList.requiredTools.length ? requiredToolList.requiredTools.map(item => `${item.id}(${(item.tools || []).join('/') || 'clarify'})`).join('；') : '无额外必需工具'}。`,
    `- Safety Gate：${safety.decision}；校验项=${safety.requiredChecks.join('；')}。`,
    '- 证据分级：厂家手册/故障码表 > 场站SOP > 专家规则 > 已关闭历史工单 > 未验证经验。',
    '- 反馈闭环：工单关闭后沉淀根因、措施、备件、复发率和专家复核；临时限电/临时旁路/短期天气影响设置 TTL。',
  ].join('\n')
}

function emptyWikiResult(reason) {
  return {
    hit: 'blocked',
    level: 'blocked',
    cached: false,
    recall: { bm25: [], vector: [], graph: [] },
    evidence: [],
    citations: [],
    partsAndPoints: { parts: [], measures: [], points: [] },
    reason,
  }
}
