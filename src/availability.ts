import type { Activity } from './activity.ts'
import type { Provider, Route } from './types.ts'
export type Trouble = 'auth' | 'quota' | 'busy' | 'transport' | 'timeout' | 'invalid'
type Window = {
  fails: number
  until: number
  last: number
  latency?: number
  ok: number
  reason?: Trouble
}
type Candidate = { agent: string; model: string; account?: { key: string } }
export function problem(e: unknown): Trouble | undefined {
  switch (e instanceof Error ? e.message : e) {
    case 'NO_RUNTIME':
    case 'PREFLIGHT_TIMEOUT':
    case 'PROVIDER_BUSY':
      return 'busy'
    case 'ACCOUNT_UNAVAILABLE':
    case 'PROVIDER_AUTH':
      return 'auth'
    case 'PROVIDER_LIMIT':
      return 'quota'
    case 'PROVIDER_DOWN':
      return 'transport'
    case 'TIMEOUT':
      return 'timeout'
    case 'BAD_PLAN':
    case 'ADVISOR_EMPTY':
    case 'UNCONFIRMED_ANSWER':
      return 'invalid'
  }
}
type Attempt = {
  route: Route
  health: Availability
  send: (r: Route) => Promise<string>
  sent: () => boolean
  alternative?: (from: Route) => Promise<Route | null>
  aborted: () => boolean
  switched: () => boolean
}
// A send marker is set when a process receives the work, before awaiting a
// response. Switching logins is also a boundary, even if no work was sent.
export async function askAvailable(o: Attempt) {
  const attempt = async (r: Route) => {
    if (o.aborted()) throw Error('ABORTED')
    try {
      return await o.send(r)
    } catch (error) {
      const why = problem(error)
      if (why && !o.aborted()) o.health.fail(r, why)
      throw error
    }
  }
  const original = o.route
  try {
    return await attempt(original)
  } catch (e) {
    if (!o.alternative || o.aborted() || o.switched() || !unsentAlternative(e, o.sent())) throw e
    const next = await o.alternative(original)
    if (
      !next ||
      o.aborted() ||
      o.sent() ||
      o.switched() ||
      o.health.delay(next) > 0 ||
      (next.agent === original.agent &&
        next.model === original.model &&
        next.account?.key === original.account?.key)
    )
      throw e
    const prior = [original.agent, original.model, original.effort].filter(Boolean).join(' · ')
    // Keep one identity for the preview, metrics and final sender.
    Object.assign(original, next, { rerouted: 'health', prior })
    return attempt(original)
  }
}
// Eligibility for another local preflight is deliberately narrower than the
// availability signals used on the next request. A lost launch is never retried.
export function unsentAlternative(e: unknown, sent: boolean) {
  return (
    !sent &&
    e instanceof Error &&
    ['NO_RUNTIME', 'PROVIDER_BUSY', 'PREFLIGHT_TIMEOUT', 'ACCOUNT_UNAVAILABLE'].includes(e.message)
  )
}
const keys = (r: Candidate) => [
  'provider:' + r.agent,
  'account:' + r.agent + '/' + (r.account?.key || ''),
  'model:' + r.agent + '/' + r.model
]
const backoffWindow = 10 * 60000
const timeoutMemory = 60 * 60000
const timeoutDelay = (fails: number) => Math.min(360000, 120000 * fails)
export class Availability {
  private restored = false
  private history = new Map<string, Window>()
  private clock: () => number
  constructor(clock = Date.now) {
    this.clock = clock
  }
  private read(k: string) {
    const row = this.history.get(k)
    if (row && this.clock() - row.last < (row.reason === 'timeout' ? timeoutMemory : backoffWindow))
      return row
    if (row) this.history.delete(k)
  }
  private set(k: string, row: Window) {
    this.history.delete(k)
    this.history.set(k, row)
    if (this.history.size > 240) this.history.delete(this.history.keys().next().value!)
  }
  // A worker reload must not send the next request straight back to a model
  // that just timed out. Use completion time, never restart an old cooldown.
  restore(rows: Activity[]) {
    if (this.restored) return
    this.restored = true
    const now = this.clock()
    const recent = rows
      .filter(
        (r) =>
          r.stage !== 'execute' &&
          !r.verification &&
          !!r.model &&
          (r.outcome === 'timeout' || r.outcome === 'answered') &&
          r.at + r.ms <= now &&
          now - (r.at + r.ms) < timeoutMemory
      )
      .sort((a, b) => a.at + a.ms - b.at - b.ms)
    for (const r of recent) {
      const key = 'model:' + r.agent + '/' + r.model
      const last = r.at + r.ms
      const prev = this.read(key)
      if (prev && prev.last >= last) continue
      if (r.outcome === 'answered') {
        this.history.delete(key)
        continue
      }
      const fails = prev?.reason === 'timeout' && last - prev.last < backoffWindow ? prev.fails + 1 : 1
      this.set(key, { last, until: last + timeoutDelay(fails), fails, ok: 0, reason: 'timeout' })
    }
  }
  fail(r: Candidate, reason: Trouble) {
    const at = this.clock()
    const key =
      keys(r)[
        reason === 'busy' || reason === 'transport' ? 0 : reason === 'auth' || reason === 'quota' ? 1 : 2
      ]
    const prev = this.read(key)
    const fails = prev?.reason === reason && at - prev.last < backoffWindow ? prev.fails + 1 : 1
    const ms =
      reason === 'busy'
        ? 12000
        : reason === 'auth' || reason === 'quota'
          ? 60000
          : reason === 'timeout'
            ? timeoutDelay(fails)
            : fails >= 3
              ? Math.min(180000, 30000 * (fails - 1))
              : 0
    this.set(key, { ...prev, ok: prev?.ok || 0, fails, reason, until: at + ms, last: at })
  }
  success(r: Route, ms: number) {
    const now = this.clock()
    keys(r).forEach((k, i) => {
      const prev = this.read(k)
      const latency =
        i === 2 && ms > 0 ? (prev?.latency ? prev.latency * 0.7 + ms * 0.3 : ms) : undefined
      this.set(k, { fails: 0, until: 0, last: now, latency, ok: (prev?.ok || 0) + 1 })
    })
  }
  delay(r: Candidate) {
    return Math.max(0, ...keys(r).map((k) => (this.read(k)?.until || 0) - this.clock()))
  }
  penalty(r: Candidate) {
    const rows = keys(r).map((k) => this.read(k))
    const m = rows[2]
    const latency =
      m && m.ok >= 3 && m.latency && this.clock() - m.last < 300000 ? Math.min(2, m.latency / 45000) : 0
    // After the short exclusion, prefer a comparable healthy alternative.
    // The model remains eligible and a successful answer clears the penalty.
    return Math.min(
      9,
      rows.reduce((n, v) => {
        if (v?.reason === 'timeout')
          return (
            n + Math.min(9, 4 + v.fails * 2) * Math.max(0, 1 - (this.clock() - v.last) / timeoutMemory)
          )
        return n + (v?.fails || 0) * 2
      }, 0) + latency
    )
  }
  // Apply health before account choice, so the next eligible login of the same
  // provider can still win. Never mutate the original catalog.
  admit(p: Provider) {
    const agent = p.id
    if ((this.read('provider:' + agent)?.until || 0) > this.clock()) return
    const models = p.models.filter(
      (m) => (this.read('model:' + agent + '/' + m.id)?.until || 0) <= this.clock()
    )
    if (p.models.length && !models.length) return
    return {
      ...p,
      models,
      accounts: p.accounts?.map((a) => ({
        ...a,
        unavailable:
          a.unavailable || (this.read('account:' + agent + '/' + a.key)?.until || 0) > this.clock()
      }))
    }
  }
}
