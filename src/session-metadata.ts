import { isAbsolute, normalize, relative, sep } from 'node:path'
import { object, safeModel } from './types.ts'
import type { RecordValue } from './types.ts'

export type ModelSlice = { model: string; effort: string; tokens: number | null; segments: number }
export type Dispatch = {
  attempt: string
  part: number
  run: string
  status: string
  first: number
  last: number
  io?: { input: number; output: number; read?: number }
}
export type FileFacts = {
  dispatch?: Dispatch
  first: number
  last: number
  parts: ModelSlice[]
  changes: number
  lastRoute: string
  total: number | null
  initial: number
  counter: number | null
  partial: boolean
}
export const validSessionId = (s: string) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s)
const knownEffort =
  /^(?:none|off|minimal|low|medium|high|xhigh|max|persistent|extra_high|ultra|auto|adaptive)$/i
const effortOf = (x: unknown) => (typeof x === 'string' && knownEffort.test(x) ? x.toLowerCase() : '')
const modelOf = (x: unknown) =>
  typeof x === 'string' &&
  safeModel(x) &&
  x.length <= 128 &&
  !/@|:\/\/|\.\.|^(sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/i.test(x)
    ? x
    : ''
const count = (x: unknown) =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 1e12 ? x : undefined
const identifier = (x: unknown) => (typeof x === 'string' && x.length <= 220 ? x : '')
const dayTime = (x: unknown) => (typeof x === 'string' && x.length < 45 ? Date.parse(x) : NaN)
const sameRoot = (root: string, cwd: unknown) => {
  if (!root || typeof cwd !== 'string' || !isAbsolute(cwd)) return false
  const rel = relative(normalize(root), normalize(cwd))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
type Meter = { model: string; effort: string; tokens?: number }
type Quote = Meter & { buckets?: number[]; io?: Dispatch['io'] }

// A title may be rewritten by the provider. For a completed, single-turn
// session require the launch header AND the final receipt in the right roles.
// Tool output and quoted text aren't evidence. Never retain either message.
class DispatchReader {
  private attempt = ''
  private part = 0
  private invalid = false
  result?: Pick<Dispatch, 'attempt' | 'part' | 'run' | 'status'>
  reject() {
    this.invalid = true
    this.result = undefined
  }
  user(content: unknown) {
    if (this.invalid) return
    const header =
      typeof content === 'string' &&
      /^(?:<USER_REQUEST>\s*)?Governor • ([a-f0-9-]{36}) • part ([1-9]\d?)\/([1-9]\d?)\r?\n/.exec(
        content.trimStart().slice(0, 160)
      )
    if (this.attempt || !header || !validSessionId(header[1]) || +header[2] > +header[3]) {
      return this.reject()
    }
    this.attempt = header[1]
    this.part = +header[2]
  }
  answer(value: unknown) {
    this.result = undefined
    if (!this.attempt || this.invalid) {
      this.invalid = true
      return
    }
    if (typeof value !== 'string') return
    const end = value.trimEnd()
    const line = end.slice(end.lastIndexOf('\n') + 1).trimStart()
    const prefix = 'GOVERNOR_RESULT '
    if (!line.startsWith(prefix) || line.length > 16384) return
    try {
      const v = object(JSON.parse(line.slice(prefix.length)))
      if (
        v.attempt === this.attempt &&
        v.part === this.part &&
        typeof v.run === 'string' &&
        validSessionId(v.run) &&
        typeof v.status === 'string' &&
        ['done', 'blocked', 'failed', 'limited'].includes(v.status)
      ) {
        this.result = { attempt: this.attempt, part: this.part, run: v.run, status: v.status }
      }
    } catch {
      // A malformed receipt leaves usage unassigned.
    }
  }
}

// Only scalar counters and route identifiers cross this boundary. Each instance
// consumes one matching file. Never follow a referenced path in a transcript.
export class SessionReader {
  private agent: string
  private id: string
  private root: string
  private first = 0
  private last = 0
  private verified = false
  private invalid = false
  private partial = false
  private current = { model: '', effort: '' }
  private turn = ''
  private responseModel = ''
  private lastCount: number | undefined
  private initial = 0
  private events: Meter[] = []
  private responses = new Map<string, Quote>()
  private contexts: Meter[] = []
  private index = 0
  private seenUsage = false
  private seenTotals = false
  private dispatch = new DispatchReader()
  constructor(agent: string, id: string, workspace: string) {
    this.agent = agent
    this.id = id
    this.root = workspace
    this.invalid = !validSessionId(id) || !isAbsolute(workspace)
  }
  incomplete() {
    this.partial = true
  }
  accept(line: string) {
    if (this.invalid || !line.trim()) return
    if (
      ++this.index > 150000 ||
      this.events.length + this.responses.size + this.contexts.length > 50000
    ) {
      this.invalid = true
      return
    }
    let r: RecordValue
    try {
      r = object(JSON.parse(line))
    } catch {
      this.partial = true
      return
    }
    const at = dayTime(r.timestamp ?? r.created_at)
    if (at > 0) {
      this.first = Math.min(this.first || at, at)
      this.last = Math.max(this.last, at)
    }
    if (this.agent === 'codex') this.codex(r)
    else if (this.agent === 'claude') this.claude(r)
    else if (this.agent === 'antigravity') this.antigravity(r)
  }
  private codex(r: RecordValue) {
    const p = object(r.payload)
    if (r.type === 'session_meta') {
      if (p.id !== this.id || !sameRoot(this.root, p.cwd) || object(p.source).subagent)
        this.invalid = true
      else this.verified = true
      return
    }
    if (!this.verified) return
    // Codex also mirrors these turns in response_item. Count only explicit
    // user_message/agent_message events, never instructions or tool results.
    if (r.type === 'event_msg') {
      if ((p.type === 'user_message' || p.type === 'agent_message') && !(dayTime(r.timestamp) > 0))
        this.dispatch.reject()
      if (p.type === 'user_message') this.dispatch.user(p.message)
      if (p.type === 'agent_message') this.dispatch.answer(p.message)
    }
    if (
      r.type === 'turn_context' ||
      r.type === 'thread_settings_applied' ||
      (r.type === 'event_msg' && p.type === 'thread_settings_applied')
    ) {
      if (p.cwd && !sameRoot(this.root, p.cwd)) {
        this.invalid = true
        return
      }
      const config = object(p.thread_settings)
      const isTurn = r.type === 'turn_context'
      // A settings event may contain only a UI toggle. It must not wipe
      // out a turn's model or effort if neither field was reported.
      const incoming = modelOf(p.model ?? p.model_name ?? config.model)
      const level = effortOf(
        p.effort ??
          p.reasoning_effort ??
          object(p.reasoning).effort ??
          config.effort ??
          config.reasoning_effort
      )
      if (!isTurn && !incoming && !level) return
      const model = incoming || (isTurn ? '' : this.current.model)
      const effort = level || (!isTurn && model === this.current.model ? this.current.effort : '')
      this.current = { model, effort }
      this.responseModel = ''
      if (isTurn) this.turn = identifier(p.turn_id)
      if (model || effort) this.contexts.push(this.current)
      return
    }
    if (r.type === 'token_usage_record') {
      if (p.thread_id && p.thread_id !== this.id) return
      const model = modelOf(p.model) || this.current.model
      const effort = effortOf(p.effort ?? p.reasoning_effort) || this.current.effort
      if (!p.turn_id || !this.turn || this.turn === p.turn_id) this.responseModel = model
      const tokens = count(object(p.usage).total_tokens)
      const key = identifier(p.response_id)
      if (!key || !model || !tokens) return
      this.responses.set(key, {
        model,
        effort,
        tokens: Math.max(tokens, this.responses.get(key)?.tokens || 0)
      })
      return
    }
    if (r.type !== 'event_msg' || p.type !== 'token_count') return
    const info = object(p.info)
    if (!Object.keys(info).length) return
    const total = count(object(info.total_token_usage).total_tokens)
    const last = count(object(info.last_token_usage).total_tokens)
    const model = modelOf(info.model ?? p.model) || this.responseModel || this.current.model
    const effort = effortOf(info.reasoning_effort ?? p.effort) || this.current.effort
    this.responseModel = ''
    // Some versions report both token_usage_record and token_count. The
    // cumulative stream matches Orca history and wins when both are present.
    if (total !== undefined) {
      this.seenTotals = true
      if (total === this.lastCount) return
      if (this.lastCount == null && last != null && last < total) this.initial = total - last
      const previous = this.lastCount ?? this.initial
      this.lastCount = total
      if (previous > total) {
        this.partial = true
        return
      }
      const delta = total - previous
      if (!delta) return
      if (last != null && last > 0 && last !== delta) this.partial = true
      this.events.push({ model, effort, tokens: delta })
    } else if (last) {
      const key = identifier(p.response_id ?? info.response_id)
      if (!key) {
        this.partial = true
        return
      }
      if (!this.responses.has(key)) this.responses.set(key, { model, effort, tokens: last })
    }
  }
  private claude(r: RecordValue) {
    if (r.isSidechain === true) return
    if (r.sessionId != null && r.sessionId !== this.id) {
      this.invalid = true
      return
    }
    if (r.cwd != null && !sameRoot(this.root, r.cwd)) {
      this.invalid = true
      return
    }
    if (r.sessionId === this.id && sameRoot(this.root, r.cwd)) this.verified = true
    if (r.sessionId !== this.id) return
    const m = object(r.message)
    if ((r.type === 'user' || r.type === 'assistant') && !(dayTime(r.timestamp) > 0))
      this.dispatch.reject()
    if (r.type === 'user') {
      if (Array.isArray(m.content) && m.content.every((p) => object(p).type === 'tool_result')) return
      this.dispatch.user(
        Array.isArray(m.content) && m.content.length === 1 && object(m.content[0]).type === 'text'
          ? object(m.content[0]).text
          : m.content
      )
      return
    }
    if (r.type !== 'assistant') return
    const last = Array.isArray(m.content) ? object(m.content.at(-1)) : undefined
    this.dispatch.answer(last?.type === 'text' ? last.text : m.content)
    const model = modelOf(m.model)
    if (!model || model === 'synthetic') return this.dispatch.reject()
    const effort = effortOf(r.effort ?? r.reasoningEffort ?? m.effort ?? object(m.output_config).effort)
    const u = object(m.usage)
    const buckets = [
      count(u.input_tokens),
      count(u.output_tokens),
      count(u.cache_read_input_tokens ?? 0),
      count(u.cache_creation_input_tokens ?? 0)
    ]
    const id = identifier(m.id) || identifier(r.requestId)
    if (!id) {
      this.contexts.push({ model, effort })
      this.partial = true
      return
    }
    // Streaming blocks repeat the response id with partial counters.
    const prior = this.responses.get(id)
    if (prior && (prior.model !== model || (effort && prior.effort && effort !== prior.effort))) {
      this.partial = true
      return
    }
    const values = buckets.every((n) => n !== undefined)
      ? buckets.map((n, i) => Math.max(n!, prior?.buckets?.[i] || 0))
      : prior?.buckets
    this.responses.set(id, {
      model,
      effort: effort || prior?.effort || '',
      buckets: values,
      tokens: values?.reduce((a, b) => a + b, 0) || undefined
    })
  }
  private antigravity(r: RecordValue) {
    if (
      (r.conversation_id != null && r.conversation_id !== this.id) ||
      (r.cwd != null && !sameRoot(this.root, r.cwd))
    ) {
      this.invalid = true
      return
    }
    // The parent brain directory has already been matched to the exact UUID.
    if (r.type === 'USER_INPUT')
      this.dispatch.user(
        r.source === 'USER_EXPLICIT' && r.status === 'DONE' && dayTime(r.created_at) > 0
          ? r.content
          : undefined
      )
    if (r.source !== 'MODEL' || r.type !== 'PLANNER_RESPONSE') return
    if (r.status !== 'DONE' || !(dayTime(r.created_at) > 0)) this.dispatch.reject()
    this.dispatch.answer(r.content)
    const name = modelOf(r.model)
    if (!name) return this.dispatch.reject()
    this.verified = true
    const level = name.match(
      /^((?:gemini|claude|gpt)-[a-z0-9._-]+?)[-:](minimal|low|medium|high|xhigh|max)$/i
    )
    const model = level?.[1] || name
    const effort = effortOf(r.effort ?? r.reasoning_effort ?? r.thinking_level ?? level?.[2])
    const input = count(r.input_tokens),
      output = count(r.output_tokens)
    const tokens =
      count(r.total_tokens) ?? (input !== undefined && output !== undefined ? input + output : undefined)
    const key = identifier(r.response_id) || (count(r.step_index) != null ? 'step-' + r.step_index : '')
    if (!key) {
      this.partial = true
      this.contexts.push({ model, effort })
      return
    }
    const previous = this.responses.get(key)
    if (previous && (previous.model !== model || previous.effort !== effort)) this.partial = true
    const io =
      r.total_tokens == null && input != null && output != null
        ? { input, output, read: count(r.cache_read_tokens) }
        : undefined
    this.responses.set(key, {
      model,
      effort,
      io: (previous?.tokens || 0) > (tokens || 0) ? previous?.io : io,
      tokens: Math.max(tokens || 0, previous?.tokens || 0) || undefined
    })
  }
  finish(): FileFacts | undefined {
    if (this.invalid || !this.verified) return
    const series = this.seenTotals ? this.events : Array.from(this.responses.values())
    const data = series.length ? series : this.contexts
    const grouped = new Map<string, ModelSlice>()
    let changes = 0,
      previous = '',
      total = 0
    for (const entry of data) {
      const { model, effort, tokens } = entry
      if (!model && !effort) {
        this.partial = true
        continue
      }
      const key = model + '|' + effort
      const part = grouped.get(key) || { model, effort, tokens: null, segments: 0 }
      if (previous !== key) {
        if (previous) changes++
        part.segments++
        previous = key
      }
      if (tokens) {
        this.seenUsage = true
        total += tokens
        part.tokens = (part.tokens || 0) + tokens
      } else if (series.length) this.partial = true
      grouped.set(key, part)
      if (grouped.size > 40) return
    }
    if (!grouped.size) return
    const parts = [...grouped.values()]
    if (this.partial) for (const part of parts) part.tokens = null
    let dispatch: Dispatch | undefined
    if (
      this.dispatch.result &&
      this.first &&
      this.last &&
      !this.partial &&
      !this.initial &&
      count(total)
    ) {
      dispatch = { ...this.dispatch.result, first: this.first, last: this.last }
      if (this.agent === 'antigravity') {
        const rows = [...this.responses.values()]
        const sum = (k: 'input' | 'output' | 'read') =>
          count(rows.reduce((n, v) => n + (v.io?.[k] ?? NaN), 0))
        const input = sum('input'),
          output = sum('output')
        if (input !== undefined && output !== undefined && input + output === total)
          dispatch.io = { input, output, read: sum('read') }
      }
    }
    return {
      ...(dispatch ? { dispatch } : {}),
      parts,
      changes,
      lastRoute: previous,
      first: this.first,
      last: this.last,
      partial: this.partial,
      counter: this.lastCount ?? null,
      initial: this.initial,
      total: this.seenUsage && !this.partial && count(total) ? total : null
    }
  }
}
