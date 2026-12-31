import { createHash } from 'node:crypto'
import { list, object, str, lines } from './types.ts'
import type { Account, Allocation, Groups, Pool, RecordValue, Rule, Window } from './types.ts'

export const managed = (id: string) => id === 'codex' || id === 'claude'
export const supported = (id: string) => managed(id) || id === 'antigravity'
const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24)
const keyPattern = /^[0-9a-f]{24}$/
const strategies: Allocation[] = [
  'auto',
  'balanced',
  'economy',
  'performance',
  'priority',
  'reserve',
  'custom'
]
const rules: Rule[] = ['active', 'order', 'reset', 'weekly', 'remaining', 'session']
const validId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,149}$/.test(id)

// The worker owns consent. Only masked labels and opaque keys reach the panel.
// A different identity in a previously allowed slot must produce a different key.
function identity(id: string, a: RecordValue) {
  const email = str(a.email, 320).toLowerCase()
  if (id === 'codex')
    return [str(a.providerAccountId) || email, str(a.workspaceAccountId) || str(a.workspaceLabel)]
  if (id === 'claude') return [email, str(a.organizationUuid)]
  return [str(a.subject) || email, '']
}
export function roster(id: string, data: unknown) {
  const p = object(data)
  if (!supported(id) || !Array.isArray(p.accounts)) return []
  const rt = object(p.activeAccountIdsByRuntime)
  const selected = Object.hasOwn(rt, 'host') ? rt.host : p.activeAccountId
  const live = str(selected) || (selected === null && managed(id) ? 'system' : '')
  const sys: RecordValue =
    id === 'codex'
      ? object(p.systemDefault)
      : { email: p.systemDefaultEmail, organizationUuid: p.systemDefaultOrganizationUuid }
  const raw = list(p.accounts)
    .map(object)
    .filter((a) => {
      const scope = str(a.managedHomeRuntime || a.managedAuthRuntime)
      return (!scope || scope === 'host') && !a.wslDistro && validId(str(a.id)) && a.id !== 'system'
    })
  if (managed(id) && (live === 'system' || sys.hasAuth === true || str(sys.email)))
    raw.push({ ...sys, id: 'system' })
  const entries = raw.map((a) => {
    const code = str(a.id)
    const who = identity(id, a)
    const email = str(a.email, 320).toLowerCase()
    const key = digest(JSON.stringify([id, code, who, email]))
    const hint = email ? Array.from(email.split('@')[0]).slice(0, 2).join('') + '••' : ''
    const system = code === 'system'
    const label = [system ? 'System' : '', hint, '#' + key.slice(0, 4).toUpperCase()]
      .filter(Boolean)
      .join(' ')
    // Prefer the live record when a saved sign-in and System point at one membership.
    const membership =
      id === 'codex' && str(a.providerAccountId)
        ? str(a.providerAccountId) + '|' + email
        : JSON.stringify(who)
    return { code, key, label, system, active: code === live, identified: !!who[0], membership }
  })
  const seen = new Set<string>()
  return entries
    .sort((a, b) => Number(b.active) - Number(a.active))
    .map((a) => {
      const duplicate = a.identified && seen.has(a.membership)
      seen.add(a.membership)
      return { ...a, duplicate }
    })
}

