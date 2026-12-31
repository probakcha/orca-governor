import { randomUUID } from 'node:crypto'
import { active, object, list, str, say } from './types.ts'
import type { Context, Preview, Book, Run, Phase, Evidence, Provider, Route, Source } from './types.ts'
import { parseResult, taskPrompt } from './planning.ts'
import { routeFor, metricKey } from './router.ts'
import { launchArgs, receipt, redact } from './local.ts'

export type Port = {
  context: (s: Source, goal: string) => Promise<Context>
  providers: (s: Source) => Promise<Provider[]>
  call: (s: Source, args: string[]) => Promise<unknown>
  verify: (s: Source, c: Context, p: Preview) => Promise<Evidence[]>
  save: (s: Source, b: Book) => Promise<void>
  cancelled: (id: string) => boolean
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
  a.agent === b.agent && a.model === b.model && a.effort === b.effort
function begin(book: Book, p: Preview) {
  if (book.run) {
    if (active(book.run.phase)) throw new Error('ALREADY_ACTIVE')
    const r = book.run
    book.history = [
      {
        title: r.preview.plan.goal.slice(0, 105),
        agent: r.route.name,
        phase: r.phase,
        when: r.changed,
        count: r.launches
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
    c.revision === p.context.revision &&
    c.git === p.context.git &&
    c.dirtyStamp === p.context.dirtyStamp &&
    JSON.stringify(c.dirty) === JSON.stringify(p.context.dirty) &&
    (!c.incomplete || p.context.incomplete)
  )
}
function available(r: Route, catalog: Provider[], p: Preview) {
  const agent = catalog.find((a) => a.id === r.agent)
  if (!agent || agent.unavailable || p.policy.blocked.includes(r.agent)) return false
  const m = agent.models.find((x) => x.id === r.model)
  if (r.model && !m) return false
  if (r.effort && !m?.efforts.includes(r.effort)) return false
  const left = m?.remaining ?? agent.remaining
  if (left === null) return r.remaining === null && !p.policy.knownOnly
  return left > p.policy.reserve
}
async function dispatch(port: Port, s: Source, book: Book, r: Run) {
  if (r.launches >= r.preview.policy.limit) {
    note(r, 'paused', '실행 예산을 모두 사용했어요.', 'Launch budget reached.')
    return
  }
  if (port.cancelled(r.id) || r.pause) {
    note(r, 'stopped', '추가 실행을 취소했어요.', 'Further steps cancelled.')
    return
  }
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
    return
  }
  try {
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
  if (!p || !key || p.key !== key || p.workspace !== s.id || Date.now() - p.created > 60 * 60_000)
    throw new Error('STALE_PLAN')
  if (p.mode === 'ask' || p.mode === 'enhance' || p.plan.question || p.blocks.length)
    throw new Error('PLAN_BLOCKED')
  if (!reviewed && (p.mode !== 'auto' || p.reviews.length)) throw new Error('REVIEW_REQUIRED')
  if (active(b.run?.phase || 'stopped')) throw new Error('ALREADY_ACTIVE')
  const [ctx, catalog] = await Promise.all([port.context(s, p.plan.goal), port.providers(s)])
  if (ctx.concurrent || conflict(ctx, p)) throw new Error('BUSY')
  if (!matchSnapshot(ctx, p)) throw new Error('CHANGED')
  if (!p.tasks.every((t) => t.route && available(t.route, catalog, p))) throw new Error('NO_ROUTE')
  const run = begin(b, p)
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
function recordStats(b: Book, r: Run, ok: boolean) {
  const step = r.preview.tasks[r.index],
    route = r.route
  const key = metricKey(step.kind, route.agent, route.model, route.effort)
  const stat = b.stats.find((x) => x.key === key) || { counts: 0, passed: 0, duration: 0, key }
  stat.counts++
  stat.passed += Number(ok)
  stat.duration += Math.round((Date.now() - r.stepAt) / 1000)
  b.stats = [stat, ...b.stats.filter((x) => x.key !== key)].slice(0, 45)
}
export function progress(raw: unknown) {
  const data = object(raw)
  const items = list(data.entries).map(object)
  const last = items.filter((x) => x.kind === 'message' && x.role === 'assistant').at(-1)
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
  const collision = conflict(ctx, p) || ctx.concurrent > 0
  const onHold = r.pause || port.cancelled(r.id) || collision || report.status === 'blocked'
  const local = onHold ? [] : await port.verify(s, ctx, p)
  const evidence = local.map((e) => ({ ...e, info: redact(e.info, 380) }))
  const good = report.status === 'done' && report.claims.length > 0 && evidence.every((e) => e.ok)
  const tested = p.policy.check !== 'diff' && evidence.some((e) => e.ok && e.name !== 'git diff --check')
  const summary = redact(report.summary, 620)
  r.results.push({
    number: r.index + 1,
    outcome: report.status,
    summary,
    claims: report.claims.map((t) => redact(t)),
    evidence,
    route: r.route,
    elapsed: Date.now() - r.stepAt
  })
  if (!onHold && (tested || evidence.some((e) => !e.ok))) recordStats(b, r, good)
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
  if (!good) {
    // Do not retry unclear outcomes, setup failures, unverified text or a repeated error.
    const failed = evidence.find((e) => !e.ok)
    const key = (failed?.info || report.claims.join('|') || summary)
      .replace(/\d+/g, '#')
      .toLowerCase()
      .trim()
      .slice(0, 240)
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
  const catalog = await port.providers(s)
  const next = good ? p.tasks[r.index + 1] : step
  let route = next.route
  if (!good || !route || !available(route, catalog, p)) {
    route = routeFor({
      goal: p.plan.goal,
      kind: next.kind,
      policy: p.policy,
      providers: catalog,
      lang: p.lang,
      risk: p.plan.risk,
      stats: b.stats,
      retry: good ? undefined : r.route
    })
    if (!route || route.remaining === null || !route.model || (!good && sameRoute(route, r.route))) {
      note(
        r,
        'paused',
        '대체 경로가 없거나 잔여량이 불확실해요.',
        'No suitable alternative or quota is unknown.'
      )
      return
    }
  }
  const check = await port.context(s, p.plan.goal)
  if (
    check.concurrent ||
    conflict(check, p) ||
    check.revision !== ctx.revision ||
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
  } else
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
    if (++r.misses >= 4)
      note(
        r,
        'unknown',
        '세션을 읽을 수 없어요. Orca에서 상태를 확인하세요.',
        'Session unreadable. Check Orca before continuing.'
      )
    await port.save(s, b)
    return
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
export function stop(r: Run) {
  r.pause = true
  note(
    r,
    'stopped',
    '후속 실행과 추적을 중지했어요. 진행 중인 대화는 Orca에서 직접 중지하세요.',
    'Queue and tracking stopped. Stop any live turn in its Orca chat.'
  )
}
