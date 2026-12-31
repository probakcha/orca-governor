import { knownEffort, list, object, safeId, safeModel, str } from './types.ts'
import { localKey } from './session-files.ts'
import type { LocalDetail, SessionDetails } from './session-files.ts'
import { validSessionId } from './session-metadata.ts'
import type { ModelSlice } from './session-metadata.ts'
import type { RecordValue } from './types.ts'
import type { Activity } from './activity.ts'
import type { ProcessResult } from './local.ts'

// A cache read or a reasoning token can already be included in another field.
// Keep provider counters separate from the one total used for comparisons.
export type Usage = {
  source: 'provider' | 'session' | 'local'
  total?: number
  input?: number
  output?: number
  read?: number
  write?: number
  reasoning?: number
  usd?: number
  model?: string
  effort?: string
  mixed?: boolean
}

function tokens(x: unknown) {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 1e12 ? x : undefined
}
function plus(...parts: (number | undefined)[]) {
  return parts.some((v) => v === undefined)
    ? undefined
    : tokens(parts.reduce<number>((a, b) => a + (b || 0), 0))
}
function price(x: unknown) {
  return typeof x === 'number' && Number.isFinite(x) && x > 0 && x < 1e6 ? x : undefined
}

// No user text, provider errors, session ids, raw response or account details
// may flow through this adapter. A missing counter never becomes a free call.
export function providerUsage(agent: string, reply: ProcessResult): Usage | undefined {
  if (reply.cut || !reply.stdout.trim()) return
  try {
    const rows =
      agent === 'claude'
        ? [object(JSON.parse(reply.stdout))]
        : reply.stdout
            .trim()
            .split(/\r?\n/)
            .filter((x) => x.trim())
            .map((x) => object(JSON.parse(x)))
    const finals = rows.filter((row) =>
      agent === 'codex'
        ? row.type === 'turn.completed'
        : agent === 'claude'
          ? row.type === 'result'
          : agent === 'antigravity' && row.event === 'result'
    )
    if (finals.length !== 1) return
    const result = agent === 'antigravity' ? object(finals[0].result) : finals[0]
    const usage = object(result.usage)
    const values: Usage = { source: 'provider' }
    const reported = str(result.model, 190)
    if (safeModel(reported)) values.model = reported
    const effort = str(
      result.reasoning_effort ?? result.effort ?? object(result.reasoning).effort,
      24
    ).toLowerCase()
    if (knownEffort(effort)) values.effort = effort
    const input = tokens(usage.input_tokens),
      output = tokens(usage.output_tokens)
    if (input !== undefined) values.input = input
    if (output !== undefined) values.output = output
    let read: number | undefined, write: number | undefined, reasoning: number | undefined
    let total = tokens(usage.total_tokens)
    if (agent === 'codex') {
      read = tokens(usage.cached_input_tokens)
      reasoning = tokens(usage.reasoning_output_tokens)
      total ??= plus(input, output)
    } else if (agent === 'claude') {
      read = tokens(usage.cache_read_input_tokens)
      write = tokens(usage.cache_creation_input_tokens)
      // Anthropic reports uncached input separately from both cache buckets.
      total ??= plus(
        input,
        output,
        usage.cache_read_input_tokens == null ? 0 : read,
        usage.cache_creation_input_tokens == null ? 0 : write
      )
      const usd = price(result.total_cost_usd)
      if (usd !== undefined) values.usd = usd
      const names = Object.keys(object(result.modelUsage ?? result.model_usage))
      if (names.length > 1) values.mixed = true
      else if (names.length === 1 && safeModel(names[0])) values.model = names[0]
    } else {
      read = tokens(usage.cache_read_tokens)
      write = tokens(usage.cache_write_tokens)
      reasoning = tokens(usage.thinking_tokens)
      // agy supplies total_tokens. Do not infer whether thoughts are additive.
    }
    if (read !== undefined) values.read = read
    if (write !== undefined) values.write = write
    if (reasoning !== undefined) values.reasoning = reasoning
    // Antigravity can report uncached input + output as its total, even
    // when more tokens were read from cache. Keep those counters separate.
    const separateCache = agent === 'antigravity' && total === plus(input, output)
    if (
      total &&
      total >=
        Math.max(
          input ?? 0,
          output ?? 0,
          separateCache ? 0 : (read ?? 0),
          separateCache ? 0 : (write ?? 0),
          reasoning ?? 0
        )
    )
      values.total = total
    if (Object.keys(values).length > 1) return values
  } catch {
    // Invalid or partial telemetry cannot break delivery of the result.
  }
}

export const dispatchTitle = (id: string) => 'Governor • ' + id
function titleMatches(title: string, attempt: string) {
  const tag = dispatchTitle(attempt)
  return title === tag || (title.startsWith(tag) && /\s/.test(title.charAt(tag.length)))
}

