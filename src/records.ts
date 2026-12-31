import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { OrcaWorkerApi, JsonValue } from 'orca/worker'
import type { Book, History, Metric, Run } from './types.ts'
import { active, initialBook, list, object, str } from './types.ts'

type Store = Pick<OrcaWorkerApi['storage'], 'get' | 'set' | 'delete' | 'keys'>
const phases = new Set([
  'launching',
  'running',
  'checking',
  'waiting',
  'paused',
  'review',
  'passed',
  'failed',
  'unknown',
  'stopped'
])
const numeric = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0
const numbers = (v: unknown) => Array.isArray(v) && v.every(numeric)
function validHistory(value: unknown): value is History {
  const h = object(value)
  return (
    typeof h.title === 'string' &&
    typeof h.agent === 'string' &&
    phases.has(str(h.phase)) &&
    numeric(h.count) &&
    numeric(h.when)
  )
}
function validMetric(value: unknown): value is Metric {
  const m = object(value)
  return (
    typeof m.key === 'string' &&
    numeric(m.passed) &&
    numeric(m.counts) &&
    numeric(m.duration) &&
    (m.times === undefined || numbers(m.times)) &&
    (m.costs === undefined ||
      (m.costs === object(m.costs) && Object.values(object(m.costs)).every(numbers)))
  )
}
// Validate fields used to render and resume a run. Minimal legacy session
// receipts stay visible, but cannot be mistaken for executable previews.
function validFollowUp(value: unknown) {
  if (value === undefined) return true
  const follow = object(value)
  return (
    !!str(follow.flow) &&
    (follow.from === 'ask' || follow.from === 'repair') &&
    (follow.bounded === undefined ||
      (follow.bounded === true && follow.from === 'ask' && !follow.readOnly)) &&
    typeof follow.readOnly === 'boolean' &&
    Array.isArray(follow.leads) &&
    follow.leads.length <= 3 &&
    follow.leads.every((value) => {
      const lead = object(value)
      return (
        typeof lead.title === 'string' &&
        typeof lead.grounded === 'boolean' &&
        typeof lead.highRisk === 'boolean' &&
        Array.isArray(lead.refs) &&
        lead.refs.length > 0 &&
        lead.refs.every((value) => {
          const ref = object(value)
          return (
            !!str(ref.path) &&
            Number.isSafeInteger(ref.line) &&
            Number(ref.line) > 0 &&
            (ref.fileDigest === undefined || /^[a-f0-9]{64}$/.test(str(ref.fileDigest))) &&
            /^[a-f0-9]{64}$/.test(str(ref.digest))
          )
        })
      )
    })
  )
}
function completePreview(value: unknown) {
  const p = object(value),
    plan = object(p.plan)
  return (
    !!str(p.key) &&
    typeof plan.goal === 'string' &&
    Array.isArray(plan.acceptance) &&
    Array.isArray(p.tasks) &&
    p.tasks.every((v) => {
      const t = object(v)
      return typeof t.title === 'string' && Array.isArray(t.files) && Array.isArray(t.tests)
    }) &&
    p.policy === object(p.policy) &&
    p.context === object(p.context) &&
    Array.isArray(p.blocks) &&
    Array.isArray(p.reviews) &&
    validFollowUp(plan.followUp)
  )
}
function validRun(value: unknown): value is Run {
  const r = object(value),
    p = object(r.preview)
  if (!str(r.id) || !phases.has(str(r.phase)) || r.preview !== p) return false
  if (
    !p.plan &&
    typeof p.lang === 'string' &&
    str(r.session) &&
    r.results === undefined &&
    r.events === undefined
  )
    return true
  return (
    completePreview(p) &&
    Number.isSafeInteger(r.index) &&
    !!list(p.tasks)[Number(r.index)] &&
    numeric(r.launches) &&
    r.route === object(r.route) &&
    Array.isArray(r.events) &&
    r.events.every((e) => typeof object(e).text === 'string') &&
    Array.isArray(r.results) &&
    r.results.every((v) => {
      const result = object(v)
      return (
        Array.isArray(result.evidence) &&
        result.evidence.every((e) => typeof object(e).ok === 'boolean') &&
        Array.isArray(result.claims) &&
        result.route === object(result.route)
      )
    })
  )
}
function validBook(value: unknown): value is Book {
  const b = object(value)
  return (
    !('damage' in b) &&
    Array.isArray(b.history) &&
    b.history.every(validHistory) &&
    Array.isArray(b.stats) &&
    b.stats.every(validMetric) &&
    (b.run == null || validRun(b.run)) &&
    (b.preview == null ||
      completePreview(b.preview) ||
      // Metadata-only previews from earlier hosts still have their policy
      // checked by start(), which independently rejects missing tasks.
      (object(b.preview).tasks === undefined &&
        object(b.preview).context === undefined &&
        !!str(object(b.preview).key) &&
        typeof object(object(b.preview).plan).goal === 'string' &&
        Array.isArray(object(b.preview).blocks) &&
        Array.isArray(object(b.preview).reviews) &&
        !!object(b.preview).policy))
  )
}

