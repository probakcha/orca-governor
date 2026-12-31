import { createHash, randomUUID } from 'node:crypto'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { object } from './types.ts'
import type { RecordValue } from './types.ts'

// This is a display journal. Nothing in it can authorize a model call, a
// revision, or a start. The engine still owns the only executable preview.
type Storage = Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete' | 'keys'>
const modes = ['ask', 'plan', 'auto']
const kinds = ['draft', 'answer', 'plan', 'run']
const prefix = (workspace: string) => 'tasks.1.' + workspace + '.'
const keyFor = (workspace: string, branch: string) =>
  prefix(workspace) + createHash('sha256').update(branch).digest('hex').slice(0, 24)
const maxBytes = 210 * 1024
export const taskLifetime = 30 * 60_000
const invalid = (): never => {
  throw Error('TASKS_INVALID')
}
function text(value: unknown, size: number) {
  if (typeof value !== 'string' || value.length > size) return invalid()
  return value
}
function id(value: unknown) {
  const s = text(value, 100)
  return /^[a-zA-Z0-9_.:-]+$/.test(s) ? s : invalid()
}
const limits = {
  output: 48000,
  meta: 1000,
  undo: 6000,
  expanded: 6000,
  instruction: 1200,
  revision: 6000,
  decision: 6000,
  scope: 2000,
  phase: 40
}
function normalizeRow(raw: unknown, disk: boolean) {
  const v = object(raw)
  const mode = text(v.mode, 4)
  const kind = text(v.kind, 6)
  if (!modes.includes(mode) || !kinds.includes(kind) || !Number.isSafeInteger(v.at)) return invalid()
  const row: RecordValue = {
    id: id(v.id),
    group: id(v.group),
    mode,
    kind,
    at: v.at,
    input: text(v.input, 6000)
  }
  for (const [key, size] of Object.entries(limits))
    if (v[key] !== undefined) row[key] = text(v[key], size)
  for (const key of ['parent', 'ref', 'trace', 'replaced']) if (v[key]) row[key] = id(v[key])
  for (const key of ['fold', 'details', 'linked', 'trimmed', 'suggested', 'restricted', 'local'])
    if (v[key] === true) row[key] = true
  if (v.tokens !== undefined && Number.isSafeInteger(v.tokens) && Number(v.tokens) > 0)
    row.tokens = v.tokens
  if (v.selected !== undefined) {
    if (
      !Array.isArray(v.selected) ||
      v.selected.length > 3 ||
      !v.selected.every((i) => Number.isInteger(i) && i >= 0 && i < 3)
    )
      return invalid()
    if (new Set(v.selected).size !== v.selected.length) return invalid()
    row.selected = [...v.selected]
  }
  // Only usable while this worker holds the matching scoped receipt.
  if (!disk && v.ticket) row.ticket = id(v.ticket)
  return row
}
export function taskSnapshot(value: unknown, disk = false) {
  const v = object(value)
  if (v.v !== 1 || !Array.isArray(v.items) || v.items.length > 80 || !modes.includes(text(v.mode, 4)))
    return invalid()
  const items = v.items.map((i) => normalizeRow(i, disk))
  const byId = new Map(items.map((item) => [item.id, item]))
  if (byId.size !== items.length) return invalid()
  for (const item of items) {
    if (
      byId.get(item.group)?.group !== item.group ||
      (item.parent && byId.get(item.parent)?.group !== item.group) ||
      (item.replaced && byId.get(item.replaced)?.mode !== item.mode) ||
      (item.linked &&
        (item.mode === 'ask' || byId.get(item.parent)?.kind !== 'answer' || !item.selected)) ||
      (item.kind === 'answer' && item.mode !== 'ask') ||
      (item.kind === 'run' && item.mode !== 'auto') ||
      (item.kind === 'plan' && item.mode === 'ask') ||
      ((item.kind === 'plan' || item.kind === 'run') && !item.ref)
    )
      return invalid()
  }
  const last: Record<string, string> = {}
  for (const mode of modes) {
    const current = object(v.last)[mode]
    if (current && byId.get(current)?.mode !== mode) return invalid()
    last[mode] = current ? id(current) : ''
  }
  const result: RecordValue = { v: 1, mode: v.mode, items, last }
  if (v.trimmed === true) result.trimmed = true
  for (const key of ['seenPlan', 'seenRun']) if (v[key]) result[key] = id(v[key])
  const body = JSON.stringify(result)
  if (Buffer.byteLength(body) > maxBytes) throw Error('TASKS_FULL')
  if (
    disk &&
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,}|\bbearer\s+[\w./+=-]{12,}|\b(?:api[_-]?key|password|access[_-]?token)\s*[=:]\s*[^\s"]{6,}/i.test(
      body
    )
  )
    throw Error('TASKS_SECRET')
  return result as JsonValue
}

