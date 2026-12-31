import type { Availability } from './availability.ts'
import {
  isReview,
  requestedWork,
  advancedChoice,
  forbidsDelegation,
  forbidsPersistent
} from './intent.ts'
import { effectiveStrategy, standardEfforts, specialEffort, permitsEffort } from './types.ts'
import { adjustment, roleFor } from './insights.ts'
import type { Experience } from './insights.ts'
import { object, list, str, safeId, safeModel, say } from './types.ts'
import type {
  Kind,
  FollowUp,
  Provider,
  Route,
  Model,
  Preferences,
  Metric,
  Lang,
  Mode,
  RecordValue
} from './types.ts'

import { accountsFor, signedOut, supported, windowsOf } from './accounts.ts'
import { canRun, chooseAccount } from './allocation.ts'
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
              .filter(
                (e) =>
                  e === 'none' || standardEfforts.includes(e) || (id === 'codex' && specialEffort(e))
              )
          }
          if (
            id === 'codex' &&
            [m.defaultEffort, m.declaredDefaultEffort].some((e) =>
              specialEffort(str(object(e).value || e, 24))
            )
          )
            model.specialDefault = true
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
const lightModel = (id: string) =>
  /(?:^|[^a-z0-9])(?:mini|flash|haiku|luna|lite|nano|hydrogen|fast)(?:$|[^a-z0-9])/i.test(id)
const tiers = standardEfforts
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
export function kindFor(raw: string): Kind {
  const text = requestedWork(raw)
  // "Fix a typo" and "오타를 고쳐줘" are copy edits, not debugging sessions.
  if (
    /오타|맞춤법|\b(?:typos?|misspelling|spelling)\b/i.test(text) &&
    !/오류|버그|실패|\b(?:crash|bug|error|fails?)\b/i.test(text)
  )
    return 'docs'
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
    requestedWork(s)
  )
}
export function complexity(kind: Kind, goal: string, risk: boolean): number {
  goal = requestedWork(goal)
  if (
    risk ||
    /동시성|아키텍처|근본 원인|메모리 누수|race condition|architectur|deadlock|concurrency/i.test(goal)
  )
    return 4
  if (
    kind === 'debug' ||
    goal.length > 500 ||
    /리팩토링|refactor|다중|통합|across|병렬|여러\s*(?:모듈|패키지)|multiple (?:modules|packages)|monorepo/i.test(
      goal
    )
  )
    return 3
  if (kind === 'docs' || /오타|typo|색상만/i.test(goal)) return 1
  return 2
}
export function plannerKind(goal: string, mode: Mode): Kind {
  const kind = kindFor(goal)
  return mode === 'ask' &&
    isReview(goal) &&
    kind === 'build' &&
    complexity(kind, goal, risky(goal)) === 2
    ? 'analysis'
    : kind
}

