import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { areaKey, compact, label, ledgerKey, putActivity, readLedger } from './activity.ts'
import type { Availability } from './availability.ts'
import type { Activity, Ledger } from './activity.ts'
import { localUsage, sessionUsage } from './meter.ts'
import type { SessionDetails } from './session-files.ts'
import { dashboard, experience, period } from './insights.ts'
import type { RecordValue } from './types.ts'

const encoded = (v: unknown) => JSON.parse(JSON.stringify(v)) as JsonValue

// Keep the ledger independent of the execution checkpoint. A full analytics
// store must never discard a launch receipt, fail a plan, or cause a resend.
export class Journal {
  private readonly storage: OrcaWorkerApi['storage']
  private readonly warnings = new Set<string>()
  constructor(storage: OrcaWorkerApi['storage']) {
    this.storage = storage
  }
  async read(key: string): Promise<Ledger> {
    try {
      return readLedger(await this.storage.get(ledgerKey(key)))
    } catch {
      this.warnings.add(key)
      throw Error('INSIGHTS_STORAGE')
    }
  }
  async save(key: string, ledger: Ledger) {
    try {
      await this.storage.set(ledgerKey(key), encoded(compact(ledger)))
    } catch {
      this.warnings.add(key)
      throw Error('INSIGHTS_STORAGE')
    }
  }
  async forget(key: string) {
    await this.storage.delete(ledgerKey(key))
    this.warnings.delete(key)
  }
  async learn(key: string, root?: string, health?: Availability) {
    try {
      const { rows } = await this.read(key)
      health?.restore(rows)
      return experience(rows, areaKey(root))
    } catch {
      return []
    }
  }
  // Writes run under the same workspace lock as planning and checkpoints.
  async remember(key: string, row: Activity, adoptedId = row.goal) {
    try {
      const book = await this.read(key)
      if (!putActivity(book, row)) return
      if (row.stage === 'execute') {
        const plan = book.rows.find(
          (a) =>
            a.id === adoptedId && (a.stage === 'plan' || a.stage === 'auto') && a.outcome === 'answered'
        )
        if (plan) plan.adopted = true
      }
      await this.save(key, book)
    } catch {
      this.warnings.add(key)
    }
  }
  async reuse(key: string, id: string) {
    try {
      const book = await this.read(key)
      const row = book.rows.find((a) => a.id === id)
      if (!row) return
      row.reused = (row.reused || 0) + 1
      await this.save(key, book)
    } catch {
      this.warnings.add(key)
    }
  }
  async reconcile(key: string, workspace: string, history: unknown, local?: SessionDetails) {
    const book = await this.read(key)
    let changed = false
    for (const row of book.rows) {
      if (row.stage !== 'execute' || row.usage?.total || row.outcome === 'unconfirmed') continue
      const usage =
        sessionUsage(history, workspace, row.agent, row.id, row.at, row.at + row.ms) ??
        localUsage(history, workspace, row, local)
      if (!usage) continue
      row.usage = usage
      changed = true
    }
    if (changed) await this.save(key, book)
    return changed
  }
  async annotate(key: string, input: RecordValue) {
    const book = await this.read(key)
    const row = book.rows.find((a) => a.id === input.id)
    if (!row) throw Error('RECORD_CHANGED')
    if (typeof input.alias === 'string') {
      const name = label(input.alias)
      for (const item of book.rows)
        if (item.goal === row.goal) {
          if (name) item.alias = name
          else delete item.alias
        }
    } else if (
      !row.verification &&
      row.outcome === 'answered' &&
      [0, -1, 1].includes(input.vote as number)
    ) {
      if (input.vote === 0) delete row.feedback
      else row.feedback = input.vote as -1 | 1
    } else throw Error('RECORD_CHANGED')
    await this.save(key, book)
    return true
  }
  async view(key: string, input: RecordValue) {
    const book = await this.read(key)
    const all = dashboard(book.rows, period(input.days), input.kind, input.role)
    const index = all.goals.findIndex((g) => g.id === input.find)
    const offset =
      index >= 0
        ? Math.floor(index / 10) * 10
        : Number.isSafeInteger(input.offset)
          ? Math.max(0, Math.min(Number(input.offset), all.goals.length))
          : 0
    return {
      ...all,
      goals: all.goals.slice(offset, offset + 10),
      totalGoals: all.goals.length,
      offset,
      trimmed: !!book.trimmed,
      warning: this.warnings.has(key)
    }
  }
}
