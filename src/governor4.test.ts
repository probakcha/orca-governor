import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context, Provider, Route, Source, Run } from './types.ts'
import { preferences, specialEffort } from './types.ts'
import { kindFor, risky, routeFor, plannerRoute, providersFrom, canPlan } from './router.ts'
import { canRun } from './allocation.ts'
import { launchArgs } from './local.ts'
import { backgroundRequest, plannerAnswer } from './orca-planner.ts'
import { askAvailable, Availability, problem } from './availability.ts'
import { planningReview, verifyMaterial } from './material.ts'
import { draft, localPlan, prepare, taskPrompt, advisorPrompt } from './planning.ts'
import { readLedger, who } from './activity.ts'
import type { Activity } from './activity.ts'
import { reportPrompt, adjustment, experience, dashboard, reportData, totals } from './insights.ts'
import { providerUsage } from './meter.ts'

const source: Source = {
  id: 'folder:demo',
  label: 'Example',
  selector: 'folder:demo',
  project: 'dev',
  path: 'sample',
  branch: 'main'
}
const context: Context = {
  stack: ['TypeScript'],
  checks: ['diff', 'node'],
  git: true,
  revision: 'abc',
  hints: ['AGENTS.md'],
  paths: ['invoice.ts', 'invoice.test.ts'],
  dirty: [],
  overlap: [],
  concurrent: 0,
  incomplete: false
}
const catalog = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
function provider(efforts = catalog): Provider {
  const now = Date.now()
  return {
    id: 'codex',
    name: 'Codex',
    primary: true,
    remaining: 88,
    reset: null,
    unavailable: false,
    models: [{ id: 'sample', label: 'Sample', primary: true, efforts }],
    accounts: [
      {
        key: 'a'.repeat(24),
        label: 'A',
        active: true,
        system: false,
        canSwitch: true,
        unavailable: false,
        duplicate: false,
        remaining: 88,
        reset: null,
        updated: now,
        windows: [{ name: 'session', left: 88, reset: now + 600000 }]
      }
    ]
  }
}
const goal = '여러 모듈을 병렬로 리팩토링하고 테스트해 줘'
const overnight = '전체 모듈 테스트를 밤새 끝날 때까지 진행해줘'
function input(text = goal, options: Record<string, unknown> = {}, providers = [provider()]) {
  return {
    source,
    context,
    goal: text,
    mode: 'auto' as const,
    lang: 'ko' as const,
    policy: preferences(options),
    stats: [],
    providers,
    kind: kindFor(text),
    risk: risky(text)
  }
}
const route = (text = goal, options: Record<string, unknown> = {}, efforts = catalog) =>
  routeFor(input(text, options, [provider(efforts)]))

test('Effort catalog tracks Codex capabilities without inventing levels or opting old settings in', () => {
  const source = providersFrom(
    { agents: [{ id: 'codex' }, { id: 'claude' }] },
    ['codex', 'claude'].map((agent) => ({
      agent,
      models: [{ id: 'sample', efforts: [...catalog.map((value) => ({ value })), 'unknown'] }]
    })),
    {}
  )
  assert.deepEqual(source[0].models[0].efforts, catalog)
  assert.deepEqual(
    source[1].models[0].efforts,
    catalog.filter((v) => !specialEffort(v))
  )
  for (const opts of [{}, { allowUltra: 'true', allowPersistent: 1 }, { strategy: 'quality' }]) {
    const p = preferences(opts)
    assert.equal(p.allowUltra, false)
    assert.equal(p.allowPersistent, false)
    assert.equal(p.planCode, false)
    assert.equal(specialEffort(route(goal, opts)!.effort), false)
    assert.equal(specialEffort(route(overnight, opts)!.effort), false)
  }
  assert.equal(route(goal, {}, ['ultra', 'persistent']), null)
})