// Only accept an unambiguous, local, workspace-scoped match for this attempt.
// The Orca chat id and the provider session id are not interchangeable.
export function sessionUsage(
  raw: unknown,
  workspace: string,
  agent: string,
  attempt: string,
  start: number,
  end: number
): Usage | undefined {
  if (!validSessionId(attempt) || !workspace || end < start) return
  const rows = list(object(raw).sessions)
    .map(object)
    .filter((r) => {
      if (r.hostId !== 'local' || r.workspaceId !== workspace || r.agent !== agent) return false
      return titleMatches(str(r.title), attempt)
    })
  if (rows.length !== 1) return
  const row = rows[0],
    total = tokens(row.totalTokens)
  if (
    !total ||
    row.running === true ||
    typeof row.updatedAt !== 'number' ||
    !Number.isFinite(row.updatedAt) ||
    row.updatedAt < start - 5000 ||
    row.updatedAt > end + 5000 ||
    (typeof row.createdAt === 'number' && (row.createdAt < start - 5000 || row.createdAt > end + 5000))
  )
    return
  return { source: 'session', total }
}

const pending = (a: Activity) =>
  a.stage === 'execute' && !a.usage?.total && a.outcome !== 'unconfirmed' && a.outcome !== 'cancelled'

function withinAttempt(a: Activity, first: unknown, last: unknown) {
  return (
    typeof first === 'number' &&
    Number.isSafeInteger(first) &&
    first > 0 &&
    typeof last === 'number' &&
    Number.isSafeInteger(last) &&
    first <= last &&
    first >= a.at - 5000 &&
    last <= a.at + a.ms + 5000
  )
}

// Narrow the input *before* file discovery. Timestamps can rule a session
// out, but can never prove that it belongs to a particular Governor run.
export function missingSessions(raw: unknown, workspace: string, rows: Activity[]) {
  const missing = rows.filter(
    (a) =>
      pending(a) && a.run && a.step && !sessionUsage(raw, workspace, a.agent, a.id, a.at, a.at + a.ms)
  )
  const sessions = list(object(raw).sessions)
    .slice(0, 200)
    .map(object)
    .filter(
      (r) =>
        r.hostId === 'local' &&
        r.workspaceId === workspace &&
        validSessionId(str(r.sessionId)) &&
        missing.some((a) => a.agent === r.agent && withinAttempt(a, r.createdAt, r.updatedAt))
    )
  return { sessions }
}

function proven(a: Activity, r: RecordValue, detail?: LocalDetail) {
  const d = detail?.dispatch
  if (
    !d ||
    detail.partial ||
    !tokens(detail.tokens) ||
    !detail.parts.length ||
    a.stage !== 'execute' ||
    a.agent !== r.agent ||
    d.attempt !== a.id ||
    d.run !== a.run ||
    d.part !== a.step ||
    !withinAttempt(a, d.first, d.last) ||
    !withinAttempt(a, r.createdAt, r.updatedAt)
  )
    return false
  if (d.status === 'done')
    return ['verified', 'reported', 'check_failed', 'environment'].includes(a.outcome)
  return d.status === a.outcome || (d.status === 'failed' && a.outcome === 'check_failed')
}

// A provider may finish before the host updates its running flag or title.
// Never merge by session name, timestamp or a guessed chat id alone.
export function localUsage(
  raw: unknown,
  workspace: string,
  a: Activity,
  local?: SessionDetails
): Usage | undefined {
  if (!local || local.limited || !workspace || !pending(a)) return
  const sessions = list(object(raw).sessions)
    .slice(0, 200)
    .map(object)
    .filter((r) => r.hostId === 'local' && r.workspaceId === workspace && r.agent === a.agent)
  const matches = sessions.filter(
    (r) =>
      local.entries.get(localKey(a.agent, str(r.sessionId)))?.dispatch?.attempt === a.id ||
      titleMatches(str(r.title), a.id)
  )
  if (matches.length !== 1) return
  const row = matches[0],
    id = str(row.sessionId)
  if (
    !validSessionId(id) ||
    (str(row.title).startsWith('Governor • ') && !titleMatches(str(row.title), a.id))
  )
    return
  const detail = local.entries.get(localKey(a.agent, id))
  if (
    !detail ||
    !proven(a, row, detail) ||
    !detail.tokens ||
    (row.totalTokens != null && row.totalTokens !== 0 && row.totalTokens !== detail.tokens)
  )
    return
  const part = detail.parts[0]
  return {
    source: 'local',
    total: detail.tokens,
    ...(detail.dispatch?.io || {}),
    ...(detail.parts.length > 1
      ? { mixed: true }
      : {
          ...(part.model ? { model: part.model } : {}),
          ...(part.effort ? { effort: part.effort } : {})
        })
  }
}

