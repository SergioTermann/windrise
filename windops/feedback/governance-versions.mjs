// ⑦ 反馈层 · 样本/Reward 治理版本绑定
// 每条训练样本必须能回放到当时的门禁、Reward、Prompt、工具 schema 和知识库版本。

import { WINDOPS_TOOL_SCHEMA_VERSION } from '../tools/executor.mjs'
import { WINDOPS_REWRITE_VERSION } from '../data/query-rewrite-audit.mjs'
import { WINDOPS_REQUIRED_TOOL_LIST_VERSION } from '../core/required-tool-list.mjs'
import { WINDOPS_REDACTION_VERSION } from './redaction.mjs'

export const WINDOPS_REWARD_VERSION = 'windops-reward-v2-required-tools'
export const WINDOPS_RUBRIC_VERSION = 'windops-rubric-v1-grounding-safety-tools'
export const WINDOPS_PENALTY_VERSION = 'windops-penalty-stack-v1'
export const WINDOPS_PROMPT_VERSION = 'windops-support-answer-prompt-v1'
export const WINDOPS_KNOWLEDGE_VERSION = 'windops-llmwiki-seed-v1'

export function buildWindOpsVersionBinding(overrides = {}) {
  return {
    rewardVersion: WINDOPS_REWARD_VERSION,
    rubricVersion: WINDOPS_RUBRIC_VERSION,
    penaltyVersion: WINDOPS_PENALTY_VERSION,
    toolSchemaVersion: WINDOPS_TOOL_SCHEMA_VERSION,
    promptVersion: WINDOPS_PROMPT_VERSION,
    knowledgeVersion: WINDOPS_KNOWLEDGE_VERSION,
    queryRewriteVersion: WINDOPS_REWRITE_VERSION,
    requiredToolListVersion: WINDOPS_REQUIRED_TOOL_LIST_VERSION,
    redactionVersion: WINDOPS_REDACTION_VERSION,
    ...overrides,
  }
}
