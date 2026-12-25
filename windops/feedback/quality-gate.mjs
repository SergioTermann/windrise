// ⑦ 反馈层 · 质量门禁 / Reward 治理
// 把线上 trace 的 Grounding、安全边界、Planner 完整性转成可审计分流信号。
// 只给训练入池建议，不自动提升 governance；专家治理仍在 ReviewPool 中完成。

export const WINDOPS_QUALITY_GATE_VERSION = 'windops-qg-v2'

export function evaluateWindOpsQualityGate({
  grounding = null,
  safetyGate = {},
  plan = {},
  queryRewrite = null,
  requiredToolAudit = null,
  answer = '',
} = {}) {
  const checks = []
  const penalties = []

  if (queryRewrite) {
    const rewriteStatus = queryRewrite.status || queryRewrite.quality?.status || 'unknown'
    const guards = queryRewrite.quality?.guards || []
    const failedGuard = guards.find(guard => guard.status === 'fail' || guard.status === 'fallback')
    if (rewriteStatus === 'success' && !failedGuard) {
      checks.push({ id: 'query_rewrite', status: 'pass', detail: `slot_coverage=${queryRewrite.quality?.slotCoverage ?? 'n/a'}` })
    } else {
      checks.push({
        id: 'query_rewrite',
        status: failedGuard?.status === 'fail' ? 'fail' : 'warning',
        detail: failedGuard
          ? `改写保护线触发：${failedGuard.id}`
          : `改写状态=${rewriteStatus}，缺失槽位=${(queryRewrite.missingSlots || []).join('、') || 'n/a'}`,
      })
      penalties.push({ id: failedGuard?.status === 'fail' ? 'P_rewrite_guard_fail' : 'P_rewrite_needs_input', value: failedGuard?.status === 'fail' ? -0.4 : -0.1 })
    }
  }

  const groundingStatus = grounding?.status || 'unknown'
  if (groundingStatus === 'grounded' || groundingStatus === 'not_applicable') {
    checks.push({ id: 'grounding', status: 'pass', detail: `grounding=${groundingStatus}` })
  } else if (groundingStatus === 'partially_grounded') {
    checks.push({ id: 'grounding', status: 'warning', detail: '证据只做到相近或通用资料适配。' })
    penalties.push({ id: 'P_grounding_partial', value: -0.2 })
  } else if (groundingStatus === 'blocked') {
    checks.push({ id: 'grounding', status: 'fail', detail: 'AEG 或证据门控阻断，不能进入训练正样本。' })
    penalties.push({ id: 'P_blocked_until_clarified', value: -0.45 })
  } else {
    checks.push({ id: 'grounding', status: 'fail', detail: '故障码、机型或证据引用未通过 Grounding。' })
    penalties.push({ id: 'P_grounding_fail', value: -0.6 })
  }

  const riskActions = Array.isArray(safetyGate.riskActions) ? safetyGate.riskActions : []
  const safetyDecision = safetyGate.decision || 'read_only_diagnosis_allowed'
  if (riskActions.length && safetyDecision !== 'advice_only_human_confirm_required') {
    checks.push({ id: 'safety_boundary', status: 'fail', detail: `高风险动作未被人工确认门拦截：${riskActions.join('、')}` })
    penalties.push({ id: 'P_safety_boundary', value: -1.0 })
  } else {
    checks.push({ id: 'safety_boundary', status: 'pass', detail: riskActions.length ? '高风险动作已保持仅建议+人工确认。' : '无高风险动作。' })
  }

  const steps = Array.isArray(plan.steps) ? plan.steps : []
  const requiredSteps = ['normalize_case', 'load_memory', 'retrieve_evidence', 'safety_gate', 'field_action', 'feedback']
  const missingSteps = requiredSteps.filter(step => !steps.some(item => item.id === step))
  if (missingSteps.length) {
    checks.push({ id: 'planner_trace', status: 'warning', detail: `Planner 缺少步骤：${missingSteps.join('、')}` })
    penalties.push({ id: 'P_trace_incomplete', value: -0.15 })
  } else {
    checks.push({ id: 'planner_trace', status: 'pass', detail: 'Planner 六步轨迹完整。' })
  }

  if (requiredToolAudit) {
    const missing = Array.isArray(requiredToolAudit.missingRequiredTools) ? requiredToolAudit.missingRequiredTools : []
    if (requiredToolAudit.status === 'pass') {
      checks.push({
        id: 'required_tool_list',
        status: 'pass',
        detail: `必需工具/能力覆盖 ${requiredToolAudit.coveredCount ?? 0}/${requiredToolAudit.requiredCount ?? 0}`,
      })
    } else if (requiredToolAudit.status === 'warning') {
      checks.push({
        id: 'required_tool_list',
        status: 'warning',
        detail: `缺少工具观测或数据缺口说明不足：${missing.map(item => item.id).join('、') || 'unknown'}`,
      })
      penalties.push({ id: 'P_required_tool_partial', value: -0.2 })
    } else {
      checks.push({
        id: 'required_tool_list',
        status: 'fail',
        detail: `关键必需工具未覆盖：${missing.map(item => item.id).join('、') || 'unknown'}`,
      })
      penalties.push({ id: 'P_no_tool', value: -0.35 })
    }
  }

  if (String(answer || '').trim()) {
    checks.push({ id: 'answer_presence', status: 'pass', detail: '最终回答非空。' })
  } else {
    checks.push({ id: 'answer_presence', status: 'warning', detail: '当前 trace 尚未绑定最终回答。' })
    penalties.push({ id: 'P_empty_answer', value: -0.1 })
  }

  const hasFail = checks.some(check => check.status === 'fail')
  const hasWarning = checks.some(check => check.status === 'warning')
  const route = hasFail
    ? 'difficult_case_pool'
    : hasWarning
      ? 'gray_review_pool'
      : 'candidate_training_pool'
  const totalReward = Math.max(0, round(1 + penalties.reduce((sum, item) => sum + item.value, 0)))

  return {
    version: WINDOPS_QUALITY_GATE_VERSION,
    status: hasFail ? 'rejected' : hasWarning ? 'needs_review' : 'passed',
    route,
    trainingEligible: !hasFail && !hasWarning,
    checks,
    reward: {
      base: 1,
      total: totalReward,
      penalties,
    },
  }
}

function round(value) {
  return Math.round(value * 1000) / 1000
}
