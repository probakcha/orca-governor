import { createHash } from 'node:crypto'
import { active, object, safeId, safeModel, str, knownEffort } from './types.ts'
import type { Kind, Mode, Route, Run } from './types.ts'
import type { ReviewStats } from './findings.ts'
import type { Usage } from './meter.ts'

export type Stage = Mode | 'execute' | 'insight'
export type Outcome =
  | 'answered'
  | 'verified'
  | 'check_failed'
  | 'reported'
  | 'blocked'
  | 'limited'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'unconfirmed'
  | 'environment'
export type Activity = {
  id: string
  goal: string
  area: string
  topic: string
  alias?: string
  stage: Stage
  kind: Kind
  depth: number
  at: number
  ms: number
  agent: string
  model: string
  effort: string
  account?: string
  prior?: string
  rerouted?: Route['rerouted']
  outcome: Outcome
  usage?: Usage
  reviewRequest?: true
  review?: ReviewStats
  verification?: boolean
  feedback?: 1 | -1
  step?: number
  attempt?: number
  run?: string
  observed?: number
  checkMs?: number
  adopted?: boolean
  reused?: number
}
export type Ledger = { rows: Activity[]; trimmed?: boolean }
const stages: Stage[] = ['ask', 'plan', 'auto', 'enhance', 'execute', 'insight']
export const kinds: Kind[] = ['build', 'debug', 'test', 'design', 'docs', 'analysis']
export const outcomes: Outcome[] = [
  'answered',
  'verified',
  'check_failed',
  'reported',
  'blocked',
  'limited',
  'failed',
  'timeout',
  'cancelled',
  'unconfirmed',
  'environment'
]
export const areaKey = (root?: string) =>
  createHash('sha256')
    .update(root || '.')
    .digest('hex')
    .slice(0, 12)