// Orca's session history is a separate, read-only view. Deduplicate by host
// identity before projecting public fields. Never expose titles or session ids
// in the panel, keep a copy, or attribute the whole view to Governor.
export function workspaceView(
  raw: unknown,
  workspace: string,
  rows: Activity[],
  start: number,
  now = Date.now(),
  local?: SessionDetails
) {
  const sessions: {
    agent: string
    at: number
    tokens: number | null
    running: boolean
    messages: number | null
    governor: boolean
    model: string
    effort: string
    parts: ModelSlice[]
    changes: number
    source: 'provider' | 'assigned' | 'unknown'
    rawTokens: number | null
    assigned?: { model: string; effort: string }
    partial?: boolean
  }[] = []
  const attempts = new Map(
    rows.filter((r) => r.stage === 'execute').map((r) => [localKey(r.agent, r.id), r])
  )
  const markers = new Map<string, Set<string>>()
  const records = new Map<
    string,
    {
      agent: string
      at: number
      running: boolean
      messages: number | null
      tokens: number | null
      labels: Set<string>
    }
  >()
  for (const item of list(object(raw).sessions).slice(0, 200)) {
    const r = object(item),
      agent = str(r.agent, 128),
      id = str(r.sessionId, 512),
      at = r.updatedAt
    if (
      !workspace ||
      r.hostId !== 'local' ||
      r.workspaceId !== workspace ||
      !id ||
      !safeId(agent) ||
      typeof at !== 'number' ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > now + 5000
    )
      continue
    const key = localKey(agent, id)
    const current = records.get(key) || {
      agent,
      at,
      running: false,
      messages: null,
      tokens: null,
      labels: new Set<string>()
    }
    current.at = Math.max(current.at, at)
    current.running ||= r.running === true
    current.tokens = Math.max(current.tokens || 0, tokens(r.totalTokens) || 0) || null
    const messages = tokens(r.messageCount)
    if (messages != null) current.messages = Math.max(current.messages || 0, messages)
    const marker = str(r.title).match(/^Governor • ([0-9a-f-]{36})(?:\s|$)/i)
    const detail = local?.entries.get(key)
    const attempt = detail?.dispatch?.attempt
    const found = attempt ? attempts.get(localKey(agent, attempt)) : undefined
    const label = marker?.[1] || (found && proven(found, r, detail) ? attempt : undefined)
    if (label) {
      const k = localKey(agent, label),
        job = attempts.get(k)
      const set = markers.get(k) || new Set<string>()
      set.add(key)
      markers.set(k, set)
      if (
        job &&
        (typeof r.createdAt === 'number'
          ? r.createdAt >= job.at - 5000 && r.createdAt <= job.at + job.ms + 5000
          : at >= job.at - 5000 && at <= job.at + job.ms + 5000)
      )
        current.labels.add(k)
    }
    records.set(key, current)
  }
  for (const [key, row] of records) {
    const { agent, at } = row
    if (at < start) continue
    const lookup = row.labels.size === 1 ? [...row.labels][0] : ''
    const match = markers.get(lookup)?.size === 1 ? attempts.get(lookup) : undefined
    const assigned = match ? { model: match.model, effort: match.effort } : undefined
    const detail = local?.entries.get(key)
    const parts = detail?.parts || []
    const last = parts.find((p) => p.model + '|' + p.effort === detail?.lastRoute)
    const model = detail ? last?.model || '' : assigned?.model || ''
    const effort = detail ? last?.effort || '' : assigned?.effort || ''
    const rawTokens = row.tokens
    sessions.push({
      agent,
      at,
      model,
      effort,
      parts,
      changes: detail?.changes || 0,
      source: detail?.source || (assigned ? 'assigned' : 'unknown'),
      rawTokens,
      ...(assigned ? { assigned } : {}),
      ...(detail?.partial ? { partial: true } : {}),
      tokens: detail?.tokens ?? rawTokens,
      running: row.running,
      messages: row.messages,
      governor: !!match
    })
  }
  sessions.sort((a, b) => b.at - a.at)
  const providers = [...new Set(sessions.map((r) => r.agent))]
    .map((agent) => {
      const items = sessions.filter((r) => r.agent === agent)
      const known = items.filter((r) => r.tokens != null)
      return {
        agent,
        sessions: items.length,
        known: known.length,
        tokens: known.length ? known.reduce((n, r) => n + r.tokens!, 0) : null
      }
    })
    .sort((a, b) => b.sessions - a.sessions)
  const known = sessions.filter((r) => r.tokens != null)
  const totals = new Map<string, { agent: string; model: string; effort: string; tokens: number }>()
  for (const row of sessions)
    for (const part of row.parts) {
      if (!part.tokens || !part.model || row.partial) continue
      const { agent } = row,
        { model, effort } = part
      const key = JSON.stringify([agent, model, effort])
      const entry = totals.get(key) || { agent, model, effort, tokens: 0 }
      entry.tokens += part.tokens
      totals.set(key, entry)
    }
  const models = [...totals.values()].sort((a, b) => b.tokens - a.tokens)
  return {
    models: models.slice(0, 40),
    modelsTrimmed: models.length > 40,
    sessions,
    providers,
    enabled: !!local,
    limited: !!local?.limited,
    identified: sessions.filter((r) => r.model || r.parts.some((p) => p.model)).length,
    truncated: object(raw).truncated === true,
    known: known.length,
    tokens: known.length ? known.reduce((n, r) => n + r.tokens!, 0) : null
  }
}
