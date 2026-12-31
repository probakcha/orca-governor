export type Lang = 'ko' | 'en'
export type Kind = 'build' | 'debug' | 'design' | 'docs' | 'test' | 'analysis'
export type Planner = 'auto' | 'local' | 'codex' | 'claude' | 'antigravity'
export type Policy = 'economy' | 'balanced' | 'quality'
export type Check = 'diff' | 'node' | 'npm' | 'cargo' | 'go' | 'pytest' | 'orca'
export type Mode = 'ask' | 'enhance' | 'plan' | 'auto'
export type Allocation =
  | 'auto'
  | 'economy'
  | 'balanced'
  | 'performance'
  | 'priority'
  | 'reserve'
  | 'custom'
export type Rule = 'order' | 'reset' | 'weekly' | 'remaining' | 'session' | 'active'
export type Pool = {
  id: string
  name: string
  members: string[]
  strategy: Allocation
  switching: boolean
  floors: Record<string, number>
  rules: Rule[]
}
export type Groups = { selected: string; pools: Pool[]; revision: string }
export type Window = { name: 'session' | 'weekly' | 'monthly'; left: number; reset: number | null }
export type Account = {
  key: string
  label: string
  active: boolean
  system: boolean
  canSwitch: boolean
  unavailable: boolean
  duplicate: boolean
  remaining: number | null
  reset: number | null
  updated: number
  windows: Window[]
  held?: number
}
export type Estimate = { cost: number; samples: number; seconds: number | null }
export type Choice = {
  key: string
  label: string
  change: boolean
  reserve: number
  window?: Window
  updated: number
  estimate: Estimate
}
export type Preferences = {
  strategy: Policy
  planner: Planner
  reserve: number
  limit: number
  check: Check
  agent: string
  model: string
  effort: string
  blocked: string[]
  knownOnly: boolean
  verifyFirst: boolean
  autoCheck?: boolean
  askCode?: boolean
  planCode?: boolean
  allowUltra?: boolean
  allowPersistent?: boolean
  pool?: Pool
  groupRevision?: string
}
export type Provider = {
  id: string
  name: string
  primary: boolean
  unavailable: boolean
  remaining: number | null
  reset: number | null
  models: Model[]
  accounts?: Account[]
  unavailableForSwitch?: boolean
}
export type Model = {
  specialDefault?: boolean
  id: string
  label: string
  primary: boolean
  efforts: string[]
  remaining?: number | null
}
export type Source = {
  id: string
  label: string
  branch: string
  path: string
  project: string | null
  selector: string
}
export type Context = {
  /** Only workspace-relative paths are safe to include in a preview or checkpoint. */
  root?: string
  choices?: string[]
  tools?: string[]
  governorVersion?: string
  stack: string[]
  hints: string[]
  paths: string[]
  checks: Check[]
  git: boolean
  revision: string
  dirty: string[]
  overlap: string[]
  concurrent: number
  incomplete: boolean
  inventoryLimited?: boolean
  dirtyStamp?: string
}
export type Piece = { title: string; kind: Kind; work: string; tests: string[]; files: string[] }
export type Material = {
  level: 'metadata' | 'brief' | 'focused' | 'deep'
  sources: {
    path: string
    start: number
    end: number
    purpose: 'rule' | 'source' | 'test' | 'change'
  }[]
  digest: string
}
export type Lead = {
  title: string
  grounded: boolean
  highRisk: boolean
  refs: { path: string; line: number; digest: string; fileDigest?: string }[]
}
export type FollowUp = {
  flow: string
  from: 'ask' | 'repair'
  localOrigin?: true
  bounded?: true
  readOnly: boolean
  leads: Lead[]
}
export type Plan = {
  followUp?: FollowUp
  material?: Material
  corrections?: string[]
  goal: string
  brief: string
  question: string
  acceptance: string[]
  pieces: Piece[]
  risk: boolean
  source: string
  plannerRoute?: Route
  background?: boolean
  traceId?: string
  measuredTokens?: number
  localCheck?: boolean
  reused?: boolean
  note: string
  answer: string
}
export type Route = {
  agent: string
  name: string
  model: string
  effort: string
  remaining: number | null
  reason: string
  depth?: number
  account?: Choice
  rerouted?: 'limit' | 'retry' | 'refresh' | 'health' | 'next'
  prior?: string
}
export type Metric = {
  key: string
  counts: number
  passed: number
  duration: number
  times?: number[]
  costs?: Record<string, number[]>
}
export type Task = Piece & { route: Route | null }
export type Preview = {
  branch?: string
  key: string
  mode: Mode
  lang: Lang
  plan: Plan
  tasks: Task[]
  policy: Preferences
  context: Context
  blocks: string[]
  reviews: string[]
  workspace: string
  created: number
}
export type Evidence = { name: string; ok: boolean; info: string }
export type EventItem = { at: number; text: string }
export type StepResult = {
  dispatch?: string
  checkMs?: number
  number: number
  outcome: string
  summary: string
  claims: string[]
  evidence: Evidence[]
  route: Route
  elapsed: number
  decisions?: string[]
  next?: string
  observed?: number
}
export type Checkpoint = {
  root?: string
  branch: string
  revision: string
  dirty: string[]
  stamp: string
  at: number
  next: number
  retry: boolean
}
export type Phase =
  | 'launching'
  | 'running'
  | 'checking'
  | 'waiting'
  | 'paused'
  | 'review'
  | 'passed'
  | 'failed'
  | 'unknown'
  | 'stopped'