// Keep narrow questions small without lowering review, diagnostic or
// multi-file budgets. A short question can still be high impact.
export function compactQuestion(goal: string) {
  if (goal.length > 160 || /[\r\n]/.test(goal) || isReview(goal) || risky(goal)) return false
  if (
    complexity(kindFor(goal), goal, false) > 2 ||
    /설계|장단점|원인|어떻게|심층|자세|상세|분석|성능|구조|유지보수|모든|전체|비교|여러|호출부|architecture|performance|detailed|in.depth|trade.?offs?|compar(?:e|ison)|all files|across|why |how (?:do|can|should)/i.test(
      goal
    )
  )
    return false
  const paths = goal.match(/[\w./-]+\.[a-z0-9]{1,9}\b/gi)
  return (
    (!paths || paths.length <= 1) &&
    /뜻|의미|한\s*줄|요약|오타|맞춤법|라벨|버튼\s*(?:이름|문구)|문구|뭐(?:야|지|예요|죠)|짧게|간단히|\b(?:what (?:is|does|are)|define|meaning|summari[sz]e|in brief|typo|caption|label|briefly)\b/i.test(
      goal
    )
  )
}
export function namedSource(work: string) {
  const files = new Set(
    work.match(/[\w@./-]+\.(?:[cm]?[jt]sx?|rs|go|py|md|vue|css|html|json|java|kt|swift|rb|cs|php)\b/gi)
  )
  return files.size === 1 ? [...files][0] : ''
}
// A short diagnosis alone is not simple. Require a file, an explicit
// single-target restriction and a concrete, testable change. This affects
// allocation only. Keep the original request, checks and launch gates intact.
export function boundedChange(text: string) {
  const work = requestedWork(text)
  if (
    work.length > 360 ||
    risky(work) ||
    isReview(work) ||
    /동시|전체|모든|다중|여러|통합|리팩토|설계|구조|성능|근본|장시간|밤새|심층|정밀|철저|깊[이게]|병렬|최대\s*추론|끝날\s*때까지|완료할\s*때까지|최적화|의존성|취약점|\b(?:all files|multiple|across|parallel|architecture|performance|design|in[- ]depth|deep(?:ly)?|thorough(?:ly)?|exhaustive|concurren\w*|dependencies|refactor\w*|overnight|long[- ]running|work until|xhigh|ultra|persistent|optimization|root cause)\b/i.test(
      work
    )
  )
    return false
  if (
    !namedSource(work) ||
    !/(?:[\w.)가-힣]|\x60)만\s*(?:수정|변경|고쳐|바꿔|건드|교체|편집)|(?:하나|한\s*곳)만|\b(?:only|just (?:the|this|one)|single (?:file|function))\b/i.test(
      work
    )
  )
    return false
  if (/오타|맞춤법|(?:버튼|라벨)\s*문구|\b(?:typos?|spelling|button label)\b/i.test(work))
    return !/오류|실패|성능|원인|\b(?:crash|error|fails?|diagnos\w*)\b/i.test(work)
  return (
    (work.match(/\d[\d,]*/g)?.length || 0) >= 2 &&
    /이상|이하|>=|<=|\b(?:at least|at most|or (?:above|below|more|less|higher|greater)|and (?:above|below)|inclusive)\b/i.test(
      work
    ) &&
    /미만|초과|그\s*외|아니면|그렇지|\b(?:otherwise|else|under|below|above|less than|more than)\b/i.test(
      work
    )
  )
}
export type RouteInput = {
  goal: string
  original?: string
  follow?: FollowUp
  expanded?: boolean
  kind: Kind
  risk: boolean
  policy: Preferences
  lang: Lang
  providers: Provider[]
  stats: Metric[]
  experience?: Experience
  planning?: Mode
  retry?: Route
  avoid?: string
  sticky?: string
  health?: Availability
  affinity?: Route
}
export function routeFor(x: RouteInput): Route | null {
  const { lang, kind } = x
  const p = { ...x.policy, strategy: effectiveStrategy(x.policy) }
  const choices: { score: number; route: Route }[] = []
  const goal = x.original || x.goal
  const bounded =
    !x.retry &&
    !x.risk &&
    !x.expanded &&
    !p.effort &&
    (x.follow ? x.follow.bounded === true : boundedChange(goal))
  let raw = complexity(kind, x.goal, x.risk)
  // An ordinary read-only review benefits from a strong model at high effort.
  // Reserve the next tier for risky, multi-module or explicitly deep reviews.
  const review = x.planning === 'ask' && isReview(x.goal)
  const deep =
    review &&
    /심층|전수|정밀|깊이|깊게|철저|최대\s*추론|상세.{0,6}(?:검토|분석)|\b(?:deep(?:ly)?|exhaustive|in[- ]depth|thorough(?:ly)?|xhigh|max(?:imum)? effort)\b/i.test(
      requestedWork(x.goal)
    )
  const ordinaryReview =
    review && !deep && raw <= 2 && !/설계|의존성|분산|design|dependencies|distributed/i.test(x.goal)
  if (deep) raw = Math.max(raw, 3)
  if (x.planning && raw === 2) {
    if (
      review ||
      /코드\s*(검토|리뷰)|개선.{0,10}보완|설계|code review|trade.?offs?|system design/i.test(x.goal)
    )
      raw = 3
    else if (x.planning === 'ask' && compactQuestion(x.goal)) raw = 1
  }
  if (bounded && raw < 4 && !review) raw = 1
  const prev = tiers.indexOf(x.retry?.effort || '')
  const target = Math.min(
    ordinaryReview ? 3 : 4,
    Math.max(
      x.risk ? 3 : 1,
      raw + (p.strategy === 'quality' ? 1 : p.strategy === 'economy' ? -1 : 0),
      x.retry ? prev + 1 : 0
    )
  )
  // A generated step title can inform standard depth but cannot authorize
  // delegation or long-running work. Rely on the original request.
  const advanced =
    x.planning || x.retry || p.effort
      ? ''
      : advancedChoice(goal, p, complexity(kindFor(goal), goal, x.risk), x.risk)
  if (
    !permitsEffort(p, p.effort) ||
    (p.effort === 'ultra' && forbidsDelegation(x.goal)) ||
    (p.effort === 'persistent' && forbidsPersistent(x.goal))
  )
    return null
  for (const candidate of x.providers) {
    const a = x.health ? x.health.admit(candidate) : candidate
    if (!a) continue
    if (p.blocked.includes(a.id) || (p.agent && p.agent !== a.id)) continue
    if (x.planning && (!supported(a.id) || !a.accounts?.length || !a.models.length)) continue
    // A provider without a catalog may only run its own defaults after an explicit review.
    const ms: Model[] = a.models.length ? a.models : [{ id: '', label: '', efforts: [], primary: false }]
    const candidates = ms.flatMap((m) => {
      const ordinary = { m, effort: level(m, target, p.effort) }
      return a.id === 'codex' && advanced && m.efforts.includes(advanced)
        ? [{ m, effort: advanced }, ordinary]
        : [ordinary]
    })
    for (const { m, effort } of candidates) {
      if (p.model && p.model !== m.id) continue
      if (x.planning && /orchestrator/i.test(m.id)) continue
      if (p.effort && !effort) continue
      if (!effort && (m.specialDefault || m.efforts.some(specialEffort) || (a.id === 'codex' && !m.id)))
        continue
      const special = specialEffort(effort)
      if (special && (a.id !== 'codex' || x.planning || !permitsEffort(p, effort))) continue
      const learned = adjustment(
        x.experience || [],
        {
          role: x.planning ? roleFor(x.planning) : 'execute',
          review: x.planning === 'ask' && p.askCode === true && isReview(x.goal),
          kind,
          depth: raw,
          agent: a.id,
          model: m.id,
          effort
        },
        p.strategy
      )
      // The legacy observations contain execution data only. Never mistake
      // an implementation check for a rating of a background reply.
      const history = !x.planning
        ? x.stats.find((s) => s.key === metricKey(kind, a.id, m.id, effort))
        : undefined
      // Older books have no project root, task depth or role. Keep their
      // quota estimates, but use only scoped outcomes for v3 preference.
      const legacy = x.experience === undefined ? history : undefined
      const decision = chooseAccount({
        provider: a,
        model: m,
        policy: p,
        metric: history,
        depth: special ? 4 : target,
        avoid: x.avoid,
        sticky: x.sticky
      })
      if (!decision) continue
      const { left: quota, account, pressure } = decision
      // A planning request is billed immediately, before a user can review the
      // estimate. Never admit a speculative default or spend into the reserve.
      if (
        x.planning &&
        (!m.id || !account || (quota !== null && quota - account.reserve < account.estimate.cost))
      )
        continue
      if (special && (!account || quota == null || quota - account.reserve < account.estimate.cost))
        continue
      const n = m.id.toLowerCase()
      const light = lightModel(n)
      const strong = /opus|astra|pro\b|gpt-\d+(\.\d+)?$|neon|o[134]\b/.test(n)
      let score =
        -pressure -
        (account?.change ? 2 : 0) +
        (quota === null ? -14 : Math.min(12, quota / 6)) +
        (a.primary ? 3 : 0) +
        (m.primary ? 5 : 0) +
        (m.id ? 3 : -22)
      const penalty = x.health?.penalty({ agent: a.id, model: m.id, account }) || 0
      score -= penalty
      if (
        !x.retry &&
        !penalty &&
        x.affinity?.agent === a.id &&
        x.affinity.model === m.id &&
        x.affinity.account?.key === account?.key
      )
        score += 3
      if (special) score += advanced === effort ? 22 : 6
      else if (effort) score += 6 - 2 * Math.abs(tiers.indexOf(effort) - target)
      if (target <= 1) score += light ? 16 : strong ? -8 : 2
      else if (target >= 3) score += strong ? 14 : light ? -13 : 4
      else score += /sonnet|sol|carbon|codex/.test(n) ? 11 : light ? (bounded ? 10 : -2) : 1
      if (bounded && target <= 2 && tiers.indexOf(effort) > 2) score -= 12
      if (kind === 'design' && /gemini|terra/.test(n)) score += 7
      if (kind === 'debug' && a.id === 'codex') score += 4
      if (x.planning && kind === 'docs' && a.id === 'claude') score += 4
      if (n.includes('orchestrator')) score -= 12
      if (quota !== null && quota <= 20) score -= 12
      if (x.retry && x.retry.agent === a.id && x.retry.model === m.id && x.retry.effort === effort)
        score -= 12
      if (learned) score += learned.value
      else if (legacy && legacy.counts >= 3)
        score += Math.min(10, legacy.counts) * ((2 * legacy.passed) / legacy.counts - 1)
      if (!learned && legacy && legacy.counts >= 3 && legacy.duration > 0) {
        const typical = legacy.duration / legacy.counts
        score -= Math.min(p.pool?.strategy === 'performance' ? 12 : 5, typical / 120)
      }
      if (p.pool?.strategy === 'performance' && strong) score += 6
      if (p.pool?.strategy === 'priority' && account)
        score -= Math.min(15, p.pool.members.indexOf(account.key) * 5)
      const why = x.retry
        ? say(lang, '검증 실패 후 재선택', 'Re-routed after a failed check')
        : x.risk
          ? say(lang, '영향이 큰 변경', 'High-impact change')
          : bounded && target <= 2
            ? p.strategy === 'quality'
              ? say(
                  lang,
                  '품질 우선 · 한 파일의 명확한 변경',
                  'Quality first · focused single-file change'
                )
              : say(lang, '한 파일의 명확한 변경', 'Focused single-file change')
            : p.strategy === 'quality'
              ? say(lang, '품질 우선', 'Quality first')
              : target < 2
                ? say(lang, '작은 작업에 맞춘 가벼운 추론', 'Light reasoning for a small task')
                : target >= 3
                  ? say(lang, '복잡한 변경과 진단', 'Complex change or diagnosis')
                  : x.planning
                    ? say(lang, '요청 난이도와 사용량의 균형', 'Balanced depth and quota')
                    : say(lang, '구현 범위와 사용량의 균형', 'Balanced implementation depth')
      choices.push({
        score,
        route: {
          agent: a.id,
          name: a.name,
          depth: raw,
          model: m.id,
          effort,
          remaining: quota,
          ...(account ? { account } : {}),
          reason: [
            special
              ? effort === 'ultra'
                ? say(lang, 'Ultra · 자동 위임 허용', 'Ultra · delegation allowed')
                : say(lang, 'Persistent · 장시간 실행 허용', 'Persistent · extended work allowed')
              : '',
            penalty >= 2 ? say(lang, '최근 장애·응답 속도 반영', 'Recent availability considered') : '',
            p.agent ? say(lang, '지정된 에이전트', 'Pinned agent') : why,
            quota === null
              ? say(lang, '잔여량 미확인', 'Quota unknown')
              : say(lang, `${quota}% 남음`, `${quota}% left`),
            learned
              ? [
                  say(
                    lang,
                    `유사 작업 ${learned.samples}건 반영`,
                    `${learned.samples} similar calls considered`
                  ),
                  learned.qualityN >= 5
                    ? say(
                        lang,
                        (x.planning ? '긍정 평가 ' : '검사 통과 ') +
                          learned.good +
                          '/' +
                          learned.qualityN,
                        learned.good +
                          '/' +
                          learned.qualityN +
                          (x.planning ? ' positive ratings' : ' checks passed')
                      )
                    : '',
                  learned.ms
                    ? say(
                        lang,
                        `중앙값 ${Math.round(learned.ms / 1000)}초`,
                        `Median ${Math.round(learned.ms / 1000)}s`
                      )
                    : '',
                  learned.per
                    ? say(
                        lang,
                        (x.planning ? '응답당 ' : '통과당 ') + learned.per + '토큰',
                        learned.per + (x.planning ? ' tokens/reply' : ' tokens/pass')
                      )
                    : ''
                ]
                  .filter(Boolean)
                  .join(' · ')
              : legacy && legacy.counts >= 3
                ? say(
                    lang,
                    `검증 ${legacy.passed}/${legacy.counts}건 통과`,
                    `${legacy.passed}/${legacy.counts} checks passed`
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

// Execution pins belong to the writer. The planner can be pinned independently,
// but must respect the same opt-outs, project group, policy and account floors.
export function planningPolicy(p: Preferences): Preferences {
  return {
    ...p,
    strategy: effectiveStrategy(p),
    agent: p.planner === 'auto' || p.planner === 'local' ? '' : p.planner,
    model: '',
    effort: '',
    allowUltra: false,
    allowPersistent: false,
    knownOnly: p.planner === 'auto' || !!p.pool || p.knownOnly
  }
}
export function plannerRoute(
  x: Pick<
    RouteInput,
    'goal' | 'lang' | 'providers' | 'policy' | 'stats' | 'experience' | 'health' | 'follow'
  > & {
    mode: Mode
  }
): Route | null {
  if (x.policy.planner === 'local') return null
  return routeFor({
    ...x,
    kind: plannerKind(x.goal, x.mode),
    risk: risky(x.goal),
    policy: planningPolicy(x.policy),
    planning: x.mode
  })
}

// A recheck may spend once on a high standard effort, within the originally
// selected account. It cannot switch logins or delegate to an execution mode.
export function recheckRoute(
  first: Route,
  providers: Provider[],
  p: Preferences,
  lang: Lang,
  health?: Availability,
  now = Date.now()
) {
  if (
    !first.account ||
    first.remaining === null ||
    p.askCode !== true ||
    p.limit < 2 ||
    effectiveStrategy(p) !== 'quality' ||
    p.planner === 'local' ||
    p.blocked.includes(first.agent) ||
    (p.planner !== 'auto' && p.planner !== first.agent)
  )
    return null
  const provider = providers.find((a) => a.id === first.agent)
  const account = provider?.accounts?.find((a) => a.active && a.key === first.account!.key)
  if (
    !provider ||
    !account ||
    account.remaining === null ||
    account.updated <= 0 ||
    account.updated > now + 60000 ||
    now - account.updated > 15 * 60000
  )
    return null
  const models = provider.models.filter(
    (m) =>
      m.efforts.some((e) => /^(?:high|xhigh|max)$/.test(e)) &&
      !lightModel(m.id) &&
      !/orchestrator/i.test(m.id)
  )
  if (!models.length) return null
  const route = plannerRoute({
    mode: 'ask',
    goal: 'Deep code review of an uncertain high-impact condition',
    lang,
    providers: [{ ...provider, accounts: [account], models }],
    policy: { ...p, knownOnly: true },
    stats: [],
    health
  })
  if (
    !route?.account ||
    route.account.change ||
    route.account.key !== first.account.key ||
    !/^(?:high|xhigh|max)$/.test(route.effort) ||
    route.remaining === null ||
    health?.delay(route)
  )
    return null
  // Account telemetry can lag the first answer. Hold both estimates unless
  // the refreshed reading already reflects a larger debit.
  const available = Math.min(route.remaining, first.remaining - first.account.estimate.cost)
  if (available - route.account.reserve < route.account.estimate.cost) return null
  return route
}

// Check the originally chosen route, including this task's forecast, against
// the live login. Re-ranking here could silently change the intended recipient.
export function canPlan(route: Route, providers: Provider[], policy: Preferences) {
  const p = planningPolicy(policy)
  const account = route.account
  const provider = providers.find((v) => v.id === route.agent)
  const model = provider?.models.find((m) => m.id === route.model)
  if (
    !account ||
    specialEffort(route.effort) ||
    !provider ||
    !model ||
    policy.planner === 'local' ||
    !supported(route.agent) ||
    !canRun(route, providers, p, true)
  )
    return false
  const current = chooseAccount({ provider, model, policy: p, depth: 1, only: account.key })
  return (
    !!current?.account &&
    (current.left === null
      ? !p.knownOnly && route.remaining === null
      : current.left - current.account.reserve >= account.estimate.cost)
  )
}