test('An implicit Ultra default cannot be used when ordinary efforts disappear from the catalog', () => {
  const p = provider()
  const missing = providersFrom(
    { agents: [{ id: 'codex' }] },
    [{ agent: 'codex', models: [{ id: 'sample', defaultEffort: 'ultra', efforts: [] }] }],
    {}
  )[0]
  p.models = missing.models
  assert.equal(routeFor(input(goal, {}, [p])), null)
  assert.equal(canRun({ ...route()!, effort: '' }, [p], preferences({})), false)
  assert.equal(routeFor(input(goal, {}, [{ ...p, models: [] }])), null)
})
test('A generated title cannot trigger extra modes and low reserve falls back only for automatic requests', () => {
  const i = input('Fix a typo', { allowUltra: true, allowPersistent: true })
  const plan = localPlan(i.goal, context, 'ko')
  plan.pieces[0].title = overnight
  assert.ok(!specialEffort(prepare(i, plan).tasks[0].route!.effort))
  const cheap = provider()
  cheap.accounts![0].remaining = 15
  cheap.accounts![0].windows[0].left = 15
  const r = routeFor(input(goal, { allowUltra: true }, [cheap]))
  assert.ok(r && !specialEffort(r.effort))
  assert.equal(routeFor(input(goal, { allowUltra: true, effort: 'ultra' }, [cheap])), null)
})
test('Independent permissions allow either or both, ordinary tasks and prohibitions stay ordinary', () => {
  const ultra = { allowUltra: true },
    long = { allowPersistent: true },
    both = { ...ultra, ...long }
  assert.equal(route(goal, ultra)?.effort, 'ultra')
  assert.equal(route(overnight, long)?.effort, 'persistent')
  assert.notEqual(route(overnight, ultra)?.effort, 'persistent')
  assert.notEqual(route(goal, long)?.effort, 'ultra')
  assert.equal(route(goal, both)?.effort, 'ultra')
  assert.equal(route(overnight, both)?.effort, 'persistent')
  for (const text of [
    '오타 하나 수정',
    'Fix a typo',
    '여러 모듈을 병렬로 리팩토링하되 서브 에이전트는 사용하지 마',
    'Refactor across packages without spawning subagents',
    '밤새 하지 말고 빠르게 수정',
    '로그인 로직과 인증을 여러 모듈에서 변경'
  ])
    assert.ok(!specialEffort(route(text, both)!.effort), text)
  assert.equal(route(goal, { ...both, strategy: 'economy' })!.effort, 'ultra')
  assert.equal(route(goal, { ...both, effort: 'ultra', agent: 'claude' }), null)
  assert.equal(route('No subagents. Refactor across modules.', { ...ultra, effort: 'ultra' }), null)
  assert.equal(route('Avoid persistent mode.', { ...long, effort: 'persistent' }), null)
})

