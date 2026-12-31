import { managed, roster, selection } from './accounts.ts'
import { isDeepStrictEqual } from 'node:util'
import { canRun } from './allocation.ts'
import { object, str } from './types.ts'
import type { Groups, Preferences, Provider, Route } from './types.ts'

export function checkPolicy(p: Preferences, g: Groups) {
  if ((p.groupRevision || '') !== g.revision || !isDeepStrictEqual(p.pool, selection(g)))
    throw Error('GROUP_CHANGED')
}
export function hostBusy(raw: unknown, id: string) {
  const snapshot = object(raw)
  if (snapshot.truncated !== false || !Array.isArray(snapshot.agents)) return true
  return snapshot.agents.map(object).some((x) => {
    const agent = str(x.agent).toLowerCase()
    return x.state !== 'done' && (!agent || agent === id || agent.startsWith(id + '-'))
  })
}
export type GatePort = {
  account: (args: string[]) => Promise<unknown>
  host: () => Promise<unknown>
  policies: () => Promise<Groups>
  refresh: () => Promise<Provider[]>
  safe: () => Promise<void>
  invalidate: () => void
  providerBusy: () => boolean
  changed: () => Promise<void>
}

// The selection is host-wide. Keep the provider lease through the launch receipt,
// not just the CLI switch. Do not restore a login behind another project's back.
export class LaunchGate {
  private leases = new Set<string>()
  async withRoute(port: GatePort, r: Route, p: Preferences, send: () => Promise<void>) {
    const id = r.agent,
      choice = r.account
    if (this.leases.has(id)) throw Error('PROVIDER_BUSY')
    this.leases.add(id)
    try {
      const validate = async () => {
        checkPolicy(p, await port.policies())
        await port.safe()
      }
      await validate()
      if (!choice) {
        if (p.pool) throw Error('ACCOUNT_UNAVAILABLE')
        return await send()
      }
      const read = async () => roster(id, await port.account(['list', '--agent', id]))
      const active = async () => (await read()).find((v) => v.active)
      const rows = await read()
      const live = rows.find((v) => v.active)
      const target = rows.find((v) => v.key === choice.key)
      const pool = p.pool
      if (!target || target.duplicate || !live || (pool && !pool.members.includes(target.key)))
        throw Error('ACCOUNT_CHANGED')
      if (!target.active) {
        if (
          !managed(id) ||
          !pool?.switching ||
          !choice.change ||
          !target.identified ||
          !pool.members.includes(live.key)
        )
          throw Error('ACCOUNT_CHANGED')
        if (port.providerBusy() || hostBusy(await port.host(), id)) throw Error('PROVIDER_BUSY')
        await validate()
        if ((await active())?.key !== live.key || port.providerBusy()) throw Error('ACCOUNT_CHANGED')
        // No retry on a lost selection reply. Check the actual host state separately.
        try {
          await port.account(['select', '--agent', id, '--account', target.code])
        } catch {
          throw Error('SWITCH_UNCONFIRMED')
        } finally {
          port.invalidate()
        }
        if ((await active())?.key !== target.key) throw Error('SWITCH_UNCONFIRMED')
        await port.changed()
        const updated = await port.refresh()
        if (!canRun(r, updated, p, true)) throw Error('ACCOUNT_UNAVAILABLE')
        const after = updated.find((v) => v.id === id)?.accounts?.find((v) => v.key === target.key)
        if (
          !after ||
          after.remaining === null ||
          after.remaining - (after.held || 0) - choice.reserve < choice.estimate.cost
        )
          throw Error('ACCOUNT_UNAVAILABLE')
        r.remaining = after.remaining
        choice.window = after.windows[0]
        choice.updated = after.updated
        if (port.providerBusy() || hostBusy(await port.host(), id)) throw Error('PROVIDER_BUSY')
      }
      await validate()
      if ((await active())?.key !== target.key) throw Error('ACCOUNT_CHANGED')
      await send()
    } finally {
      this.leases.delete(id)
    }
  }
}
