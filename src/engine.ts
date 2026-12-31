import type { Experience } from './insights.ts'
import { randomUUID } from 'node:crypto'
import { effectiveStrategy, active, object, list, str, say } from './types.ts'
import type { Context, Preview, Book, Run, Phase, Evidence, Provider, Route, Source } from './types.ts'
import { adjustPlan, changedRoute } from './adapt.ts'
import { contradictions, forbidsDelegation, forbidsPersistent } from './intent.ts'
import { expandedScope, parseResult, taskPrompt } from './planning.ts'
import { routeFor, metricKey } from './router.ts'
import { launchArgs, receipt, redact } from './local.ts'
import { canRun, observe, rememberCost } from './allocation.ts'
import type { Checkpoint } from './types.ts'

export type Port = {
  experience?: Experience
  context: (s: Source, goal: string, readOnly?: boolean, signal?: AbortSignal) => Promise<Context>
  providers: (s: Source) => Promise<Provider[]>
  call: (s: Source, args: string[]) => Promise<unknown>
  verify: (s: Source, c: Context, p: Preview) => Promise<Evidence[]>
  save: (s: Source, b: Book) => Promise<void>
  cancelled: (id: string) => boolean
  permit?: (s: Source, b: Book, send: () => Promise<void>) => Promise<void>
  verifyPolicy?: (s: Source, p: Preview) => Promise<void>
  cleanSample?: (s: Source, r: Route) => Promise<boolean>
}
function note(r: Run, phase: Phase, ko: string, en: string) {
  r.phase = phase
  r.changed = Date.now()
  const text = say(r.preview.lang, ko, en)
  if (r.status !== text) {
    r.events = [...r.events.slice(-19), { at: r.changed, text }]
    r.status = text
  }
}
export const sameRoute = (a: Route, b: Route) =>
  a.agent === b.agent &&
  a.model === b.model &&
  a.effort === b.effort &&
  a.account?.key === b.account?.key