for (const effort of ['ultra', 'persistent']) {
  test(
    effort + ' is pinned exactly to supported execution models, with live quota and permission checks',
    () => {
      const options = { effort, [effort === 'ultra' ? 'allowUltra' : 'allowPersistent']: true }
      const chosen = route('Update the README', options)!
      assert.equal(chosen.effort, effort)
      assert.equal(route(goal, { effort }), null)
      assert.equal(route(goal, options, ['medium', effort === 'ultra' ? 'persistent' : 'ultra']), null)
      assert.equal(route(goal, { ...options, blocked: ['codex'] }), null)
      assert.equal(route(goal, { ...options, reserve: 88 }), null)
      assert.equal(canRun(chosen, [provider()], preferences(options), true), true)
      assert.equal(canRun(chosen, [provider()], preferences({}), true), false)
      assert.equal(canRun(chosen, [provider(['medium'])], preferences(options), true), false)
      const empty = provider()
      empty.accounts![0].remaining = 10
      empty.accounts![0].windows[0].left = 10
      assert.equal(canRun(chosen, [empty], preferences(options), true), false)
      const unknown = provider()
      unknown.accounts![0].windows = []
      unknown.accounts![0].remaining = null
      assert.equal(routeFor(input(goal, options, [unknown])), null)
      const args = launchArgs(source, chosen, 'sample')
      assert.deepEqual(args.slice(args.indexOf('--model'), -2), [
        '--model',
        'sample',
        '--effort',
        effort
      ])
      assert.equal(plannerRoute(input(goal, options))?.effort, 'xhigh')
      assert.equal(plannerRoute(input(goal, options))?.effort, plannerRoute(input(goal, {strategy:'quality'}))?.effort)
      assert.equal(canPlan(chosen, [provider()], preferences(options)), false)
      assert.throws(() => backgroundRequest(chosen, 'draft'), /ACCOUNT_UNAVAILABLE/)
      const i = input(goal, options)
      const preview = prepare(i, localPlan(goal, context, 'ko'))
      const prompt = taskPrompt({
        preview,
        route: chosen,
        index: 0,
        results: [],
        baseline: [],
        id: 'r'
      } as unknown as Run)
      if (effort === 'ultra') assert.match(prompt, /Ultra permits/)
      else {
        assert.match(prompt, /Extended work/)
        assert.match(prompt, /Do not spawn/)
      }
      assert.equal(readLedger({ rows: [activity({ ...who(chosen) })] }).rows.length, 1)
    }
  )
}
test('Explicit exclusions affect classification but not the literal instructions or adjacent positive risks', async () => {
  for (const text of [
    '운영 배포는 하지 말고 README의 오타만 고쳐줘',
    '오타를 고쳐줘. 단, 결제 로직은 건드리지 마.',
    'Fix README typos. Do not deploy to production.',
    'Fix typos without changing styles.'
  ]) {
    assert.equal(kindFor(text), 'docs')
    assert.equal(risky(text), false, text)
    const p = await draft(input(text, { planner: 'local' }))
    assert.equal(p.plan.goal, text)
    assert.ok(p.plan.brief.includes(text))
  }
  for (const text of [
    '결제 로직은 건드리지 말고 로그인 오류 수정',
    '배포하지 말고 권한을 수정해줘',
    'Never deploy. Delete records and reset login.',
    '배포하지 않으면 결제 실패'
  ])
    assert.ok(risky(text), text)
})
const original =
  '주문 내역 검색 결과 전체를 CSV로 내려받게 해줘. 기존 열 순서를 유지하고 새 패키지는 추가하지 마.'
const response = (work: string, brief = 'CSV 내보내기', files = ['invoice.ts']) =>
  JSON.stringify({ brief, acceptance: ['결과 확인'], steps: [{ title: '내보내기', work, files }] })
test('Guard conflicting drafts across enhance, plan and auto with a safe replacement', async () => {
  for (const mode of ['enhance', 'plan', 'auto'] as const) {
    const p = await draft({ ...input(original), mode }, undefined, async () =>
      response('xlsx 의존성을 새로 추가한다. 열 순서를 변경한다.', '첫 50개만 엑셀로 변환')
    )
    assert.ok(p.plan.corrections!.length >= 4)
    assert.equal(p.plan.source, 'local')
    assert.ok(p.reviews.length)
    assert.ok(!JSON.stringify(p.tasks).includes('xlsx'))
    assert.match(p.plan.brief, /전체를 CSV/)
  }
  const p = await draft(input(original), undefined, async () =>
    response('기존 CSV 내보내기 코드를 재사용')
  )
  assert.equal(p.reviews.length, 0)
  assert.match(p.plan.brief, /새 패키지/)
  assert.match(p.plan.brief, /열 순서/)
})
test('Do not accept hidden changes to a number, excluded file, package or operation', async () => {
  for (const [text, instruction] of [
    ['Show exactly 50 rows', 'Display 20 rows'],
    ['Keep the theme. Do not change invoice.ts.', 'Edit invoice.ts'],
    ['Export all rows to CSV without adding any packages', 'npm install exceljs'],
    ['Do not deploy. Add documentation.', 'Deploy to production'],
    ['Make a UI. No new dependencies.', 'Install a new dependency']
  ]) {
    const p = await draft(input(text), undefined, async () =>
      response(instruction, 'Implement the request')
    )
    assert.ok(p.plan.corrections?.length, text)
  }
})

