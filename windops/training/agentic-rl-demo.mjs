import { ASK_BUDGETS, aegPolicy, learnedPolicy, loadPolicyArtifact } from './agentic-rl-policy.mjs'
import { createReplayEnvironment, MAX_STEPS } from './agentic-rl-environment.mjs'

const profileLabels = {
  model: '现场可确认机型',
  'brand-site': '现场可确认厂家或风场',
  site: '现场可确认风场',
  all: '初始已有厂家',
  'alarm-only': '告警快照可能提供线索',
  unavailable: '现场和告警资料缺失',
}
const policyFile = new URL('../../generated-knowledge/windops-training/agentic-rl-v2/policy.json', import.meta.url)

async function loadLearnedPolicy() {
  try {
    return learnedPolicy((await loadPolicyArtifact(policyFile)).weights)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function createAgenticReplayDemo(dataset) {
  const episodes = []
  for (const [profileId, label] of Object.entries(profileLabels)) {
    const episode = dataset.splits.test.find(({ target, profile }) =>
      profile.id === profileId && target.model && target.site && dataset.catalog.get(target.code).length >= 3)
    if (episode) episodes.push({ id: profileId, label, episode, code: episode.target.code })
  }
  const cases = episodes.map(({ id, label, code }) => ({ id, label, code }))

  async function options() {
    return { cases, budgets: ASK_BUDGETS, learnedAvailable: Boolean(await loadLearnedPolicy()) }
  }

  async function replay(input) {
    const { caseId, budget, mode, replies } = input ?? {}
    const scenario = episodes.find(item => item.id === caseId)
    if (!scenario || !ASK_BUDGETS.includes(budget) || !['learned', 'aeg'].includes(mode)
      || !Array.isArray(replies) || replies.length > budget) return { error: '场景、策略或追问预算无效。' }
    const choose = mode === 'learned' ? await loadLearnedPolicy() : aegPolicy(dataset.index)
    if (!choose) return { error: '缺少学习策略权重，请运行 npm run training:agentic-rl。' }

    const environment = createReplayEnvironment(dataset, scenario.episode, budget, { interactive: true })
    const initial = environment.observe()
    let pending = null
    let consumed = 0
    while (!environment.result) {
      const action = choose(environment.observe())
      if (action.startsWith('ask_')) {
        const choices = environment.replyOptions(action)
        if (consumed === replies.length) {
          pending = { action, choices, step: environment.trace.length + 1 }
          break
        }
        const reply = replies[consumed++]
        if (reply !== 'unknown' && !choices.some(choice => choice.field === reply)) {
          return { error: '该答复与当前追问不匹配。' }
        }
        await environment.step(action, reply)
      } else {
        await environment.step(action)
      }
    }
    if (consumed !== replies.length) return { error: '该轮尚无相应的追问。' }
    return {
      initial: { code: initial.code, scope: initial.scope, safetyDecision: initial.safetyDecision },
      trace: environment.trace.map(({ action, observation, reward }) => ({
        action,
        reward,
        observation: action === 'lookup_manual'
          ? { tool: observation.tool.toolName, rows: observation.value.length }
          : action === 'lookup_alarm'
            ? { tool: observation.tool.toolName, scope: observation.value }
            : observation,
      })),
      pending,
      result: environment.result,
      remaining: MAX_STEPS - environment.trace.length,
    }
  }

  return { options, replay }
}
