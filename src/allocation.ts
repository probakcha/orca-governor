import { permitsEffort, specialEffort } from './types.ts'
import { managed, supported } from './accounts.ts'
import type {
  Account,
  Choice,
  Estimate,
  Metric,
  Model,
  Preferences,
  Provider,
  Route,
  Rule,
  Window
} from './types.ts'

export function estimate(
  metric: Metric | undefined,
  key: string,
  depth: number,
  window: Window['name'] = 'session'
): Estimate {
  const samples = (metric?.costs?.[key + '.' + window] || [])
    .filter((v) => v > 0 && v <= 100)
    .slice(-12)
    .sort((a, b) => a - b)
  // Use an upper quartile after three comparable observations. Before that, budget
  // by complexity. These are percentage points of a window, never token counts.
  return {
    cost:
      samples.length >= 3
        ? samples[Math.ceil(samples.length * 0.75) - 1]
        : [1, 1, 3, 5, 8][Math.min(4, Math.max(0, depth))],
    samples: samples.length,
    seconds:
      metric?.times && metric.times.length >= 3
        ? Math.max(1, Math.round(metric.times.reduce((n, v) => n + v, 0) / metric.times.length))
        : metric && metric.counts >= 3
          ? Math.max(1, Math.round(metric.duration / metric.counts))
          : null
  }
}
export function floor(p: Preferences, key: string) {
  return Math.max(p.reserve, p.pool?.floors[key] ?? 0)
}
type Candidate = {
  row: Account
  choice: Choice
  left: number | null
  margin: number
  window?: Window
  rank: number
}
function compare(rule: Rule, a: Candidate, b: Candidate) {
  const time = (c: Candidate) =>
    (rule === 'weekly' ? c.row.windows.find((w) => w.name === 'weekly')?.reset : c.window?.reset) ||
    Number.MAX_SAFE_INTEGER
  const session = (c: Candidate) => c.row.windows.length === 1 && c.window?.name === 'session'
  switch (rule) {
    case 'active':
      return Number(b.row.active) - Number(a.row.active)
    case 'order':
      return a.rank - b.rank
    case 'remaining':
      return (b.left ?? -1) - (a.left ?? -1)
    case 'session':
      return Number(session(b)) - Number(session(a))
    case 'reset':
    case 'weekly':
      return time(a) - time(b)
  }
}
function score(c: Candidate, p: Preferences, now: number) {
  const minutes = c.window?.reset ? Math.max(0, (c.window.reset - now) / 60000) : Infinity
  const left = c.left ?? -50
  const bias = Number(c.row.active)
  switch (p.pool?.strategy) {
    case 'economy':
      return 100 / (1 + minutes / 120) + bias * 2 - left / 100
    case 'balanced':
      return left + bias * 2
    case 'performance':
      return c.margin + bias * 7
    case 'reserve':
      return c.margin - c.choice.reserve * 2 + bias * 3
    default:
      // A narrow window should be used before reset only if there is room
      // for this task. Small gains don't justify changing a host-wide login.
      return Math.min(65, c.margin) * 0.45 + 27 / (1 + minutes / 45) + bias * 10
  }
}
export type AllocationInput = {
  provider: Provider
  model: Model
  policy: Preferences
  metric?: Metric
  depth: number
  now?: number
  avoid?: string
  sticky?: string
  only?: string
}
export function chooseAccount(
  x: AllocationInput
): { left: number | null; account?: Choice; pressure: number } | null {
  const { provider: a, model: m, policy: p, metric, depth } = x,
    now = x.now ?? Date.now()
  if (!a.accounts?.length) {
    if (p.pool || a.unavailable || (supported(a.id) && a.accounts)) return null
    const left = m.remaining === undefined ? a.remaining : m.remaining
    return (left === null ? p.knownOnly : left <= p.reserve) ? null : { left, pressure: 0 }
  }
  const pool = p.pool
  const live = a.accounts.find((v) => v.active)
  const candidates: Candidate[] = []
  for (const row of a.accounts) {
    if (
      row.unavailable ||
      row.duplicate ||
      (x.only && x.only !== row.key) ||
      row.key === x.avoid ||
      (pool && !pool.members.includes(row.key))
    )
      continue
    if (
      !row.active &&
      (!pool?.switching ||
        !live ||
        !pool.members.includes(live.key) ||
        !managed(a.id) ||
        !row.canSwitch ||
        a.unavailableForSwitch)
    )
      continue
    if (row.active && a.unavailable) continue
    const left0 =
      row.active && a.id === 'antigravity' && row.remaining !== null && m.remaining !== undefined
        ? m.remaining
        : row.remaining
    const left = left0 === null ? null : Math.max(0, left0 - (row.held || 0))
    const reserve = floor(p, row.key)
    if (left === null ? p.knownOnly || !row.active || !!pool : left <= reserve) continue
    const window = a.id === 'antigravity' ? undefined : row.windows[0]
    const forecast = estimate(metric, row.key, depth, window?.name)
    const choice: Choice = {
      key: row.key,
      label: row.label,
      change: !row.active,
      reserve,
      updated: row.updated,
      estimate: forecast,
      ...(window ? { window } : {})
    }
    candidates.push({
      row,
      left,
      margin: (left ?? -100) - reserve - forecast.cost,
      choice,
      window,
      rank: pool?.members.indexOf(row.key) ?? 0
    })
  }
  candidates.sort((l, r) => {
    const fit = Number(r.margin >= 0) - Number(l.margin >= 0)
    if (fit) return fit
    const sticky = Number(r.row.key === x.sticky) - Number(l.row.key === x.sticky)
    if (sticky && l.margin >= 0) return sticky
    if (pool?.strategy === 'priority' || pool?.strategy === 'custom') {
      for (const rule of pool.strategy === 'priority' ? (['order'] as Rule[]) : pool.rules) {
        const gap = compare(rule, l, r)
        if (gap) return gap
      }
    }
    return score(r, p, now) - score(l, p, now) || l.rank - r.rank
  })
  const best = candidates[0]
  return best
    ? { left: best.left, account: best.choice, pressure: best.margin < 0 ? 35 : best.margin < 5 ? 8 : 0 }
    : null
}
export function canRun(route: Route, providers: Provider[], policy: Preferences, requireActive = false) {
  const p = providers.find((v) => v.id === route.agent)
  if (!p || policy.blocked.includes(p.id) || (policy.agent && p.id !== policy.agent)) return false
  const m = p.models.find((v) => v.id === route.model)
  if (
    !permitsEffort(policy, route.effort) ||
    (p.id === 'codex' && !route.effort && (!m || m.specialDefault || m.efforts.some(specialEffort))) ||
    (specialEffort(route.effort) && (!route.model || route.agent !== 'codex')) ||
    (route.model && !m) ||
    (policy.model && route.model !== policy.model) ||
    (route.effort && !m?.efforts.includes(route.effort)) ||
    (policy.effort && route.effort !== policy.effort)
  )
    return false
  const key = route.account?.key
  if ((policy.pool || p.accounts?.length) && !key) return false
  if (key && !p.accounts?.some((a) => a.key === key && (!requireActive || a.active))) return false
  const selected = chooseAccount({
    provider: p,
    only: key,
    policy,
    model: m || { id: '', label: '', efforts: [], primary: false },
    depth: 1
  })
  if (specialEffort(route.effort))
    return (
      !!selected?.account &&
      selected.left !== null &&
      !!route.account &&
      selected.left - selected.account.reserve >= route.account.estimate.cost
    )
  return !!selected && (selected.left !== null || route.remaining === null)
}

// Avoid measuring a reset, another account, a cached read or parallel work as this run's cost.
export function observe(route: Route, providers: Provider[], now = Date.now()) {
  const choice = route.account,
    w = choice?.window
  if (!choice || !w?.reset || w.reset <= now) return
  const a = providers.find((p) => p.id === route.agent)?.accounts?.find((v) => v.key === choice.key)
  if (!a?.active || a.unavailable || a.held || a.updated <= choice.updated) return
  const after = a.windows.find((v) => v.name === w.name && v.reset === w.reset)
  if (after && w.left > after.left) return w.left - after.left
}
export function rememberCost(
  metric: Metric,
  key: string,
  cost: number,
  window: Window['name'] = 'session'
) {
  if (!Number.isFinite(cost) || cost <= 0 || cost > 100 || !/^[a-f0-9]{24}$/.test(key)) return
  key += '.' + window
  const prev = metric.costs || {}
  const recent = Object.entries(prev)
    .filter(([k]) => k !== key)
    .slice(0, 7)
  metric.costs = { [key]: [...(prev[key] || []).slice(-11), cost], ...Object.fromEntries(recent) }
}