function activity(extra: Partial<Activity> = {}): Activity {
  return {
    id: randomUUID(),
    goal: randomUUID(),
    area: 'orders',
    topic: 'build',
    stage: 'execute',
    kind: 'build',
    at: Date.now() - 5000,
    depth: 2,
    ms: 1000,
    agent: 'codex',
    model: 'sample',
    effort: 'medium',
    outcome: 'verified',
    usage: { source: 'session', total: 50 },
    ...extra
  }
}
test('Separate confirmations, assignments, overrides, multi-model and unknown attribution', () => {
  const assigned = activity()
  const confirmed = activity({
    usage: { source: 'provider', model: 'sample', effort: 'medium', total: 55 }
  })
  const mismatch = activity({ usage: { source: 'provider', model: 'other', total: 66 } })
  const effort = activity({ usage: { source: 'provider', model: 'sample', effort: 'high', total: 50 } })
  const mixed = activity({ usage: { source: 'provider', mixed: true, total: 80 } })
  const unknown = activity({ model: '', effort: '' })
  const all = [assigned, confirmed, mismatch, effort, mixed, unknown]
  const s = totals(all)
  assert.deepEqual(
    [s.recorded, s.assigned, s.changed, s.multi, s.unknownModel, s.recordedEffort],
    [3, 1, 1, 1, 1, 2]
  )
  const group = dashboard(all, 30)
  assert.equal(group.models.find((r) => r.model === 'other')!.effort, '')
  assert.equal(group.models.find((r) => r.effort === 'high')!.model, 'sample')
  const samples = experience(all, 'orders')
  assert.equal(samples.length, 1)
  assert.equal(samples[0].calls, 2)
  const score = (r: Activity) => {
    const batch = experience(
      Array.from({ length: 10 }, () => r),
      'orders'
    )
    return adjustment(batch, batch[0], 'quality')!.value
  }
  assert.ok(score(confirmed) > score(assigned))
})
test('Totals show retry overhead once, retain unknown prices and keep identities out of AI reports', () => {
  const a = activity({
    usage: { source: 'provider', model: 'sample', total: 100, usd: 0.21 },
    attempt: 1,
    outcome: 'check_failed'
  })
  const b = activity({
    goal: a.goal,
    attempt: 2,
    usage: { source: 'session', total: 65 },
    rerouted: 'retry',
    prior: 'Local-private-route'
  })
  const view = dashboard([a, b], 30)
  const g = view.goals[0]
  assert.equal(g.tokens, 165)
  assert.equal(g.retryTokens, 65)
  assert.equal(g.retryDuration, 1000)
  assert.equal(g.retryMeasured, 1)
  assert.equal(g.retryUsd, null)
  assert.equal(g.usd, 0.21)
  assert.equal(g.priced, 1)
  assert.equal(g.retryPriced, 0)
  assert.equal(g.reroutes, 1)
  assert.equal(g.usdPerPass, null)
  const report = reportData([a, b], 30)
  assert.equal(report[0].knownRetryTokens, 65)
  assert.equal(report[0].assignedOnly, 1)
  assert.ok(!JSON.stringify(report).includes('private-route'))
  assert.equal(totals([a, { ...b, usage: undefined }]).retryTokens, null)
})

