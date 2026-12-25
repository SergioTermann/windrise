import { createHash } from 'node:crypto'
import { buildWindOpsSystemInstruction } from '../business/system-instruction.mjs'
import { redactWindOpsPayload } from '../feedback/redaction.mjs'
import { exportWindOpsTrainingSamples } from '../feedback/training-exporter.mjs'

export function buildTrainingCandidate({ query, answer, architecture, history = [], toolObservations = [] }) {
  if (!query?.trim() || !answer?.trim() || !architecture?.trace) return null
  const executedTools = toolObservations.filter(observation =>
    observation?.toolCallId && observation.toolName &&
    observation.outcome === 'executed' && observation.executed === true && !observation.degraded)
  const sample = exportWindOpsTrainingSamples({ query, answer, architecture, toolObservations: executedTools })
  const evidence = (architecture.llm_wiki?.citations || []).map(citation => ({
    id: citation.id,
    source: citation.source,
    model: citation.model,
    faultCode: citation.faultCode,
    applicability: citation.applicability,
    scopeMatched: citation.scopeMatched,
    snippet: citation.snippet,
  }))
  const context = [buildWindOpsSystemInstruction()]
  if (evidence.length) context.push(`本轮检索证据（按适用范围核对）：\n${JSON.stringify(evidence)}`)
  const observations = executedTools.map(observation => ({
    tool: observation.toolName,
    outcome: observation.outcome,
    evidence: typeof observation.evidence === 'string' ? observation.evidence.trim() : '',
  }))
  if (observations.length) context.push(`本轮工具观测：\n${JSON.stringify(observations)}`)
  const messages = [
    { role: 'system', content: context.join('\n\n') },
    ...history,
    { role: 'user', content: query.trim() },
  ]
  const { value: candidate } = redactWindOpsPayload({
    caseId: sample.caseId,
    sampleId: sample.sampleId,
    prompt: messages,
    answer: answer.trim(),
    eligibleForSft: Boolean(sample.sftMessages),
    qualityGate: sample.rlTrajectory.qualityGate,
    reward: sample.rlTrajectory.reward,
    versionBinding: { ...sample.metadata.versionBinding, trainingPromptVersion: 'windops-training-prompt-v1' },
  })
  candidate.reviewId = createHash('sha256').update(JSON.stringify([
    candidate.caseId, candidate.prompt, candidate.answer, candidate.qualityGate, candidate.versionBinding,
  ])).digest('hex')
  return candidate
}
