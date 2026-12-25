import { normalizeReplayCode, normalizeReplayName, scopeValue, SCOPE_FIELDS } from './agentic-rl-environment.mjs'

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a nonempty string`)
  return value.trim()
}

function parseTime(value, label) {
  const text = requiredString(value, label)
  const time = Date.parse(text)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(text) || !Number.isFinite(time)) {
    throw new Error(`${label} must use ISO 8601 with a timezone`)
  }
  return time
}

function parseScope(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return Object.fromEntries(Object.entries(value).map(([field, raw]) => {
    if (!SCOPE_FIELDS.includes(field)) throw new Error(`${label} has unsupported field ${field}`)
    const normalized = scopeValue(requiredString(raw, `${label}.${field}`))
    if (!normalized) throw new Error(`${label}.${field} must be known or omitted`)
    return [field, normalized]
  }))
}

function parseArchiveRow(row) {
  const id = requiredString(row?.caseId, 'caseId')
  requiredString(row.workOrderRef, 'workOrderRef')
  const code = normalizeReplayCode(requiredString(row.code, 'code'))
  const opened = parseTime(row.openedAt, 'openedAt')
  const resolved = parseTime(row.resolvedAt, 'resolvedAt')
  if (opened >= resolved) throw new Error('resolvedAt must follow openedAt')

  const name = normalizeReplayName(requiredString(row.diagnosis?.name, 'diagnosis.name'))
  const scope = parseScope(row.diagnosis.scope, 'diagnosis.scope')
  if (!name || !scope.brand || !(scope.model || scope.site)) {
    throw new Error('diagnosis must include a fault name, brand and model or site')
  }
  const initialScope = parseScope(row.initialScope ?? {}, 'initialScope')
  if (row.clarifications !== undefined && !Array.isArray(row.clarifications)) {
    throw new Error('clarifications must be an array')
  }
  const clarifications = {}
  for (const reply of row.clarifications ?? []) {
    const field = requiredString(reply?.field, 'clarification.field')
    const observed = parseTime(reply.observedAt, 'clarification.observedAt')
    if (observed < opened || observed >= resolved) throw new Error('clarification must be recorded before resolution')
    if (Object.hasOwn(clarifications, field)) throw new Error(`duplicate clarification for ${field}`)
    Object.assign(clarifications, parseScope({ [field]: reply.value }, 'clarification'))
  }
  let alarmSnapshot = null
  if (row.alarmSnapshot != null) {
    const snapshot = row.alarmSnapshot
    requiredString(snapshot.sourceRef, 'alarmSnapshot.sourceRef')
    const observed = parseTime(snapshot.observedAt, 'alarmSnapshot.observedAt')
    const available = parseTime(snapshot.availableAt, 'alarmSnapshot.availableAt')
    if (observed > available || available > opened) {
      throw new Error('alarm snapshot must have been available by case opening')
    }
    alarmSnapshot = { scope: parseScope(snapshot.scope, 'alarmSnapshot.scope') }
  }
  return {
    id,
    openedAt: opened,
    target: { code, name, ...scope },
    recorded: { initialScope, clarifications, alarmSnapshot },
  }
}

export function readArchiveEpisodes(text, dataset, { openedAfter } = {}) {
  const episodes = []
  const seen = new Set()
  const cutoff = openedAfter === undefined ? -Infinity : parseTime(openedAfter, 'archive cutoff')
  const excluded = { beforeCutoff: 0, unsupportedCode: 0, outsidePolicyHoldout: 0 }
  const testCodes = new Set(dataset.splits.test.map(episode => episode.target.code))
  let rows = 0
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    try {
      const episode = parseArchiveRow(JSON.parse(line))
      if (seen.has(episode.id)) throw new Error('caseId is duplicated')
      seen.add(episode.id)
      rows++
      if (episode.openedAt < cutoff) {
        excluded.beforeCutoff++
      } else if ((dataset.index.lookup(episode.target.code)?.meaningCount ?? 0) <= 1 || !dataset.catalog.has(episode.target.code)) {
        excluded.unsupportedCode++
      } else if (!testCodes.has(episode.target.code)) {
        excluded.outsidePolicyHoldout++
      } else {
        episodes.push(episode)
      }
    } catch (error) {
      throw new Error(`Archive line ${index + 1}: ${error.message}`)
    }
  }
  return { episodes, rows, excluded }
}