type View = { session: string; revision: number; stored: boolean; state: JsonValue; until: number }
export class TaskShelves {
  private readonly cache = new Map<string, View>()
  // Expiry removes all text. The open editor may still be on screen after
  // lunch, so retain its write lease until another panel opens or clears it.
  private readonly idle = new Map<string, View>()
  private readonly storage: Storage
  private tail: Promise<unknown> = Promise.resolve()
  private timer?: ReturnType<typeof setTimeout>
  constructor(storage: Storage) {
    this.storage = storage
  }
  private ordered<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(fn, fn)
    this.tail = pending.catch(() => {})
    return pending
  }
  private prune(now: number) {
    for (const [k, s] of this.cache)
      if (s.until <= now) {
        this.idle.set(k, { ...s, state: null })
        if (this.idle.size > 8) this.idle.delete(this.idle.keys().next().value!)
        this.cache.delete(k)
      }
  }
  private touch(key: string, record: View, now: number) {
    this.idle.delete(key)
    this.cache.delete(key)
    this.cache.set(key, record)
    record.until = now + taskLifetime
    while (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!)
    this.arm()
  }
  private arm() {
    clearTimeout(this.timer)
    if (!this.cache.size) return
    const next = Math.min(...[...this.cache.values()].map((e) => e.until))
    this.timer = setTimeout(
      () => {
        this.prune(Date.now())
        this.arm()
      },
      Math.max(1, next - Date.now())
    )
    this.timer.unref?.()
  }
  open(workspace: string, branch: string) {
    return this.ordered(async () => {
      const key = keyFor(workspace, branch),
        now = Date.now()
      this.prune(now)
      let record = this.cache.get(key)
      if (!record) {
        const saved = await this.storage.get(key)
        record = {
          session: randomUUID(),
          revision: 0,
          stored: saved != null,
          state: saved != null ? taskSnapshot(saved, true) : null,
          until: 0
        }
      }
      this.touch(key, record, now)
      return { ...record }
    })
  }
  // Writes can arrive just after focus changed. Use only the original
  // workspace + branch lease, never the newly focused project's key.
  save(workspace: string, branch: string, input: RecordValue) {
    return this.ordered(async () => {
      const key = keyFor(workspace, branch)
      const record = this.cache.get(key) ?? this.idle.get(key)
      if (!record || input.session !== record.session || input.revision !== record.revision)
        throw Error('TASKS_CHANGED')
      const state = taskSnapshot(input.state)
      const stored = typeof input.store === 'boolean' ? input.store : record.stored
      if (stored) await this.storage.set(key, taskSnapshot(state, true))
      else if (record.stored) await this.storage.delete(key)
      record.state = state
      record.stored = stored
      record.revision++
      this.touch(key, record, Date.now())
      return { revision: record.revision, stored }
    })
  }
  erase(workspace: string) {
    return this.ordered(async () => {
      const start = prefix(workspace)
      for (const k of this.cache.keys()) if (k.startsWith(start)) this.cache.delete(k)
      for (const k of this.idle.keys()) if (k.startsWith(start)) this.idle.delete(k)
      for (const k of await this.storage.keys()) if (k.startsWith(start)) await this.storage.delete(k)
    })
  }
  close() {
    clearTimeout(this.timer)
    this.cache.clear()
    this.idle.clear()
  }
}
