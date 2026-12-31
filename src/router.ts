import { object, list, str, safeId, safeModel, say } from './types.ts'
import type { Kind, Provider, Route, Model, Preferences, Metric, Lang, RecordValue } from './types.ts'

import { accountsFor, signedOut, supported, windowsOf } from './accounts.ts'
import { chooseAccount } from './allocation.ts'
function allowance(q: RecordValue, now: number) {
  const w = windowsOf(q, now)[0]
  return { remaining: w?.left ?? null, reset: w?.reset ?? null }
}
export function providersFrom(
  installed: unknown,
  models: unknown,
  acct: unknown,
  now = Date.now()
): Provider[] {
  const rates = object(object(acct).rateLimits)
  const rows = list(models).map(object)
  return list(object(installed).agents)
    .map(object)
    .filter((a) => safeId(str(a.id)))
    .slice(0, 40)
    .map((a) => {
      const id = str(a.id)
      const q = object(rates[id])
      const limits = allowance(q, now)
      const catalog = rows.find((row) => row.agent === id)
      const models: Model[] = list(catalog?.models)
        .map(object)
        .filter((m) => safeModel(str(m.id)))
        .slice(0, 200)
        .map((m) => {
          const model: Model = {
            id: str(m.id),
            label: str(m.label, 96) || str(m.id),
            primary: m.isDefault === true,
            efforts: list(m.efforts)
              .map((e) => str(object(e).value || e, 20))
              .filter((e) => /^(none|minimal|low|medium|high|xhigh|max)$/.test(e))
          }
          if (id === 'antigravity' && limits.remaining !== null) {
            const group = /^gemini/i.test(model.id) ? 'gemini-' : '3p-'
            const buckets = list(q.buckets)
              .map(object)
              .filter((b) => str(b.id).startsWith(group))
            if (buckets.length)
              model.remaining = allowance({ session: buckets[0], weekly: buckets[1] }, now).remaining
          }
          return model
        })
      const unavailable = signedOut(q) || (supported(id) && !acct)
      const accounts = accountsFor(id, acct, now)
      return {
        id,
        name: str(a.name, 70) || id,
        primary: a.default === true,
        models,
        ...limits,
        ...(accounts ? { accounts } : {}),
        unavailable
      }
    })
}
const tiers = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
function level(model: Model, target: number, requested: string): string {
  if (requested) return model.efforts.includes(requested) ? requested : ''
  const supported = model.efforts.filter((e) => tiers.indexOf(e) >= 0)
  return (
    supported.sort(
      (a, b) =>
        Math.abs(tiers.indexOf(a) - target) - Math.abs(tiers.indexOf(b) - target) ||
        tiers.indexOf(a) - tiers.indexOf(b)
    )[0] || ''
  )
}
export function kindFor(text: string): Kind {
  if (
    /오류|오작동|복구|버그|실패|재현|고쳐|성능|최적화|\b(debug|bug|perf|performance|regression|fix|crash|fails?|optimi[sz]\w*)\b/i.test(
      text
    )
  )
    return 'debug'
  if (
    /인증|회원가입|로그인|결제|마이그레이션|암호|손실|아키텍처|동시성|아키텍쳐|구조 변경|concurren|architecture|authenticat|payment|migration|race condition/i.test(
      text
    )
  )
    return 'build'
  if (
    /README|문서|번역|맞춤법|주석|\b(docs?|documentation|typos?|translate|changelog|copywriting)\b/i.test(
      text
    )
  )
    return 'docs'
  if (/테스트|검증|\b(test(s|ing)?|coverage|validation|verify)\b/i.test(text)) return 'test'
  if (
    /레이아웃|디자인|화면|모바일|스타일|프론트|대시보드|\b(css|ui|ux|landing page|styles?|visual)\b/i.test(
      text
    )
  )
    return 'design'
  if (/분석|비교|검토|설명|\b(analy[zs]e|assess|compare|inspect|explain)\b/i.test(text))
    return 'analysis'
  return 'build'
}
export function risky(s: string) {
  return /결제|환불|송금|권한|보안|인증|비밀번호|개인정보|삭제|운영\s*(환경|서버|배포)|외부\s*(공개|전송)|초기화|스키마|마이그레이션|데이터\s*이전|로그인|회원가입|배포|푸시|주문\s*취소|\b(payment|payroll|checkout|auth|authentication|login|oauth|pii|security|password|permissions?|secrets?|migrat\w*|delete|drop|remove all|reset|produ[c]tion|publish|deploy\w*|wipe|billing|transfer|push|refund)\b/i.test(
    s
  )
}
export function complexity(kind: Kind, goal: string, risk: boolean): number {
  if (
    risk ||
    /동시성|아키텍처|근본 원인|메모리 누수|race condition|architectur|deadlock|concurrency/i.test(goal)
  )
    return 4
  if (kind === 'debug' || goal.length > 500 || /리팩토링|refactor|다중|통합|across/i.test(goal)) return 3
  if (kind === 'docs' || /오타|typo|색상만/i.test(goal)) return 1
  return 2
}
export type RouteInput = {
  goal: string
  kind: Kind
  risk: boolean
  policy: Preferences
  lang: Lang
  providers: Provider[]
  stats: Metric[]
  retry?: Route
  avoid?: string
  sticky?: string
}
export function routeFor(x: RouteInput): Route | null {
  const { lang, policy: p, kind } = x
  const choices: { score: number; route: Route }[] = []
  const raw = complexity(kind, x.goal, x.risk)
  const prev = tiers.indexOf(x.retry?.effort || '')
  const target = Math.min(
    4,
    Math.max(
      x.risk ? 3 : 1,
      raw + (p.strategy === 'quality' ? 1 : p.strategy === 'economy' ? -1 : 0),
      x.retry ? prev + 1 : 0
    )
  )
  for (const a of x.providers) {
    if (p.blocked.includes(a.id) || (p.agent && p.agent !== a.id)) continue
    // A provider without a catalog may only run its own defaults after an explicit review.
    const ms: Model[] = a.models.length ? a.models : [{ id: '', label: '', efforts: [], primary: false }]
    for (const m of ms) {
      if (p.model && p.model !== m.id) continue
      const effort = level(m, target, p.effort)
      if (p.effort && !effort) continue
      const history = x.stats.find((s) => s.key === metricKey(kind, a.id, m.id, effort))
      const decision = chooseAccount({
        provider: a,
        model: m,
        policy: p,
        metric: history,
        depth: target,
        avoid: x.avoid,
        sticky: x.sticky
      })
      if (!decision) continue
      const { left: quota, account, pressure } = decision
      const n = m.id.toLowerCase()
      const light = /mini|flash|haiku|luna|lite|nano|hydrogen|fast/.test(n)
      const strong = /opus|astra|pro\b|gpt-\d+(\.\d+)?$|neon|o[134]\b/.test(n)
      let score =
        -pressure -
        (account?.change ? 2 : 0) +
        (quota === null ? -14 : Math.min(12, quota / 6)) +
        (a.primary ? 3 : 0) +
        (m.primary ? 5 : 0) +
        (m.id ? 3 : -22)
      if (effort) score += 6 - 2 * Math.abs(tiers.indexOf(effort) - target)
      if (target <= 1) score += light ? 16 : strong ? -8 : 2
      else if (target >= 3) score += strong ? 14 : light ? -13 : 4
      else score += /sonnet|sol|carbon|codex/.test(n) ? 11 : light ? -2 : 1
      if (kind === 'design' && /gemini|terra/.test(n)) score += 7
      if (kind === 'debug' && a.id === 'codex') score += 4
      if (n.includes('orchestrator')) score -= 12
      if (quota !== null && quota <= 20) score -= 12
      if (x.retry && x.retry.agent === a.id && x.retry.model === m.id && x.retry.effort === effort)
        score -= 12
      if (history && history.counts >= 3)
        score += Math.min(10, history.counts) * ((2 * history.passed) / history.counts - 1)
      if (history && history.counts >= 3 && history.duration > 0) {
        const typical = history.duration / history.counts
        score -= Math.min(p.pool?.strategy === 'performance' ? 12 : 5, typical / 120)
      }
      if (p.pool?.strategy === 'performance' && strong) score += 6
      if (p.pool?.strategy === 'priority' && account)
        score -= Math.min(15, p.pool.members.indexOf(account.key) * 5)
      const why = x.retry
        ? say(lang, '검증 실패 후 재선택', 'Re-routed after a failed check')
        : x.risk
          ? say(lang, '영향이 큰 변경', 'High-impact change')
          : target < 2
            ? say(lang, '작은 작업에 맞춘 가벼운 추론', 'Light reasoning for a small task')
            : target >= 3
              ? say(lang, '복잡한 변경과 진단', 'Complex change or diagnosis')
              : say(lang, '구현 범위와 사용량의 균형', 'Balanced implementation depth')
      choices.push({
        score,
        route: {
          agent: a.id,
          name: a.name,
          model: m.id,
          effort,
          remaining: quota,
          ...(account ? { account } : {}),
          reason: [
            p.agent ? say(lang, '지정된 에이전트', 'Pinned agent') : why,
            quota === null
              ? say(lang, '잔여량 미확인', 'Quota unknown')
              : say(lang, `${quota}% 남음`, `${quota}% left`),
            history && history.counts >= 3
              ? say(
                  lang,
                  `검증 ${history.passed}/${history.counts}건 통과`,
                  `${history.passed}/${history.counts} checks passed`
                )
              : ''
          ]
            .filter(Boolean)
            .join(' · ')
        }
      })
    }
  }
  return choices.sort((a, b) => b.score - a.score)[0]?.route || null
}
export function metricKey(kind: Kind, agent: string, model: string, effort: string) {
  return [kind, agent, model, effort].join('|')
}
export function decideHelper(p: Preferences, providers: Provider[], available: string[]): string {
  // System CLI logins cannot be bound to a project pool.
  if (p.planner === 'local' || p.pool) return ''
  const rank = ['codex', 'claude', 'antigravity']
  if (p.planner !== 'auto') rank.splice(0, rank.length, p.planner)
  return (
    rank
      .filter((id) => {
        const agent = providers.find((a) => a.id === id)
        return (
          available.includes(id) &&
          !!agent &&
          !agent.unavailable &&
          !p.blocked.includes(id) &&
          (agent.remaining === null ? !p.knownOnly && p.planner === id : agent.remaining > p.reserve)
        )
      })
      .sort(
        (l, r) =>
          (providers.find((a) => a.id === r)?.remaining || 0) -
          (providers.find((a) => a.id === l)?.remaining || 0)
      )[0] || ''
  )
}