const revision = (data: unknown) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32)
const prefix = (key: string) => key + '.backup.'
const json = (v: Book) => JSON.parse(JSON.stringify(v)) as JsonValue

// Backups live only in the same local, workspace-scoped plugin store. Never
// put a damaged payload in panel messages, logs or a model request.
export class Records {
  private readonly storage: Store
  constructor(storage: Store) {
    this.storage = storage
  }
  private async backup(key: string, data: JsonValue, id: string) {
    const copy = prefix(key) + id
    const old = await this.storage.get(copy)
    if (old == null) await this.storage.set(copy, data)
    if (!isDeepStrictEqual(data, await this.storage.get(copy))) throw Error('BACKUP_FAILED')
  }
  async read(key: string, inspect = false): Promise<Book> {
    const data = await this.storage.get(key).catch(() => {
      throw Error('RECORDS_UNAVAILABLE')
    })
    if (data == null) return initialBook()
    if (validBook(data)) return data
    const id = revision(data)
    let saved = false
    try {
      await this.backup(key, data, id)
      saved = true
    } catch {
      /* The original is still intact. */
    }
    if (!inspect) throw Error('DAMAGED_BOOK')
    const raw = object(data)
    return {
      ...initialBook(),
      damage: { id, saved, hasRun: raw.run != null },
      history: list(raw.history).filter(validHistory),
      stats: list(raw.stats).filter(validMetric)
    }
  }
  async save(key: string, b: Book) {
    if (!validBook(b)) throw Error('DAMAGED_BOOK')
    // Re-read after a long planner turn, immediately before the checkpoint.
    await this.read(key)
    await this.storage.set(key, json(b))
  }
  async repair(key: string, id: unknown, confirmed: unknown) {
    if (confirmed !== true) throw Error('REVIEW_REQUIRED')
    const data = await this.storage.get(key)
    if (data == null || validBook(data) || revision(data) !== id) throw Error('RECORD_CHANGED')
    await this.backup(key, data, id)
    const raw = object(data)
    const next: Book = {
      ...initialBook(),
      history: list(raw.history).filter(validHistory),
      stats: list(raw.stats).filter(validMetric)
    }
    // An interrupted session is a receipt, not authorization to resend.
    const r = raw.run
    if (validRun(r)) {
      next.run = structuredClone(r)
      if (active(r.phase)) {
        next.run.pause = true
        const reconnect = !!r.session && ['running', 'waiting'].includes(r.phase)
        next.run.phase = reconnect ? 'paused' : 'unknown'
        if (reconnect) next.run.recovery = 'session'
        else delete next.run.recovery
        next.run.status =
          r.preview.lang === 'ko' ? '이전 실행을 Orca에서 확인하세요.' : 'Check the earlier run in Orca.'
      }
    }
    if (!isDeepStrictEqual(data, await this.storage.get(key))) throw Error('RECORD_CHANGED')
    await this.storage.set(key, json(next))
  }
  async erase(key: string) {
    await this.read(key)
    for (const name of await this.storage.keys())
      if (name.startsWith(prefix(key))) await this.storage.delete(name)
    await this.storage.delete(key)
  }
}
