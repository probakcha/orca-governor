import { createHash, randomUUID } from 'node:crypto'
import { plannerRoute } from './router.ts'
import type { Preferences, Provider, Route } from './types.ts'

type Target = Pick<Route, 'agent' | 'model' | 'effort'> & { account: string; hold: number }
type Offer = {
  goal: string
  token: string
  panel: string
  expires: number
  digest: string
  target: Target
}

function scope(
  providers: Provider[],
  agent: string,
  key: string,
  hold: number,
  model: string,
  retry: boolean
) {
  return providers.flatMap((p) => {
    if (retry && agent !== p.id) return []
    const models = p.models.filter((m) => (retry ? m.id === model : m.id !== model))
    const accounts = p.accounts
      ?.filter((a) => a.active && (!retry || a.key === key))
      .map((a) => (p.id === agent && a.key === key ? { ...a, held: (a.held || 0) + hold } : a))
    return models.length && accounts?.length ? [{ ...p, accounts, models }] : []
  })
}

// Account telemetry may lag a timed-out request. Keep the first estimate
// reserved on that login. Never change accounts to make a retry possible.
export function retryCatalog(providers: Provider[], target: Target) {
  return scope(providers, target.agent, target.account, target.hold, target.model, true)
}
export function requestDigest(prompt: string, policy: Preferences) {
  return createHash('sha256')
    .update(JSON.stringify([prompt, policy]))
    .digest('hex')
}
export function verifyRetry(offer: Offer, route: Route, digest: string) {
  const t = offer.target
  if (
    offer.digest !== digest ||
    t.agent !== route.agent ||
    t.model !== route.model ||
    t.effort !== route.effort ||
    t.account !== route.account?.key ||
    route.account?.change
  )
    throw Error('STALE_RETRY')
}

// Only a short-lived opaque token is accepted back from the panel. Keep no
// question, source, answer, account label or arbitrary model override here.
export class RetryOffers {
  private pending = new Map<string, Offer>()
  private clock: () => number
  constructor(clock = Date.now) {
    this.clock = clock
  }
  offer(
    workspace: string,
    panel: string,
    source: { digest: string; route: Route; goal: string },
    input: Parameters<typeof plannerRoute>[0]
  ) {
    this.clear(workspace)
    const { route: from, digest, goal } = source
    const first = from.account
    if (!first || !digest || input.mode !== 'ask') return
    const providers = scope(
      input.providers,
      from.agent,
      first.key,
      first.estimate.cost,
      from.model,
      false
    )
    const next = plannerRoute({ ...input, providers, policy: { ...input.policy, knownOnly: true } })
    if (!next?.account || next.account.change || next.remaining === null || next.model === from.model)
      return
    const { agent, model, effort, name } = next
    const token = randomUUID()
    const hold = agent === from.agent && first.key === next.account.key ? first.estimate.cost : 0
    this.pending.set(workspace, {
      token,
      panel,
      goal,
      expires: this.clock() + 300000,
      digest,
      target: { agent, model, effort, account: next.account.key, hold }
    })
    if (this.pending.size > 12) this.pending.delete(this.pending.keys().next().value!)
    return { token, name, model, effort }
  }
  take(workspace: string, panel: string, token: unknown) {
    const offer = this.pending.get(workspace)
    if (!offer || offer.panel !== panel || offer.token !== token || offer.expires <= this.clock())
      throw Error('STALE_RETRY')
    this.clear(workspace)
    return offer
  }
  clear(workspace?: string) {
    if (workspace === undefined) this.pending.clear()
    else this.pending.delete(workspace)
  }
}