function begin(book: Book, p: Preview) {
  if (book.run) {
    if (active(book.run.phase)) throw new Error('ALREADY_ACTIVE')
    const r = book.run
    book.history = [
      {
        title: (
          r.preview.plan?.followUp?.leads.map((l) => l.title).join(' · ') ||
          r.preview.plan?.goal ||
          say(p.lang, '이전 실행', 'Previous run')
        ).slice(0, 105),
        agent: r.route?.name || 'Orca',
        phase: r.phase,
        when: r.changed || Date.now(),
        count: r.launches || 0
      },
      ...book.history
    ].slice(0, 10)
  }
  const selected = p.tasks[0]?.route
  if (!selected) throw new Error('NO_ROUTE')
  const time = Date.now()
  const run: Run = {
    id: randomUUID(),
    phase: 'launching',
    start: time,
    changed: time,
    stepAt: time,
    index: 0,
    launches: 0,
    preview: p,
    session: '',
    handle: '',
    status: '',
    events: [],
    results: [],
    signatures: [],
    pause: false,
    busyAt: time,
    activity: '',
    lastSignal: '',
    baseline: p.context.dirty,
    route: selected,
    misses: 0
  }
  book.preview = null
  book.run = run
  return run
}
export function conflict(c: Context, p: Preview) {
  const targets = new Set([...c.dirty, ...p.tasks.flatMap((t) => t.files)])
  return c.overlap.some((path) => targets.has(path))
}
export function matchSnapshot(c: Context, p: Preview) {
  return (
    !c.choices?.length &&
    c.root === p.context.root &&
    c.revision === p.context.revision &&
    c.git === p.context.git &&
    c.dirtyStamp === p.context.dirtyStamp &&
    JSON.stringify(c.dirty) === JSON.stringify(p.context.dirty) &&
    (!c.incomplete || p.context.incomplete)
  )
}
function validInstructions(p: Preview) {
  const g = p.plan.goal
  if (!Array.isArray(p.tasks) || !Array.isArray(p.plan.pieces) || !Array.isArray(p.plan.acceptance))
    return false
  if (p.plan.source !== 'local' && contradictions(g, p.plan, p.lang).length) return false
  return !p.tasks.some(
    (t) =>
      (t.route?.effort === 'ultra' && forbidsDelegation(g)) ||
      (t.route?.effort === 'persistent' && forbidsPersistent(g))
  )
}
function available(r: Route, catalog: Provider[], p: Preview) {
  return canRun(r, catalog, p.policy)
}
export function snapshot(c: Context, s: Source, next: number, retry = false): Checkpoint {
  return {
    ...(c.root ? { root: c.root } : {}),
    branch: s.branch,
    revision: c.revision,
    stamp: c.dirtyStamp || '',
    dirty: c.dirty,
    at: Date.now(),
    next,
    retry
  }
}
export function unchanged(c: Context, s: Source, pt: Checkpoint) {
  return (
    !c.choices?.length &&
    c.root === pt.root &&
    pt.branch === s.branch &&
    pt.revision === c.revision &&
    pt.stamp === (c.dirtyStamp || '') &&
    JSON.stringify(pt.dirty) === JSON.stringify(c.dirty)
  )
}
function held(r: Run, e: unknown) {
  const code = e instanceof Error ? e.message : ''
  if (code !== 'GROUP_CHANGED' && code !== 'REVIEW_REQUIRED') r.recovery = 'checkpoint'
  else delete r.recovery
  if (code === 'PROVIDER_BUSY')
    note(
      r,
      'paused',
      '같은 서비스의 다른 작업이 끝나면 이어서 실행하세요.',
      'Another job is using this provider. Continue when it finishes.'
    )
  else if (code === 'SWITCH_UNCONFIRMED')
    note(
      r,
      'paused',
      '계정 전환 여부를 Orca에서 확인하세요. 작업은 전송하지 않았어요.',
      'Confirm the selected account in Orca. No task was sent.'
    )
  else if (code === 'CHANGED' || code === 'BUSY')
    note(
      r,
      'paused',
      '작업 공간의 변경 또는 충돌을 확인하세요.',
      'Review workspace changes or overlapping work.'
    )
  else if (code === 'GROUP_CHANGED' || code === 'REVIEW_REQUIRED')
    note(
      r,
      'paused',
      '프로젝트의 실행 설정이 바뀌었습니다. 계획을 다시 만드세요.',
      'Project permissions changed. Create a new plan.'
    )
  else
    note(
      r,
      'paused',
      '계정, 모델 또는 잔여량을 확인한 후 이어서 실행하세요.',
      'Check the account, model or reserve before continuing.'
    )
}
async function dispatch(port: Port, s: Source, book: Book, r: Run) {
  if (r.launches >= r.preview.policy.limit) {
    note(r, 'paused', '실행 예산을 모두 사용했어요.', 'Launch budget reached.')
    return port.save(s, book)
  }
  if (port.cancelled(r.id) || r.pause) {
    stop(r)
    return port.save(s, book)
  }
  let sent = false
  const send = async () => {
    if (port.cancelled(r.id) || r.pause) {
      stop(r)
      return port.save(s, book)
    }
    sent = true
    delete r.recovery
    r.lastDispatch = randomUUID()
    r.preview.tasks[r.index].route = structuredClone(r.route)
    return sendOnce(port, s, book, r)
  }
  if (!port.permit) return send()
  try {
    await port.permit(s, book, send)
  } catch (e) {
    if (sent) throw e
    if (port.cancelled(r.id)) stop(r)
    else held(r, e)
    await port.save(s, book)
  }
}
async function sendOnce(port: Port, s: Source, book: Book, r: Run) {
  r.launches++
  r.stepAt = Date.now()
  r.busyAt = r.stepAt
  r.activity = ''
  r.lastSignal = ''
  r.session = ''
  r.handle = ''
  r.misses = 0
  note(
    r,
    'launching',
    `${r.route.name}에 ${r.index + 1}단계를 보냅니다.`,
    `Sending step ${r.index + 1} to ${r.route.name}.`
  )
  // Persist before calling the non-idempotent command. Never repeat an unconfirmed launch.
  await port.save(s, book)
  if (port.cancelled(r.id)) {
    note(r, 'stopped', '실행을 취소했어요.', 'Start cancelled.')
    return port.save(s, book)
  }
  try {
    r.sentDispatch = r.lastDispatch
    const reply = receipt(await port.call(s, launchArgs(s, r.route, taskPrompt(r))))
    r.session = reply.session
    r.handle = reply.handle
    if (!r.session || reply.kind !== 'structured' || reply.prompt !== 'journaled') {
      note(
        r,
        'unknown',
        '자동 추적이 불가능합니다. Orca 세션을 확인하세요. 재전송하지 않았습니다.',
        'Delivery or tracking unavailable. Inspect Orca. No automatic resend.'
      )
    } else note(r, 'running', `${r.index + 1}단계를 실행하고 있어요.`, `Step ${r.index + 1} is running.`)
  } catch (e) {
    const code = e instanceof Error && /^[\w_]{1,80}$/.test(e.message) ? e.message : 'CLI_ERROR'
    note(
      r,
      'unknown',
      `실행 응답 미확인 (${code}). 다시 보내기 전에 Orca를 확인하세요.`,
      `Launch unconfirmed (${code}). Inspect Orca before starting again.`
    )
  }
  await port.save(s, book)
}
export async function start(port: Port, s: Source, b: Book, key: string, reviewed: boolean) {
  const p = b.preview
  if (
    !p ||
    !key ||
    p.key !== key ||
    p.workspace !== s.id ||
    (p.branch !== undefined && p.branch !== s.branch) ||
    Date.now() - p.created > 60 * 60_000
  )
    throw new Error('STALE_PLAN')
  if (p.policy.strategy !== effectiveStrategy(p.policy)) throw Error('STALE_PLAN')
  if (p.mode === 'ask' || p.mode === 'enhance' || p.plan.question || p.blocks.length)
    throw new Error('PLAN_BLOCKED')
  if (!reviewed && (p.mode !== 'auto' || p.reviews.length)) throw new Error('REVIEW_REQUIRED')
  if (active(b.run?.phase || 'stopped')) throw new Error('ALREADY_ACTIVE')
  await port.verifyPolicy?.(s, p)
  if (!validInstructions(p)) throw Error('PLAN_BLOCKED')
  const [ctx, catalog] = await Promise.all([port.context(s, p.plan.goal), port.providers(s)])
  if (ctx.concurrent || conflict(ctx, p)) throw new Error('BUSY')
  if (!matchSnapshot(ctx, p)) throw new Error('CHANGED')
  // Actions approved in Plan keep their route. Auto can replace a stale managed
  // choice within its existing allowlist, provided the new path is fully known.
  const first = p.tasks[0]
  if (!first?.route) throw Error('NO_ROUTE')
  if (!available(first.route, catalog, p)) {
    if (reviewed || !first.route.account || p.mode !== 'auto' || !p.policy.pool) throw Error('NO_ROUTE')
    const replacement = reroute(port, p, first, catalog, b)
    if (!replacement) throw Error('NO_ROUTE')
    first.route = replacement
  }
  if (first.route.account && first.route.remaining !== null) {
    const row = catalog
      .find((a) => a.id === first.route!.agent)
      ?.accounts?.find((a) => a.key === first.route!.account?.key)
    if (!row) throw Error('NO_ROUTE')
    if (row.windows[0] && first.route.agent !== 'antigravity') {
      first.route.account.window = row.windows[0]
      first.route.account.updated = row.updated
      first.route.remaining = row.windows[0].left - (row.held || 0)
      if (
        !reviewed &&
        first.route.remaining - first.route.account.reserve < first.route.account.estimate.cost
      ) {
        const replacement = reroute(port, p, first, catalog, b)
        if (!replacement) throw Error('NO_ROUTE')
        first.route = replacement
      }
    }
  }
  const run = begin(b, p)
  run.branch = s.branch
  run.checkpoint = snapshot(ctx, s, 0)
  if (p.policy.verifyFirst && p.policy.check !== 'diff') {
    note(
      run,
      'checking',
      '수정 전에 선택한 검사를 실행합니다.',
      'Running the selected check before editing.'
    )
    await port.save(s, b)
    let evidence: Evidence[]
    try {
      evidence = await port.verify(s, ctx, p)
    } catch {
      evidence = [{ name: 'Preflight', ok: false, info: 'START_FAILED' }]
    }
    const suite = evidence.find((e) => e.name !== 'git diff --check')
    run.results.push({
      number: 0,
      outcome: suite?.ok ? 'green' : 'baseline',
      summary: say(p.lang, '수정 전 검사', 'Baseline before edits'),
      claims: [],
      evidence,
      route: run.route,
      elapsed: Date.now() - run.stepAt
    })
    if (port.cancelled(run.id))
      note(run, 'stopped', '후속 실행을 취소했어요.', 'Further steps cancelled.')
    else if (
      !suite ||
      /TIMEOUT|CLI_UNAVAILABLE|NO_TESTS_FOUND|NO_LONGER_AVAILABLE|START_FAILED|ENOENT|command not found/.test(
        suite.info
      )
    ) {
      note(
        run,
        'review',
        '실패를 재현할 검사 환경을 확인하세요.',
        'Check the test environment before trying to reproduce the failure.'
      )
    } else if (suite.ok) {
      note(
        run,
        'review',
        '선택한 테스트가 이미 통과해 에이전트를 실행하지 않았어요.',
        'Selected tests already pass. Skipped the agent launch.'
      )
    } else {
      note(
        run,
        'checking',
        '실패를 재현했습니다. 실행 조건을 다시 확인합니다.',
        'Reproduced the failure. Rechecking launch conditions.'
      )
      try {
        const latest = await port.context(s, p.plan.goal)
        if (
          latest.concurrent ||
          conflict(latest, p) ||
          !matchSnapshot(latest, p) ||
          !available(run.route, await port.providers(s), p)
        ) {
          note(run, 'paused', '작업 상태 또는 잔여량이 바뀌었어요.', 'The workspace or quota changed.')
        } else return dispatch(port, s, b, run)
      } catch {
        note(run, 'review', '실행 조건을 확인하지 못했어요.', 'Unable to confirm launch conditions.')
      }
    }
    await port.save(s, b)
    return
  }
  await dispatch(port, s, b, run)
}
function recordStats(b: Book, r: Run, ok: boolean, observed?: number, verified = true) {
  const step = r.preview.tasks[r.index],
    route = r.route
  const key = metricKey(step.kind, route.agent, route.model, route.effort)
  const stat = b.stats.find((x) => x.key === key) || { counts: 0, passed: 0, duration: 0, key }
  if (verified) {
    stat.counts++
    stat.passed += Number(ok)
    stat.duration += Math.round((Date.now() - r.stepAt) / 1000)
  }
  stat.times = [
    ...(stat.times || []).slice(-11),
    Math.max(1, Math.round((Date.now() - r.stepAt) / 1000))
  ]
  if (route.account && observed)
    rememberCost(stat, route.account.key, observed, route.account.window?.name)
  b.stats = [stat, ...b.stats.filter((x) => x.key !== key)].slice(0, 45)
}
export function progress(raw: unknown) {
  const data = object(raw)
  const items = list(data.entries).map(object)
  const lastMessage = items
    .filter((x) => x.kind === 'message' && (x.role === 'assistant' || x.role === 'user'))
    .at(-1)
  const last = lastMessage?.role === 'assistant' ? lastMessage : undefined
  const state = str(data.state || object(data.mainAgentState).state, 26)
  const message = str(last?.text, 52000)
  const tools = items.filter((x) => x.kind === 'tool')
  const fails = tools.filter((t) => ['failed', 'failure', 'error'].includes(str(t.state)))
  const repeat = fails.length >= 3 && fails.slice(-3).every((t) => t.name === fails.at(-1)?.name)
  return {
    state,
    message,
    repeat,
    signal: JSON.stringify([
      items.length,
      message.length,
      tools.slice(-3).map((t) => [str(t.name, 45), str(t.state, 24)])
    ])
  }
}
function reroute(
  port: Port,
  p: Preview,
  step: Preview['tasks'][number],
  catalog: Provider[],
  b: Book,
  previous?: Route,
  retry = false,
  limited = false
) {
  const route = routeFor({
    experience: port.experience,
    original: p.plan.goal,
    follow: p.plan.followUp,
    expanded: expandedScope(p.plan, step, p.context),
    goal: p.plan.goal + ' ' + step.title,
    kind: retry && !limited ? 'debug' : step.kind,
    affinity: !retry ? previous : undefined,
    policy: p.policy,
    providers: catalog,
    lang: p.lang,
    risk: p.plan.risk,
    stats: b.stats,
    retry: retry && !limited ? previous : undefined,
    sticky: !retry ? previous?.account?.key : undefined,
    avoid: limited ? previous?.account?.key : undefined
  })
  if (
    !route ||
    route.remaining === null ||
    !route.model ||
    (retry && previous && sameRoute(route, previous)) ||
    (route.account && route.remaining - route.account.reserve < route.account.estimate.cost)
  )
    return null
  const earlier = previous || step.route
  return earlier
    ? changedRoute(route, earlier, !previous ? 'refresh' : limited ? 'limit' : retry ? 'retry' : 'next')
    : route
}
async function finishStep(port: Port, s: Source, b: Book, r: Run, answer: string) {
  const p = r.preview,
    step = p.tasks[r.index]
  const report = parseResult(answer, r)
  if (report.status === 'unknown') {
    note(
      r,
      'review',
      '세션이 끝났으나 이 단계의 완료 증거를 확인할 수 없어요.',
      'The session ended without a matching completion record.'
    )
    return
  }
  note(r, 'checking', '변경 범위와 결과를 검증하고 있어요.', 'Checking the changes and evidence.')
  await port.save(s, b)
  const ctx = await port.context(s, p.plan.goal)
  if (ctx.root !== p.context.root || ctx.choices?.length) {
    note(
      r,
      'review',
      '대상 폴더가 바뀌어 검증을 중단했어요. 다시 계획하세요.',
      'The target folder changed. Review the plan before checking it.'
    )
    return
  }
  const collision = conflict(ctx, p) || ctx.concurrent > 0
  const limit = report.status === 'limited'
  const onHold = r.pause || port.cancelled(r.id) || collision || report.status === 'blocked' || limit
  const checkStarted = Date.now()
  const local = onHold ? [] : await port.verify(s, ctx, p)
  const checkMs = Date.now() - checkStarted
  const evidence = local.map((e) => ({ ...e, info: redact(e.info, 380) }))
  const good = report.status === 'done' && report.claims.length > 0 && evidence.every((e) => e.ok)
  const tested = p.policy.check !== 'diff' && evidence.some((e) => e.ok && e.name !== 'git diff --check')
  const summary = redact(report.summary, 620)
  const more = r.index + 1 < p.tasks.length
  let catalog: Provider[] | undefined
  let observed: number | undefined
  if ((!onHold && (r.route.account || more || !good)) || limit) {
    catalog = await port.providers(s).catch(() => [])
    if (
      !onHold &&
      r.route.account &&
      !r.route.account.change &&
      (!port.cleanSample || (await port.cleanSample(s, r.route).catch(() => false)))
    ) {
      observed = observe(r.route, catalog)
    }
  }
  r.results.push({
    number: r.index + 1,
    dispatch: r.lastDispatch,
    ...(local.length ? { checkMs } : {}),
    outcome: report.status,
    summary,
    decisions: report.decisions.map((t) => redact(t, 160)),
    next: redact(report.next, 380),
    ...(observed ? { observed } : {}),
    claims: report.claims.map((t) => redact(t)),
    evidence,
    route: r.route,
    elapsed: Date.now() - r.stepAt
  })
  const verified = tested || evidence.some((e) => !e.ok)
  if (!onHold && (verified || observed || (good && r.route.account)))
    recordStats(b, r, good, observed, verified)
  r.checkpoint = snapshot(ctx, s, good && !onHold ? r.index + 1 : r.index, !good)
  if (limit && !r.pause && !port.cancelled(r.id) && !collision) {
    const old = catalog
      ?.find((v) => v.id === r.route.agent)
      ?.accounts?.find((v) => v.key === r.route.account?.key)
    // Never infer a limit from prose, a login error or a missing response.
    if (
      !old?.active ||
      old.unavailable ||
      old.remaining !== 0 ||
      !p.policy.pool?.switching ||
      p.plan.risk ||
      r.limitHandoffs?.includes(r.index) ||
      r.launches + p.tasks.length - r.index > p.policy.limit
    ) {
      note(
        r,
        'review',
        '한도와 현재 세션을 확인하세요. 자동으로 다시 보내지 않았어요.',
        'Check the limit and the existing session. No automatic resend.'
      )
      return
    }
    r.limitHandoffs = [...(r.limitHandoffs || []), r.index]
  }
  if (port.cancelled(r.id) || r.pause) {
    note(r, 'stopped', '현재 단계 이후 실행을 중단했어요.', 'Stopped after the current step.')
    return
  }
  if (collision) {
    note(
      r,
      'paused',
      '동시 작업이나 경로 중복이 있어 멈췄어요.',
      'Concurrent work or overlapping paths detected.'
    )
    return
  }
  if (report.status === 'blocked' || (report.status === 'done' && !report.claims.length)) {
    note(
      r,
      'review',
      '추가 결정 또는 검증 기록이 필요해요.',
      'A decision or verification evidence is missing.'
    )
    return
  }
  if (ctx.incomplete && !p.context.incomplete) {
    note(r, 'paused', '변경 경로 검사가 불완전해요.', 'Change detection is incomplete.')
    return
  }
  if (good && r.index === p.tasks.length - 1) {
    if (tested)
      note(
        r,
        'passed',
        '계획한 단계와 선택한 로컬 검사를 통과했어요.',
        'Planned steps and selected local checks passed.'
      )
    else
      note(
        r,
        'review',
        '에이전트가 완료를 보고했어요. 동작 검증 기록을 검토하세요.',
        'Agent reports completion. Review behavioral evidence.'
      )
    return
  }
  if (!good && !limit) {
    // Do not retry unclear outcomes, setup failures, unverified text or a repeated error.
    const failed = evidence.find((e) => !e.ok)
    if (!failed) {
      note(
        r,
        'review',
        '실패를 재현한 로컬 검사 결과가 없어 재시도하지 않았어요.',
        'No local check reproduced the failure. No automatic retry.'
      )
      return
    }
    const key = (failed.info || failed.name).replace(/\d+/g, '#').toLowerCase().trim().slice(0, 240)
    if (
      !key ||
      r.signatures.includes(key) ||
      (failed &&
        /TIMEOUT|CLI_UNAVAILABLE|NO_TESTS_FOUND|NO_LONGER_AVAILABLE|START_FAILED|ENOENT|command not found/.test(
          failed.info
        ))
    ) {
      note(
        r,
        'failed',
        '반복 실패 또는 실행 환경 문제로 재시도를 멈췄어요.',
        'Repeated failure or environment issue. No more retries.'
      )
      return
    }
    r.signatures.push(key)
    if (
      p.plan.risk ||
      r.results.filter((x) => x.number === r.index + 1).length >= 2 ||
      r.launches + p.tasks.length - r.index > p.policy.limit
    ) {
      note(
        r,
        'failed',
        '검증 실패. 고위험 또는 재시도 한도에 도달했어요.',
        'Check failed. Risk or retry budget prevents another attempt.'
      )
      return
    }
  }
  // Commit evidence and the still-unsent step before any new selection. The
  // dispatch write-ahead record clears this marker before invoking the CLI.
  adjustPlan(r, ctx, good, limit)
  r.recovery = 'checkpoint'
  await port.save(s, b)
  const next = good ? p.tasks[r.index + 1] : step
  const route = reroute(port, p, next, catalog || [], b, r.route, !good, limit)
  if (!route) {
    held(r, new Error('ACCOUNT_UNAVAILABLE'))
    return
  }
  const check = await port.context(s, p.plan.goal)
  if (
    check.concurrent ||
    conflict(check, p) ||
    !unchanged(check, s, r.checkpoint) ||
    (check.incomplete && !ctx.incomplete)
  ) {
    note(
      r,
      'paused',
      '다음 단계 전에 작업 공간이 바뀌었어요.',
      'Workspace changed before the next step.'
    )
    return
  }
  if (good) {
    r.index++
    r.signatures = []
  } else if (limit)
    note(
      r,
      'checking',
      '확인된 한도로 인해 남은 작업을 인계합니다.',
      'Confirmed quota limit. Handing off the remaining work.'
    )
  else
    note(
      r,
      'checking',
      '검증 결과를 포함해 다른 경로로 한 번 더 시도합니다.',
      'Retrying once with a different route and evidence.'
    )
  r.route = route
  await dispatch(port, s, b, r)
}

