import { list, object, safeId, safeModel, str } from './types.ts'
import type { Activity } from './activity.ts'
import type { ProcessResult } from './local.ts'

// A cache read or a reasoning token can already be included in another field.
// Keep provider counters separate from the one total used for comparisons.
export type Usage = {
  source: 'provider' | 'session'
  total?: number
  input?: number
  output?: number
  read?: number
  write?: number
  reasoning?: number
  usd?: number
  model?: string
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
    if (total && total >= Math.max(input ?? 0, output ?? 0, read ?? 0, write ?? 0, reasoning ?? 0))
      values.total = total
    if (Object.keys(values).length > 1) return values
  } catch {
    // Invalid or partial telemetry cannot break delivery of the result.
  }
}

export const dispatchTitle = (id: string) => 'Governor • ' + id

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
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(attempt) || !workspace || end < start)
    return
  const rows = list(object(raw).sessions)
    .map(object)
    .filter((r) => {
      if (r.hostId !== 'local' || r.workspaceId !== workspace || r.agent !== agent) return false
      const title = str(r.title)
      return (
        title === dispatchTitle(attempt) ||
        (title.startsWith(dispatchTitle(attempt)) &&
          /\s/.test(title.charAt(dispatchTitle(attempt).length)))
      )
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

// Orca's session history is a separate, read-only view. Deduplicate by host
// identity before projecting public fields. Never expose titles or session ids
// in the panel, keep a copy, or attribute the whole view to Governor.
export function workspaceView(
  raw: unknown,
  workspace: string,
  rows: Activity[],
  start: number,
  now = Date.now()
) {
  const seen = new Set<string>()
  const sessions: {
    agent: string
    at: number
    tokens: number | null
    running: boolean
    messages: number | null
    governor: boolean
  }[] = []
  const attempts = new Set(rows.filter((r) => r.stage === 'execute').map((r) => r.agent + '|' + r.id))
  for (const item of list(object(raw).sessions).slice(0, 200)) {
    const row = object(item)
    const agent = str(row.agent, 128),
      id = str(row.sessionId, 512)
    const at = row.updatedAt
    if (
      !workspace ||
      row.hostId !== 'local' ||
      row.workspaceId !== workspace ||
      !id ||
      !safeId(agent) ||
      typeof at !== 'number' ||
      !Number.isSafeInteger(at) ||
      at < start ||
      at > now + 5000
    )
      continue
    const key = agent + '|' + id
    if (seen.has(key)) continue
    seen.add(key)
    const marker = str(row.title).match(/^Governor • ([0-9a-f-]{36})(?:\s|$)/i)
    sessions.push({
      agent,
      at,
      tokens: tokens(row.totalTokens) || null,
      running: row.running === true,
      messages: tokens(row.messageCount) ?? null,
      governor: !!marker && attempts.has(agent + '|' + marker[1])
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
  return {
    sessions,
    providers,
    truncated: object(raw).truncated === true,
    known: known.length,
    tokens: known.length ? known.reduce((n, r) => n + r.tokens!, 0) : null
  }
}