const processReply = (value: unknown, code = 0) => ({
  code,
  stdout: JSON.stringify(value),
  stderr: '',
  cut: false
})
test('Use only explicit effort metadata and structured error envelopes, never assistant text', () => {
  const u = providerUsage(
    'codex',
    processReply({
      type: 'turn.completed',
      model: 'sample',
      reasoning_effort: 'persistent',
      usage: { input_tokens: 200, output_tokens: 50 }
    })
  )
  assert.equal(u!.effort, 'persistent')
  assert.equal(
    providerUsage(
      'codex',
      processReply({ type: 'turn.completed', effort: '<code>', usage: { total_tokens: 33 } })
    )?.effort,
    undefined
  )
  for (const [code, expected] of [
    ['429', 'quota'],
    ['authentication_error', 'auth'],
    ['server_error', 'transport']
  ]) {
    let issue
    try {
      plannerAnswer('codex', processReply({ type: 'turn.failed', error: { code } }, 1))
    } catch (e) {
      issue = problem(e)
    }
    assert.equal(issue, expected)
  }
  assert.throws(
    () =>
      plannerAnswer(
        'codex',
        processReply({
          type: 'item.completed',
          item: { type: 'agent_message', text: '429 error rate_limit_exceeded' }
        })
      ),
    /UNCONFIRMED_ANSWER/
  )
})
test('Temporary outages affect the specific account, model or provider and automatically expire', () => {
  let now = 500
  const health = new Availability(() => now)
  const i = input()
  const first = plannerRoute({ ...i, health })!
  assert.ok(first)
  health.fail(first, 'timeout')
  assert.ok(health.penalty(first) > 0)
  assert.equal(health.delay(first), 120000)
  assert.equal(plannerRoute({ ...i, health }), null)
  health.fail(first, 'timeout')
  assert.equal(health.delay(first), 240000)
  assert.equal(plannerRoute({ ...i, health }), null)
  assert.ok(plannerRoute(i))
  now += 240001
  assert.ok(plannerRoute({ ...i, health }))
  health.success(first, 1300)
  assert.equal(health.penalty(first), 0)
  health.fail(first, 'auth')
  assert.equal(plannerRoute({ ...i, health }), null)
  assert.equal(health.delay({ ...first, account: { key: 'other' } }), 0)
  assert.equal(i.providers[0].accounts![0].unavailable, false)
  now += 60001
  health.fail(first, 'busy')
  assert.equal(health.delay({ ...first, account: { key: 'other' } }), 12000)
  now += 12001
  assert.ok(plannerRoute({ ...i, health }))
})
test('An unavailable planner explains temporary holds, then accepts the next user request after expiry', async () => {
  let clock = 0,
    requests = 0
  const plannerHealth = new Availability(() => clock)
  const i = { ...input(), plannerHealth }
  const route = plannerRoute(i)!
  plannerHealth.fail(route, 'quota')
  const ask = async () => {
    requests++
    return response('검증 기준을 확인합니다.', '모듈을 리팩토링합니다.')
  }
  const hold = await draft(i, undefined, ask)
  assert.equal(requests, 0)
  assert.match(hold.plan.note, /60초/)
  assert.ok(hold.reviews.length)
  clock += 60001
  const result = await draft(i, undefined, ask)
  assert.equal(requests, 1)
  assert.equal(result.plan.note, '')
})
test('AI performance reports fit the request budget without partial JSON rows', () => {
  const report = reportData(
    Array.from({ length: 60 }, (_, i) =>
      activity({
        agent: 'a'.repeat(56),
        model: 'model-' + i + '-' + 'x'.repeat(169),
        ms: 123456789,
        usage: { source: 'provider', total: 987654321, usd: 0.005 }
      })
    ),
    30
  )
  const prompt = reportPrompt(report, 'ko')
  assert.ok(prompt.length <= 48000)
  const sample = JSON.parse(prompt.split('\n').at(-1)!)
  assert.ok(sample.length > 0 && sample.length <= 48)
  assert.deepEqual(sample, report.slice(0, sample.length))
})
test('Only a verified unsent preflight may choose one alternative and the actual sender owns the record', async () => {
  const first = plannerRoute(input())!
  const replacement: Route = { ...first, agent: 'claude', name: 'Claude', model: 'second' }
  const sent: string[] = []
  const value = await askAvailable({
    route: first,
    health: new Availability(),
    aborted: () => false,
    switched: () => false,
    sent: () => false,
    alternative: async () => replacement,
    send: async (r) => {
      sent.push(r.agent)
      if (sent.length === 1) throw Error('PROVIDER_BUSY')
      return 'response'
    }
  })
  assert.equal(value, 'response')
  assert.deepEqual(sent, ['codex', 'claude'])
  assert.equal(who(first).rerouted, 'health')
  assert.match(first.prior!, /codex/)
  assert.equal(first.agent, 'claude')
  for (const reason of [
    'TIMEOUT',
    'UNCONFIRMED_ANSWER',
    'PROVIDER_LIMIT',
    'ACCOUNT_CHANGED',
    'SWITCH_UNCONFIRMED',
    'REVIEW_REQUIRED',
    'CHANGED',
    'GROUP_CHANGED',
    'PROVIDER_AUTH',
    'ABORTED',
    'sent',
    'switched',
    'both-unavailable'
  ]) {
    let count = 0
    await assert.rejects(() =>
      askAvailable({
        route: plannerRoute(input())!,
        health: new Availability(),
        aborted: () => false,
        switched: () => reason === 'switched',
        sent: () => reason === 'sent',
        alternative: async () => replacement,
        send: async () => {
          count++
          throw Error(
            ['sent', 'switched', 'both-unavailable'].includes(reason) ? 'ACCOUNT_UNAVAILABLE' : reason
          )
        }
      })
    )
    assert.equal(count, reason === 'both-unavailable' ? 2 : 1, reason)
  }
})