export async function tick(port: Port, s: Source, b: Book) {
  const r = b.run
  if (!r || !active(r.phase)) return
  if (port.cancelled(r.id)) {
    stop(r)
    return port.save(s, b)
  }
  if (!r.session || r.phase === 'launching' || r.phase === 'checking') {
    note(
      r,
      'unknown',
      '이전 작업이 중단됐어요. 자동으로 재실행하지 않습니다.',
      'Previous operation was interrupted. No automatic replay.'
    )
    await port.save(s, b)
    return
  }
  const old = JSON.stringify(r)
  let read
  try {
    read = progress(await port.call(s, ['agent', 'read', r.session, '--limit', '60']))
    r.misses = 0
  } catch {
    if (++r.misses >= 4) {
      r.recovery = 'session'
      note(
        r,
        'unknown',
        '세션을 읽을 수 없어요. Orca에서 상태를 확인하세요.',
        'Session unreadable. Check Orca before continuing.'
      )
    }
    await port.save(s, b)
    return
  }
  if (port.cancelled(r.id)) {
    stop(r)
    return port.save(s, b)
  }
  if (read.state === 'done') {
    try {
      await finishStep(port, s, b, r, read.message)
    } catch {
      note(
        r,
        'review',
        '로컬 검사를 끝내지 못했어요. 세션을 검토하세요.',
        'Local verification could not finish. Review the session.'
      )
    }
  } else if (read.state === 'waiting' || read.state === 'blocked') {
    note(r, 'waiting', 'Orca 대화에서 응답을 기다리고 있어요.', 'The Orca chat needs your attention.')
  } else {
    if (read.signal !== r.lastSignal) {
      r.lastSignal = read.signal
      r.busyAt = Date.now()
    }
    if (read.repeat || Date.now() - r.busyAt > 15 * 60000) {
      r.pause = true
      note(
        r,
        'waiting',
        '반복 실패 또는 15분간 새 활동이 없어 후속 실행을 보류했어요. 현재 세션은 Orca에서 중지하세요.',
        'Repeated failures or 15 minutes without visible progress. The queue is held. Stop the live turn in Orca.'
      )
    } else if (!r.pause)
      note(r, 'running', `${r.index + 1}단계를 실행하고 있어요.`, `Step ${r.index + 1} is running.`)
  }
  if (JSON.stringify(r) !== old) await port.save(s, b)
}
// Only a confirmed, journaled session can be reattached. A pause before a
// launch has a checkpoint instead. Lost launch acknowledgments have neither.
export async function recover(port: Port, s: Source, b: Book, id: string) {
  const r = b.run
  if (
    !r ||
    r.id !== id ||
    active(r.phase) ||
    !r.recovery ||
    b.preview ||
    r.preview.workspace !== s.id ||
    r.branch !== s.branch
  )
    throw Error('STALE_PLAN')
  const p = r.preview
  if (!validInstructions(p)) throw Error('PLAN_BLOCKED')
  await port.verifyPolicy?.(s, p)
  if (r.recovery === 'session') {
    if (!/^orca_session_id:[\w.-]{6,180}$/.test(r.session)) throw Error('STALE_PLAN')
    const result = progress(await port.call(s, ['agent', 'read', r.session, '--limit', '60']))
    if (!['done', 'working', 'waiting', 'blocked'].includes(result.state)) throw Error('NOT_CONFIRMED')
    if (result.state === 'done' && parseResult(result.message, r).status === 'unknown')
      throw Error('NOT_CONFIRMED')
    const ctx = await port.context(s, p.plan.goal)
    if (
      ctx.root !== p.context.root ||
      ctx.choices?.length ||
      ctx.revision !== (r.checkpoint?.revision ?? p.context.revision) ||
      conflict(ctx, p)
    )
      throw Error('CHANGED')
    r.pause = false
    delete r.recovery
    r.busyAt = Date.now()
    r.misses = 0
    note(r, 'running', '기존 세션에 다시 연결했어요.', 'Tracking the original session again.')
    await port.save(s, b)
    return
  }
  const pt = r.checkpoint
  if (!pt || r.launches >= p.policy.limit || !p.tasks[pt.next]) throw Error('STALE_PLAN')
  const [ctx, providers] = await Promise.all([port.context(s, p.plan.goal), port.providers(s)])
  if (!unchanged(ctx, s, pt) || ctx.incomplete || !ctx.git) throw Error('CHANGED')
  if (ctx.concurrent || conflict(ctx, p)) throw Error('BUSY')
  const limited = r.limitHandoffs?.includes(pt.next)
  const prev =
    r.results
      .slice()
      .reverse()
      .find((v) => v.number === pt.next + 1)?.route || r.route
  const route = reroute(port, p, p.tasks[pt.next], providers, b, prev, pt.retry, limited)
  if (!route) throw Error('NO_ROUTE')
  if (r.index !== pt.next) r.signatures = []
  r.index = pt.next
  r.route = route
  r.pause = false
  note(r, 'checking', '저장된 단계부터 이어서 실행합니다.', 'Continuing from the saved step.')
  await dispatch(port, s, b, r)
}
export function stop(r: Run) {
  r.pause = true
  if (r.session && ['running', 'waiting'].includes(r.phase)) r.recovery = 'session'
  note(
    r,
    'stopped',
    '후속 실행과 추적을 중지했어요. 진행 중인 대화는 Orca에서 직접 중지하세요.',
    'Queue and tracking stopped. Stop any live turn in its Orca chat.'
  )
}