const topics: [string, RegExp][] = [
  ['governor', /governor|거버너/i],
  ['signin', /로그인|인증|로그아웃|login|oauth|authenticat/i],
  ['search', /검색|조회|search|filter/i],
  ['billing', /결제|정산|가격|payment|billing/i],
  ['export', /엑셀|내보내|다운로드|export|excel|csv/i],
  ['database', /데이터베이스|쿼리|마이그레이션|database|sql|migration/i],
  ['tests', /테스트|검증|test|coverage/i],
  ['review', /검토|리뷰|개선|보완|리팩토링|review|refactor/i],
  ['speed', /성능|느려|시간 초과|지연|timeout|latency|performance/i],
  ['ui', /화면|버튼|디자인|모바일|layout|\bui\b|css/i],
  ['docs', /문서|번역|오타|요약|translate|summary|readme/i],
  ['bug', /오류|버그|실패|고쳐|bug|fix|error/i],
  ['api', /\bapi\b|서버|백엔드|backend/i],
  ['files', /파일|폴더|file|folder/i]
]
// A title made only of known topics distinguishes related requests without
// copying any fragment of a prompt, file name, account or URL.
export function topicFor(goal: string) {
  const visible = goal.replace(/\S+@\S+|https?:\/\/\S+/gi, ' ')
  return (
    topics
      .filter(([, match]) => match.test(visible))
      .slice(0, 3)
      .map(([key]) => key)
      .join('+') || 'general'
  )
}
export function label(input: unknown) {
  const value = str(input, 60).replace(/\s+/g, ' ')
  if (
    /@|https?:\/\/|(?:[a-z]:)?[\\\/]|\b(?:token|password|secret|bearer|api[_-]?key)\b|(?:sk-|github_pat_|gh[pousr]_|xox[baprs]-|AKIA)\w{4,}|[a-z0-9_=-]{28,}/i.test(
      value
    )
  )
    throw Error('PRIVATE_LABEL')
  return value
}
export function who(route: Route) {
  const account = route.account?.key
  return {
    agent: route.agent,
    model: route.model,
    effort: route.effort,
    depth: route.depth || 2,
    ...(route.rerouted ? { rerouted: route.rerouted, prior: str(route.prior, 280) } : {}),
    ...(account && /^[0-9a-f]{24}$/.test(account) ? { account: account.slice(0, 4).toUpperCase() } : {})
  }
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
function reviewSummary(input: unknown): ReviewStats | undefined {
  const r = object(input)
  const { proposed, grounded, hypotheses, invalid, countered } = r
  if (
    ![proposed, grounded, hypotheses, invalid, countered].every(
      (v) => Number.isInteger(v) && Number(v) >= 0 && Number(v) <= 3
    ) ||
    proposed !== Number(grounded) + Number(hypotheses) + Number(invalid) + Number(countered)
  )
    return
  return {
    proposed: Number(proposed),
    grounded: Number(grounded),
    hypotheses: Number(hypotheses),
    invalid: Number(invalid),
    countered: Number(countered),
    format: r.format === true,
    rechecked: r.rechecked === true,
    changed: r.changed === true
  }
}
export function readLedger(value: unknown): Ledger {
  const v = object(value)
  if (!Array.isArray(v.rows)) return { rows: [] }
  const seen = new Set<string>()
  const rows = v.rows.filter((a): a is Activity => {
    if (
      !a ||
      !uuid.test(a.id) ||
      !uuid.test(a.goal) ||
      seen.has(a.id) ||
      !stages.includes(a.stage) ||
      !kinds.includes(a.kind) ||
      !outcomes.includes(a.outcome) ||
      !Number.isSafeInteger(a.at) ||
      a.at <= 0 ||
      !Number.isSafeInteger(a.ms) ||
      a.ms < 0 ||
      !Number.isInteger(a.depth) ||
      a.depth < 1 ||
      a.depth > 4 ||
      typeof a.model !== 'string' ||
      (a.model && !safeModel(a.model)) ||
      !safeId(a.agent) ||
      typeof a.effort !== 'string' ||
      (a.effort !== '' && a.effort !== 'none' && !knownEffort(a.effort))
    )
      return false
    seen.add(a.id)
    return true
  })
  return {
    rows: rows.map((r) => {
      if (!r.review && !r.verification && r.reviewRequest === undefined) return r
      const next = { ...r }
      if (r.stage !== 'ask' || r.verification || r.reviewRequest !== true) delete next.reviewRequest
      if (next.stage === 'ask' && next.verification === true && next.id !== next.goal) {
        delete next.feedback
        delete next.review
      } else {
        delete next.verification
        if (next.stage === 'ask') next.review = reviewSummary(next.review)
        else delete next.review
      }
      return next
    }),
    trimmed: v.trimmed === true
  }
}

export const ledgerKey = (workspace: string) => 'insights.1.' + workspace
// Bound the value below Orca's per-key limit. Drop whole goals together, so
// an older retry is never left behind without its original attempt.
export function compact(book: Ledger, size = 216 * 1024, count = 400): Ledger {
  const rows = [...book.rows].sort((a, b) => b.at - a.at)
  const grouped = new Map<string, Activity[]>()
  for (const a of rows) {
    const group = grouped.get(a.goal) || []
    group.push(a)
    grouped.set(a.goal, group)
  }
  const keep: Activity[] = []
  let bytes = 64
  for (const group of grouped.values()) {
    bytes += Buffer.byteLength(JSON.stringify(group), 'utf8') + 1
    if (bytes > size || keep.length + group.length > count) break
    keep.push(...group)
  }
  return { rows: keep, trimmed: !!book.trimmed || keep.length < rows.length }
}
export function putActivity(book: Ledger, row: Activity) {
  const existing = book.rows.find((r) => r.id === row.id)
  if (existing) {
    if (row.stage !== 'execute' || existing.goal !== row.goal) return false
    const old = JSON.stringify(existing)
    // A later checkpoint carries execution facts, never a replacement for
    // an already reconciled receipt or an annotation from the user.
    Object.assign(existing, row, {
      usage: existing.usage ?? row.usage,
      alias: existing.alias ?? row.alias,
      feedback: existing.feedback ?? row.feedback
    })
    return old !== JSON.stringify(existing)
  }
  const alias = book.rows.find((r) => r.goal === row.goal && r.alias)?.alias
  if (alias) row.alias = alias
  book.rows.unshift(row)
  return true
}

// Called after the durable execution checkpoint. No row is emitted for local
// checks before launch, a denied account switch, or a job never dispatched.
export function executionActivity(run: Run): Activity | undefined {
  if (!run.lastDispatch || run.sentDispatch !== run.lastDispatch) return
  const result = run.results.find((r) => r.dispatch === run.lastDispatch)
  // A gate can pause the next step before a new dispatch exists.
  const number = result?.number ?? run.index + 1
  const p = run.preview,
    step = p.tasks?.[number - 1]
  if (!step) return
  if (!result && active(run.phase)) return
  let outcome: Outcome = 'unconfirmed'
  if (result) {
    const tests = result.evidence.filter((e) => e.name !== 'git diff --check')
    const setup = tests.some(
      (e) =>
        !e.ok &&
        /TIMEOUT|CLI_UNAVAILABLE|NO_TESTS_FOUND|NO_LONGER_AVAILABLE|START_FAILED|ENOENT|command not found/.test(
          e.info
        )
    )
    if (result.outcome === 'blocked' || result.outcome === 'limited') outcome = result.outcome
    else if (setup) outcome = 'environment'
    else if (tests.some((e) => !e.ok)) outcome = 'check_failed'
    else if (result.outcome === 'done' && result.claims.length) {
      outcome =
        tests.length && result.evidence.every((e) => e.ok) && p.policy.check !== 'diff'
          ? 'verified'
          : 'reported'
    } else if (result.outcome === 'failed') outcome = 'failed'
  } else if (run.phase === 'stopped') outcome = 'cancelled'
  const attempt =
    run.results.filter((r) => r.number === number && r.dispatch !== run.lastDispatch).length + 1
  return {
    id: run.lastDispatch,
    goal: p.plan.followUp?.flow || p.plan.traceId || run.id,
    run: run.id,
    area: areaKey(p.context.root),
    topic: topicFor(p.plan.goal),
    stage: 'execute',
    kind: step.kind,
    step: number,
    attempt,
    at: run.stepAt,
    ms: Math.max(0, result?.elapsed ?? run.changed - run.stepAt),
    ...who(result?.route || run.route),
    outcome,
    ...(result?.observed ? { observed: result.observed } : {}),
    ...(result?.checkMs != null ? { checkMs: result.checkMs } : {})
  }
}