export type Revision = {
  step: number
  after: number
  kind: 'repair' | 'verify' | 'continue' | 'handoff'
  reason: string
  focus: string[]
  checks: string[]
  guidance: string
}
export type Run = {
  revisions?: Revision[]
  id: string
  preview: Preview
  index: number
  phase: Phase
  launches: number
  start: number
  stepAt: number
  changed: number
  session: string
  handle: string
  status: string
  events: EventItem[]
  results: StepResult[]
  signatures: string[]
  pause: boolean
  busyAt: number
  activity: string
  lastSignal: string
  baseline: string[]
  route: Route
  misses: number
  checkpoint?: Checkpoint
  branch?: string
  switched?: number
  lastDispatch?: string
  sentDispatch?: string
  limitHandoffs?: number[]
  recovery?: 'checkpoint' | 'session'
}
export type History = { title: string; phase: Phase; when: number; count: number; agent: string }
export type Book = {
  damage?: { id: string; saved: boolean; hasRun: boolean }
  run: Run | null
  preview: Preview | null
  stats: Metric[]
  history: History[]
}
export type Snapshot = {
  workspace: Omit<Source, 'path' | 'selector' | 'project'>
  context: Context
  providers: Provider[]
  cli: boolean
  book: Book
}
export type RecordValue = Record<string, unknown>
export function object(x: unknown): RecordValue {
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as RecordValue) : {}
}
export function list(x: unknown): unknown[] {
  return Array.isArray(x) ? x : []
}
export function str(x: unknown, limit = 500): string {
  return typeof x === 'string'
    ? x
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
        .trim()
        .slice(0, limit)
    : ''
}
export function lines(x: unknown, max = 6, width = 180): string[] {
  return [
    ...new Set(
      list(x)
        .map((s) => str(s, width))
        .filter(Boolean)
    )
  ].slice(0, max)
}
export function say(lang: Lang, ko: string, en: string) {
  return lang === 'ko' ? ko : en
}
export const active = (phase: Phase) => ['launching', 'running', 'checking', 'waiting'].includes(phase)
export const initialBook = (): Book => ({ run: null, preview: null, stats: [], history: [] })
export const checkNames: Record<Check, string> = {
  diff: 'git diff --check',
  node: 'node --test',
  npm: 'npm test',
  cargo: 'cargo test',
  go: 'go test ./...',
  pytest: 'python -m pytest -q',
  orca: 'orca plugin test .'
}
export const safeId = (x: string) => /^[a-z][a-z0-9_.-]{0,58}$/i.test(x)
export const safeModel = (x: string) => /^[a-z0-9][a-z0-9._:/+@-]{0,180}$/i.test(x)
export const safeFile = (s: string) =>
  /^[\p{L}\p{N} _@./()+-]{1,180}$/u.test(s) &&
  !s.startsWith('/') &&
  !s
    .split('/')
    .some(
      (p) =>
        !p ||
        p === '..' ||
        p.startsWith('.') ||
        /^(secrets?|credentials?|id_rsa|token|auth\.json|.*\.(pem|key|pfx|env))$/i.test(p)
    )
export const standardEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const specialEffort = (value: string) => value === 'ultra' || value === 'persistent'
export const knownEffort = (value: string) => standardEfforts.includes(value) || specialEffort(value)
export function permitsEffort(p: Preferences, value: string) {
  if (value === 'ultra') return p.allowUltra === true
  if (value === 'persistent') return p.allowPersistent === true
  return value === '' || standardEfforts.includes(value)
}
// Treat either explicit execution permission as a quality preference, even
// for v4 settings and callers that passed a policy directly to the router.
export function effectiveStrategy(
  p: Pick<Preferences, 'strategy' | 'allowUltra' | 'allowPersistent'>
): Policy {
  return p.allowUltra === true || p.allowPersistent === true ? 'quality' : p.strategy
}
export function preferences(input: unknown): Preferences {
  const d = object(input)
  const clamp = (x: unknown, min: number, max: number, base: number) =>
    Number.isInteger(x) ? Math.min(max, Math.max(min, Number(x))) : base
  const agent = str(d.agent, 64),
    model = str(d.model, 190)
  return {
    strategy: effectiveStrategy({
      strategy: d.strategy === 'economy' || d.strategy === 'quality' ? d.strategy : 'balanced',
      allowUltra: d.allowUltra === true,
      allowPersistent: d.allowPersistent === true
    }),
    planner: ['auto', 'local', 'codex', 'claude', 'antigravity'].includes(String(d.planner))
      ? (d.planner as Planner)
      : 'auto',
    reserve: clamp(d.reserve, 0, 95, 10),
    limit: clamp(d.limit, 1, 6, 3),
    check:
      typeof d.check === 'string' && Object.hasOwn(checkNames, d.check) ? (d.check as Check) : 'diff',
    agent: safeId(agent) ? agent : '',
    model: safeId(agent) && safeModel(model) ? model : '',
    effort: knownEffort(str(d.effort)) ? str(d.effort) : '',
    blocked: lines(d.blocked, 50, 64).filter(safeId),
    knownOnly: d.knownOnly === true,
    autoCheck: d.autoCheck === true,
    askCode: d.askCode !== false,
    planCode: d.planCode === true,
    allowUltra: d.allowUltra === true,
    allowPersistent: d.allowPersistent === true,
    verifyFirst:
      d.verifyFirst === true &&
      typeof d.check === 'string' &&
      d.check !== 'diff' &&
      Object.hasOwn(checkNames, d.check)
  }
}