test('Planning excerpts are scoped, opt-in, bounded, redacted and invalidated if a cited file changes', async () => {
  const base = await mkdtemp(join(tmpdir(), 'governor-plan-'))
  try {
    const root = join(base, 'orders')
    await mkdir(root)
    await writeFile(join(base, 'sibling.ts'), 'function invoice(){return "WRONG_WORKSPACE"}')
    const docs = [
      '# Project guide',
      'The invoice page follows the existing format.',
      'Check all changes against invoice tests.'
    ]
    await writeFile(join(root, 'AGENTS.md'), docs.join('\n'))
    const paths = [
      'invoice.ts',
      'invoice.test.ts',
      'formatter.ts',
      'edit.ts',
      'support.ts',
      'detail.ts',
      'matches.ts',
      'remove.ts'
    ]
    const content = (mark: string) =>
      'export function invoice(){\n const proof="' +
      mark +
      '"\n const token="DO_NOT_SEND_THIS"\n return proof\n}\n' +
      Array.from({ length: 25 }, (_, i) => '// invoice orders related invoice example ' + i).join('\n')
    for (const f of paths)
      await writeFile(join(root, f), content(f === 'invoice.ts' ? 'LOCAL_EVIDENCE' : f))
    const c = {
      ...context,
      root: 'orders',
      hints: ['orders/AGENTS.md'],
      paths: [...paths.map((f) => 'orders/' + f), 'sibling.ts', 'orders/.env'],
      dirty: ['orders/edit.ts']
    }
    const off = await planningReview(base, goal, c, false)
    assert.deepEqual(off.files, [])
    assert.equal(off.material!.level, 'metadata')
    assert.deepEqual((await planningReview(base, goal, { ...c, choices: ['a', 'b'] }, true)).files, [])
    const work = 'Fix an invoice.ts concurrency bug'
    const deep = await planningReview(base, work, c, true)
    assert.ok(deep.material?.digest)
    const purposes = deep.material.sources.map((f) => f.purpose)
    for (const role of ['rule', 'source', 'test', 'change'] as const)
      assert.ok(purposes.includes(role), role)
    for (const [goal, level, count, amount] of [
      ['invoice.ts typo', 'brief', 2, 2500],
      ['Add sorting in invoice.ts', 'focused', 4, 6000],
      [work, 'deep', 7, 12000]
    ] as const) {
      const r = await planningReview(base, goal, c, true)
      assert.equal(r.material!.level, level)
      assert.ok(r.files.length <= count && r.files.length > 0)
      assert.ok(r.files.reduce((n, f) => n + f.text.length, 0) <= amount)
    }
    for (const mode of ['enhance', 'plan', 'auto'] as const) {
      assert.doesNotMatch(advisorPrompt(mode, work, c, 'en', 3, off), /LOCAL_EVIDENCE|projectEvidence/)
      const sent = advisorPrompt(mode, work, c, 'en', 3, deep)
      assert.match(sent, /LOCAL_EVIDENCE/)
      assert.doesNotMatch(sent, /WRONG_WORKSPACE|DO_NOT_SEND_THIS/)
    }
    const p = await draft(
      { ...input(work, { planCode: true }), context: c, review: deep },
      undefined,
      async () => response('Check invoice.ts', 'Fix the problem')
    )
    assert.doesNotMatch(JSON.stringify(p), /LOCAL_EVIDENCE|WRONG_WORKSPACE|DO_NOT_SEND_THIS/)
    assert.equal(p.plan.material?.digest, deep.material.digest)
    await verifyMaterial(base, work, c, p.plan.material)
    await writeFile(join(root, 'invoice.ts'), content('CHANGED_EVIDENCE'))
    await assert.rejects(() => verifyMaterial(base, work, c, p.plan.material), /CHANGED/)
    await assert.rejects(() => planningReview(base, work, c, true, AbortSignal.abort()), /ABORTED/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