export function windowsOf(q: RecordValue, now: number): Window[] {
  const updated = Number(q.updatedAt)
  if (
    (updated && (now - updated > 45 * 60000 || updated > now + 120000)) ||
    q.error ||
    (str(q.status) &&
      !['ok', 'ready', 'available', 'success', 'limited', 'exhausted', 'rate_limited'].includes(
        str(q.status)
      ))
  )
    return []
  const buckets: Window[] = []
  for (const name of ['session', 'weekly', 'monthly'] as const) {
    const w = object(q[name])
    if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent) || w.usedPercent < 0)
      continue
    if (w.resetsAt && !(Number(w.resetsAt) > now && Number.isFinite(Number(w.resetsAt)))) continue
    buckets.push({
      name,
      left: Math.max(0, Math.floor(100 - w.usedPercent)),
      reset: Number(w.resetsAt) || null
    })
  }
  return buckets.sort((a, b) => a.left - b.left)
}
export function signedOut(q: RecordValue) {
  return /signed.out|unauthenticated|no.credentials|not.signed.in|disabled|revoked|forbidden/.test(
    (str(q.status) + ' ' + str(object(q.usageMetadata).failureKind)).toLowerCase()
  )
}
export function accountsFor(id: string, snapshot: unknown, now = Date.now()): Account[] | undefined {
  const root = object(snapshot),
    rates = object(root.rateLimits)
  if (!supported(id) || !Array.isArray(object(root[id]).accounts)) return undefined
  const other = list(
    rates[
      id === 'codex'
        ? 'inactiveCodexAccounts'
        : id === 'claude'
          ? 'inactiveClaudeAccounts'
          : 'antigravityAccounts'
    ]
  ).map(object)
  const scope = str(object(rates[id + 'Target']).runtime)
  return roster(id, root[id]).map((a) => {
    const row = other.find((v) => v.accountId === (a.system ? id + '-system-default' : a.code))
    const q = object(a.active ? rates[id] : row?.rateLimits)
    const read = object(object(q.usageMetadata).readingAccount)
    const updated = Number(q.updatedAt || row?.updatedAt) || 0
    const anti = object(root.antigravity)
    const staleIdentity =
      (a.active &&
        id === 'antigravity' &&
        (anti.chatAgySignedOut === true ||
          (anti.restoresSelectionAtLaunch === true &&
            !!anti.selectedAccountId &&
            anti.selectedAccountId !== a.code))) ||
      (!!scope && scope !== 'host') ||
      (!!read.runtime && read.runtime !== 'host') ||
      (Object.hasOwn(read, 'accountId') && (read.accountId ?? 'system') !== a.code) ||
      (!!q.provider && q.provider !== id)
    const windows =
      staleIdentity || !updated || row?.isFetching ? [] : windowsOf({ ...q, updatedAt: updated }, now)
    return {
      key: a.key,
      label: a.label,
      system: a.system,
      active: a.active,
      duplicate: a.duplicate,
      canSwitch: managed(id) && a.identified && !a.duplicate && !staleIdentity,
      unavailable: signedOut(q) || staleIdentity || a.duplicate || (!a.identified && !a.active),
      remaining: windows[0]?.left ?? null,
      reset: windows[0]?.reset ?? null,
      windows,
      updated
    }
  })
}

export const blankGroups = (): Groups => ({ selected: '', pools: [], revision: '' })
export function normalizeGroups(input: unknown): Groups {
  if (input == null) return blankGroups()
  const o = object(input)
  if (!Array.isArray(o.pools) || o.pools.length > 12 || typeof o.selected !== 'string')
    throw Error('INVALID_POOL')
  const ids = new Set<string>()
  const pools: Pool[] = o.pools.map((x) => {
    const row = object(x)
    const id = str(row.id, 65),
      name = str(row.name, 40).replace(/[\r\n\t]/g, ' ')
    const members = lines(row.members, 64, 32)
    if (
      !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
      ids.has(id) ||
      !name ||
      !members.length ||
      members.length !== list(row.members).length ||
      members.some((k) => !keyPattern.test(k))
    )
      throw Error('INVALID_POOL')
    ids.add(id)
    const floors: Record<string, number> = {}
    for (const key of members) {
      const n = object(row.floors)[key]
      if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 95) floors[key] = n
    }
    const custom = lines(row.rules, 6, 16).filter((v): v is Rule => rules.includes(v as Rule))
    return {
      id,
      name,
      members,
      floors,
      switching: row.switching === true,
      strategy: strategies.find((v) => v === row.strategy) || 'auto',
      rules: custom.length ? custom : ['reset', 'remaining', 'order']
    }
  })
  if (o.selected && !ids.has(o.selected)) throw Error('INVALID_POOL')
  return { selected: o.selected, pools, revision: str(o.revision, 64) }
}
export function selection(g: Groups) {
  return g.pools.find((a) => a.id === g.selected)
}
export function groupKey(project: string) {
  return 'pools.' + digest(project)
}
