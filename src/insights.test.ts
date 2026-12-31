import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as worker from './worker.ts'
import { dispatchTitle, providerUsage, sessionUsage, workspaceView } from './meter.ts'
import {
  areaKey,
  compact,
  label,
  ledgerKey,
  putActivity,
  readLedger,
  topicFor,
  who
} from './activity.ts'
import type { Activity, Ledger } from './activity.ts'
import {
  adjustment,
  dashboard,
  experience,
  filtered,
  period,
  recommendations,
  reportData,
  reportPrompt,
  since,
  totals
} from './insights.ts'
import { Journal } from './journal.ts'
import { routeFor } from './router.ts'
import { object, preferences } from './types.ts'
import type { OrcaWorkerApi } from 'orca/worker'

const result = (...events: unknown[]) => ({
  stdout: events.map((x) => JSON.stringify(x)).join('\n'),
  code: 0,
  stderr: 'not for storage',
  cut: false
})
const now = Date.now() - 1000
const area = areaKey('project')
const row = (changes: Partial<Activity> = {}): Activity => {
  const id = randomUUID()
  return {
    id,
    goal: id,
    at: now,
    area,
    topic: 'general',
    agent: 'codex',
    model: 'example',
    effort: 'medium',
    stage: 'ask',
    kind: 'build',
    depth: 2,
    ms: 2600,
    outcome: 'answered',
    usage: { source: 'provider', total: 150 },
    ...changes
  }
}
const session = (id: string, changes = {}) => ({
  workspaceId: 'test',
  hostId: 'local',
  sessionId: 'session',
  title: dispatchTitle(id) + ' confidential',
  branch: null,
  createdAt: now,
  updatedAt: now + 500,
  agent: 'codex',
  totalTokens: 617,
  messageCount: 2,
  running: false,
  ...changes
})
const impl = (changes: Partial<Activity> = {}) =>
  row({ stage: 'execute', outcome: 'verified', step: 1, attempt: 1, ...changes })

test('Codex meters one completed turn, keeping cache and reasoning subcounts separate', () => {
  const event = {
    type: 'turn.completed',
    usage: {
      input_tokens: 300,
      cached_input_tokens: 200,
      output_tokens: 55,
      reasoning_output_tokens: 43
    }
  }
  assert.deepEqual(providerUsage('codex', result({ type: 'agent_message', text: 'no' }, event)), {
    input: 300,
    output: 55,
    total: 355,
    source: 'provider',
    read: 200,
    reasoning: 43
  })
  assert.equal(providerUsage('codex', result(event, event)), undefined)
  assert.equal(providerUsage('codex', { ...result(event), cut: true }), undefined)
  assert.equal(providerUsage('codex', { ...result(event), stdout: '{broken' }), undefined)
  assert.equal(providerUsage('unknown', result(event)), undefined)
})
test('Claude cache buckets are additive, price is optional and mixed models are identified', () => {
  const r = {
    type: 'result',
    result: 'DO NOT STORE',
    total_cost_usd: 0.017,
    usage: {
      input_tokens: 21,
      output_tokens: 50,
      cache_creation_input_tokens: 41,
      cache_read_input_tokens: 38
    },
    modelUsage: { opus: {}, haiku: {} }
  }
  assert.deepEqual(providerUsage('claude', result(r)), {
    source: 'provider',
    input: 21,
    output: 50,
    read: 38,
    write: 41,
    usd: 0.017,
    total: 150,
    mixed: true
  })
  assert.deepEqual(
    providerUsage(
      'claude',
      result({
        ...r,
        usage: { input_tokens: 2, output_tokens: 7 },
        total_cost_usd: 0,
        modelUsage: { sonnet: {} }
      })
    ),
    { source: 'provider', input: 2, output: 7, total: 9, model: 'sonnet' }
  )
})
test('Antigravity preserves a verified total even when separate cache reads exceed it', () => {
  for (const read of [0, 4652, 4653, 11981]) {
    const usage = {
      input_tokens: 2223,
      output_tokens: 2429,
      thinking_tokens: 2108,
      cache_read_tokens: read,
      total_tokens: 4652
    }
    const parse = (v: unknown) =>
      providerUsage('antigravity', result({ event: 'result', result: { usage: v } }))
    assert.deepEqual(parse(usage), {
      source: 'provider',
      input: 2223,
      output: 2429,
      reasoning: 2108,
      read,
      total: 4652
    })
    assert.equal(parse({ ...usage, total_tokens: undefined })?.total, undefined)
    assert.equal(parse({ ...usage, total_tokens: 20 })?.total, undefined)
    assert.equal(parse({ ...usage, cache_read_tokens: 11981, total_tokens: 4651 })?.total, undefined)
  }
})
test('Antigravity uses the supplied total without guessing thinking-token arithmetic', () => {
  const reply = (total_tokens?: number) =>
    result({
      event: 'result',
      result: {
        usage: {
          input_tokens: 888,
          cache_read_tokens: 827,
          output_tokens: 11,
          thinking_tokens: 40,
          total_tokens
        }
      }
    })
  assert.deepEqual(providerUsage('antigravity', reply(939)), {
    source: 'provider',
    total: 939,
    input: 888,
    output: 11,
    reasoning: 40,
    read: 827
  })
  assert.equal(providerUsage('antigravity', reply())?.total, undefined)
  assert.equal(providerUsage('antigravity', reply(10))?.total, undefined)
})
test('Malformed counts cannot become a price, a free request or a valid denominator', () => {
  for (const n of [0, -1, 1.3, Number.MAX_SAFE_INTEGER, NaN, null, '100']) {
    const u = providerUsage(
      'codex',
      result({ type: 'turn.completed', usage: { input_tokens: n, output_tokens: 0 } })
    )
    assert.equal(u?.total, undefined)
  }
  const a = totals([row({ usage: undefined }), row({ usage: { source: 'provider', read: 42 } })])
  assert.equal(a.known, 0)
  assert.equal(a.usd, null)
  assert.equal(a.tokens, null)
})
test('Implementation token receipts require one exact local dispatch in its workspace and time window', () => {
  const id = randomUUID()
  const usage = (...sessions: unknown[]) =>
    sessionUsage({ sessions }, 'test', 'codex', id, now, now + 2000)
  assert.deepEqual(usage(session(id)), { source: 'session', total: 617 })
  assert.equal(usage(session(id), session(id, { sessionId: 'b' })), undefined)
  for (const change of [
    { workspaceId: 'neighbor' },
    { hostId: 'remote' },
    { agent: 'claude' },
    { totalTokens: 0 },
    { totalTokens: 2.4 },
    { title: dispatchTitle(id) + 'X' },
    { createdAt: now - 20000 },
    { updatedAt: now + 15000 },
    { title: 'Governor work' }
  ]) {
    assert.equal(usage(session(id, change)), undefined)
  }
  assert.equal(usage(session(randomUUID())), undefined)
})
test('Workspace projection is local, deduplicated, bounded by activity and never exposes title, id or branch', () => {
  const r = impl()
  const items = [
    session(r.id),
    session(r.id),
    session('other', { sessionId: 'another', totalTokens: 0 }),
    session('old', { sessionId: 'prev', updatedAt: now - 50 }),
    session('remote', { workspaceId: 'else', sessionId: 'remote' })
  ]
  const view = workspaceView({ sessions: items, truncated: true }, 'test', [r], now, now + 1000)
  assert.equal(view.sessions.length, 2)
  assert.equal(view.tokens, 617)
  assert.equal(view.known, 1)
  assert.equal(view.truncated, true)
  assert.equal(view.sessions.filter((s) => s.governor).length, 1)
  assert.doesNotMatch(JSON.stringify(view), /confidential|sessionId|branch|title|another|remote/)
  assert.equal(workspaceView({ sessions: items }, 'neighbor', [r], now).tokens, null)
})
test('Work is grouped by question, attempt ids are idempotent and later updates retain known usage', () => {
  const p = row({ stage: 'plan' }),
    r = impl({ goal: p.id }),
    book: Ledger = { rows: [] }
  assert.equal(putActivity(book, p), true)
  assert.equal(putActivity(book, p), false)
  putActivity(book, r)
  putActivity(book, { ...r, ms: 6000 })
  const d = dashboard(book.rows, 0)
  assert.equal(d.goals.length, 1)
  assert.equal(d.goals[0].calls, 2)
  assert.equal(d.goals[0].tokens, 300)
  assert.equal(d.summary.duration, 8600)
  assert.equal(readLedger({ rows: [r, r, null, { ...r, id: 'bad' }] }).rows.length, 1)
})
test('Compaction trims entire old requests to the encoded byte and event budgets', () => {
  const parent = row(),
    child = impl({ goal: parent.id }),
    recent = row({ at: now + 100 })
  const trimmed = compact({ rows: [parent, child, recent] }, 99999, 2)
  assert.equal(trimmed.trimmed, true)
  assert.deepEqual(trimmed.rows, [recent])
  const big = compact(
    { rows: Array.from({ length: 600 }, () => row({ alias: '한'.repeat(60) })) },
    32000
  )
  assert.ok(big.trimmed && big.rows.length > 0 && Buffer.byteLength(JSON.stringify(big)) <= 32000)
})
test('Only anonymous task classes, masked accounts and optional safe aliases are retained', () => {
  assert.equal(topicFor('private@secret.test 에 로그인해줘'), 'signin')
  assert.equal(label('   작업 이름   '), '작업 이름')
  for (const s of [
    'a@x.com',
    'C:\\Users\\d',
    'foo/bar',
    'password abc',
    'ghp_fakeValue123',
    'https://test.dev'
  ])
    assert.throws(() => label(s), /PRIVATE_LABEL/)
  const fields = who({
    agent: 'codex',
    model: 'test',
    effort: 'medium',
    account: { key: 'ab'.repeat(12), label: 'person@foo' }
  } as Parameters<typeof who>[0])
  assert.equal(fields.account, 'ABAB')
  assert.doesNotMatch(JSON.stringify(fields), /person|foo|ababab/)
})

test('cache counters never inflate totals and input comparisons require earlier comparable data', () => {
  const samples = Array.from({ length: 5 }, (_, i) =>
    row({ at: now - 10 + i, usage: { source: 'provider', input: 1500, read: 3100, total: 1800 } })
  )
  const latest = row({ usage: { source: 'provider', input: 3800, read: 4900, total: 3900 } })
  const summary = totals([...samples, latest])
  assert.equal(summary.tokens, 12900)
  assert.equal(summary.cacheRead, 20400)
  assert.equal(summary.cacheCalls, 6)
  const compare = (all: Activity[]) =>
    object(dashboard(all, 0).goals.find((g) => g.id === latest.id)?.items[0]).inputIncrease
  assert.deepEqual(compare([latest, ...samples]), { baseline: 1500, samples: 5 })
  for (const mismatch of [
    { agent: 'claude' },
    { model: 'other' },
    { depth: 5 },
    { area: 'other' },
    { effort: 'high' },
    { at: now },
    { usage: undefined },
    { stage: 'plan' as const }
  ]) {
    assert.equal(compare([...samples.slice(1), { ...samples[0], ...mismatch }, latest]), undefined)
  }
})
test('linked cost counts the question, planning and retries once and hides partial or ambiguous groups', () => {
  const ask = row(),
    goal = ask.goal,
    run = randomUUID()
  const plan = row({ stage: 'plan', goal })
  const execution = impl({ goal, run, step: 1, attempt: 1, outcome: 'check_failed' })
  const pass = impl({ goal, run, step: 1, attempt: 2 })
  const group = [ask, plan, execution, pass]
  assert.equal(dashboard(group, 0).goals[0].linkedPerPass, 600)
  assert.equal(dashboard(group, 0, undefined, 'execute').goals[0].linkedPerPass, null)
  for (const partial of [
    [ask, pass],
    group.slice(1),
    [ask, plan, execution, { ...pass, usage: undefined }],
    group.slice(0, 3),
    [...group, impl({ goal, run: randomUUID(), step: 2, attempt: 1 })]
  ]) {
    assert.equal(dashboard(partial, 0).goals[0].linkedPerPass, null)
  }
})
test('Measured efficiency includes failed attempts and retries, and stays blank when incomplete', () => {
  const attempts = [impl({ outcome: 'check_failed' }), impl({ attempt: 2 }), impl()]
  const all = totals(attempts)
  assert.equal(all.perPass, 225)
  assert.equal(all.firstPass, 1)
  assert.equal(all.firstTests, 2)
  assert.equal(all.tested, 3)
  assert.equal(all.retry, 1)
  assert.equal(all.recovered, 1)
  assert.equal(totals([...attempts, impl({ usage: undefined })]).perPass, null)
  for (const state of [
    'blocked',
    'reported',
    'environment',
    'unconfirmed',
    'cancelled',
    'limited'
  ] as const) {
    const r = totals([...attempts, impl({ outcome: state })])
    assert.equal(r.perPass, null)
    assert.equal(r.tested, 3)
  }
})
test('Provider-resolved models remain visible without rewarding a different route or a mixed total', () => {
  const resolved = row({ usage: { source: 'provider', model: 'actual', total: 300 } })
  const mixed = row({ usage: { source: 'provider', mixed: true, total: 50 } })
  const data = dashboard([resolved, mixed], 30)
  assert.equal(data.summary.tokens, 350)
  assert.equal(data.models.find((m) => m.mixed)?.tokens, 50)
  assert.equal(data.models.find((m) => !m.mixed)?.model, 'actual')
  assert.equal(data.goals[0].items[0].model, 'example')
  assert.equal(experience([resolved, mixed], area).length, 0)
  assert.deepEqual(
    reportData([resolved, mixed], 30).map((d) => d.model),
    ['actual']
  )
})
test('Estimated prices require coverage for the matching outcomes and never assign a price to a missing receipt', () => {
  const priced = { source: 'provider' as const, total: 125, usd: 0.025 }
  const rows = [
    row({ usage: priced }),
    row({ outcome: 'timeout', usage: priced }),
    impl({ usage: priced })
  ]
  const d = totals(rows)
  assert.equal(d.usdPerReply, 0.05)
  assert.equal(d.usdPerPass, 0.025)
  assert.equal(d.perReply, 250)
  assert.equal(totals([...rows, row()]).usdPerReply, null)
  assert.equal(totals([...rows, impl()]).usdPerPass, null)
  assert.equal(totals([...rows, impl({ outcome: 'reported', usage: priced })]).usdPerPass, null)
})
test('Local topic titles are made from known terms only', () => {
  assert.equal(topicFor('Governor 플러그인을 개선, 보완할 부분이 있는지 확인해줘'), 'governor+review')
  assert.equal(topicFor('비밀요청 https://private.example.com/secret'), 'general')
  assert.equal(topicFor('로그인 화면 버튼의 오류를 수정해줘'), 'signin+ui+bug')
})
test('Delivery, user accuracy, per-positive cost, quota and provider estimates have distinct denominators', () => {
  const a = totals([
    row({ usage: { source: 'provider', usd: 0.33, total: 10 }, feedback: 1 }),
    row({ observed: 2.9, feedback: -1 })
  ])
  assert.equal(a.priced, 1)
  assert.equal(a.usd, 0.33)
  assert.equal(a.positive, 1)
  assert.equal(a.rated, 2)
  assert.equal(a.perPositive, 160)
  assert.equal(a.perReply, 80)
  assert.equal(a.tested, 0)
  const b = totals([row(), row({ outcome: 'timeout', usage: undefined })])
  assert.equal(b.rated, 0)
  assert.equal(b.perReply, null)
  assert.equal(b.timedOut, 1)
  assert.equal(b.replies, 1)
})
test('Periods follow the local calendar, support filters and keep auto planning together with explicit plans', () => {
  const date = new Date(2026, 5, 10, 1).getTime(),
    start = new Date(2026, 5, 10).getTime()
  assert.equal(since(1, date), start)
  assert.equal(since(7, date), new Date(2026, 5, 4).getTime())
  assert.equal(period('7'), 30)
  const rows = [
    row({ at: start, stage: 'auto' }),
    row({ at: start - 1, stage: 'plan' }),
    row({ at: date + 1 }),
    impl({ at: date, kind: 'test' })
  ]
  assert.equal(filtered(rows, 1, 'build', 'plan', date).length, 1)
  assert.equal(filtered(rows, 7, 'build', 'plan', date).length, 2)
  assert.equal(filtered(rows, 0, 'test', 'execute', date).length, 1)
  assert.equal(filtered(rows, 0, undefined, undefined, date).length, 3)
})
test('Routing and recommendations compare sufficient samples only within a role, task, difficulty and root', () => {
  const good = Array.from({ length: 7 }, () => impl({ model: 'good' }))
  const bad = Array.from({ length: 7 }, () => impl({ model: 'bad', outcome: 'check_failed' }))
  const other = [
    impl({ area: 'other' }),
    impl({ at: now - 92 * 86400000 }),
    impl({ attempt: 2 }),
    impl({ outcome: 'blocked' }),
    row({ stage: 'insight' }),
    row({ usage: { source: 'provider', total: 42, mixed: true } })
  ]
  assert.equal(experience(other, area).length, 0)
  const history = experience([...good, ...bad], area)
  const target = {
    agent: 'codex',
    effort: 'medium',
    role: 'execute' as const,
    kind: 'build' as const,
    depth: 2,
    model: 'good'
  }
  assert.equal(adjustment(experience(good.slice(0, 4), area), target, 'quality'), undefined)
  assert.equal(adjustment(history, { ...target, role: 'ask' }, 'quality'), undefined)
  assert.equal(adjustment(history, { ...target, depth: 3 }, 'quality'), undefined)
  assert.equal(adjustment(history, { ...target, kind: 'docs' }, 'quality'), undefined)
  assert.ok(adjustment(history, target, 'quality')!.value > 0)
  assert.ok(adjustment(history, { ...target, model: 'bad' }, 'quality')!.value < 0)
  assert.equal(recommendations([...good, ...bad.slice(0, 4)]).length, 0)
  assert.equal(recommendations([...good, ...bad.map((r) => ({ ...r, area: 'else' }))]).length, 0)
  assert.equal(recommendations([...good, ...bad])[0].winner.model, 'good')
  const cheap = good.map(() => impl({ model: 'cheap', usage: { source: 'session', total: 75 } }))
  assert.equal(recommendations([...cheap, ...good])[0].type, 'tokens')
})
test('Ask compares sustained latency and token differences only at comparable quality and effort', () => {
  const samples = Array.from({ length: 5 }, () =>
    row({ ms: 140000, usage: { source: 'provider', model: 'example', total: 41000 } })
  )
  const target = {
    agent: 'codex',
    model: 'example',
    effort: 'medium',
    role: 'ask' as const,
    kind: 'build' as const,
    depth: 2
  }
  const compare = (change: Partial<Activity>, count = 5, base = samples) => {
    const alternatives = Array.from({ length: count }, () =>
      row({
        model: 'other',
        ms: 60000,
        usage: { source: 'provider', model: 'other', total: 16000 },
        ...change
      })
    )
    return adjustment(experience([...base, ...alternatives], area), target, 'balanced')?.value ?? 0
  }
  assert.equal(compare({}, 4), 0)
  const equalDepth = compare({})
  assert.ok(equalDepth < compare({ effort: 'low' }))
  assert.ok(equalDepth < compare({ usage: undefined }))
  assert.ok(equalDepth < compare({ ms: 120000 }))
  assert.ok(
    equalDepth <
      compare(
        { feedback: -1 },
        5,
        samples.map((r) => ({ ...r, feedback: 1 }))
      )
  )
})
test('History influences a tie within the allowed catalog and never overrides a pin or a blocked provider', () => {
  const history = experience(
    Array.from({ length: 9 }, () => [
      impl({ model: 'good' }),
      impl({ model: 'bad', outcome: 'check_failed' })
    ]).flat(),
    area
  )
  const providers = [
    {
      id: 'codex',
      name: 'Codex',
      remaining: 85,
      reset: null,
      primary: true,
      unavailable: false,
      models: ['bad', 'good'].map((id) => ({ id, label: id, efforts: ['medium'], primary: false }))
    }
  ]
  const request = {
    lang: 'en' as const,
    kind: 'build' as const,
    goal: 'Build a form',
    risk: false,
    providers,
    policy: preferences({}),
    stats: []
  }
  assert.equal(routeFor(request)?.model, 'bad')
  const chosen = routeFor({ ...request, experience: history })
  assert.equal(chosen?.model, 'good')
  assert.match(chosen!.reason, /9 similar calls/)
  assert.equal(
    routeFor({
      ...request,
      experience: history,
      policy: preferences({ agent: 'codex', model: 'bad' })
    })?.model,
    'bad'
  )
  assert.equal(
    routeFor({ ...request, experience: history, policy: preferences({ blocked: ['codex'] }) }),
    null
  )
})
test('AI output is never fed back as an outcome, and the report has no per-request fields or local names', () => {
  const r = row({ area: 'private-area', account: 'FFFF', alias: 'business name', topic: 'signin' })
  const input = reportData([r, row({ stage: 'insight' })], 30)
  assert.equal(input.length, 1)
  assert.equal(input[0].calls, 1)
  const text = reportPrompt(input, 'ko')
  for (const secret of [r.id, r.area, 'FFFF', r.alias!, r.topic, String(r.at)])
    assert.ok(!text.includes(secret))
  assert.match(text, /Korean/)
  assert.equal(
    reportData(
      Array.from({ length: 80 }, (_, n) => row({ model: 'm' + n })),
      0
    ).length,
    48
  )
})
function memoryStore() {
  const items = new Map()
  const storage = {
    get: async (k: string) => items.get(k),
    set: async (k: string, v: unknown) => {
      items.set(k, v)
    },
    delete: async (k: string) => {
      items.delete(k)
    }
  }
  return { items, journal: new Journal(storage as OrcaWorkerApi['storage']) }
}
test('Storage links adopted plans, retries, names and feedback and isolates workspaces', async () => {
  const { journal, items } = memoryStore()
  const p = row({ stage: 'plan' }),
    r = impl({ goal: p.id, usage: undefined })
  await journal.remember('a', p)
  await journal.annotate('a', { id: p.id, alias: 'Review' })
  await journal.annotate('a', { id: p.id, vote: 1 })
  await journal.reuse('a', p.id)
  await journal.remember('a', r)
  assert.ok(await journal.reconcile('a', 'test', { sessions: [session(r.id)] }))
  await journal.remember('a', { ...r, ms: 700 })
  const d = await journal.view('a', { days: 0 })
  assert.equal(d.summary.tokens, 767)
  assert.equal(d.summary.adopted, 1)
  assert.equal(d.summary.positive, 1)
  assert.equal(d.summary.reused, 1)
  assert.equal(d.goals[0].items[0].alias, 'Review')
  await journal.annotate('a', { id: p.id, vote: 0 })
  assert.equal((await journal.view('a', {})).summary.rated, 0)
  await assert.rejects(journal.annotate('a', { id: r.id, vote: 1 }), /RECORD_CHANGED/)
  await assert.rejects(journal.annotate('b', { id: p.id, vote: 1 }), /RECORD_CHANGED/)
  assert.equal((await journal.read('b')).rows.length, 0)
  await journal.forget('a')
  assert.equal(items.size, 0)
})
test('An unavailable analytics store cannot break a paid call, resubmit it, or silently overwrite records', async () => {
  let writes = 0
  const storage = {
    get: async () => {
      throw Error('bad')
    },
    set: async () => {
      writes++
    }
  }
  const journal = new Journal(storage as unknown as OrcaWorkerApi['storage'])
  await journal.remember('x', row())
  assert.deepEqual(await journal.learn('x'), [])
  assert.equal(writes, 0)
  await assert.rejects(journal.view('x', {}), /INSIGHTS_STORAGE/)
})
test('A page has ten goals and jumping to a trace locates the right page', async () => {
  const { journal } = memoryStore()
  const rows = Array.from({ length: 24 }, (_, i) => row({ at: now - i }))
  await journal.save('a', { rows })
  const page = await journal.view('a', { find: rows[23].goal })
  assert.equal(page.totalGoals, 24)
  assert.equal(page.goals.length, 4)
  assert.equal(page.offset, 20)
  assert.equal(page.summary.calls, 24)
})

test('The worker scopes reads to the focused workspace, reconciles one dispatch, and clears only Governor data', async () => {
  const path = await mkdtemp(join(tmpdir(), 'governor-analytics-'))
  try {
    const id = 'folder:test'
    const workspace = createHash('sha256')
      .update(JSON.stringify([id, path]))
      .digest('hex')
      .slice(0, 32)
    const r = impl({ usage: undefined })
    const p = row()
    for (const allow of [true, false]) {
      const calls: string[] = []
      const host = mockHost({
        capabilities: [
          'workspace:read',
          'agent:launch',
          'agent:read',
          'storage:own',
          ...(allow ? ['history:read'] : [])
        ],
        storage: { [ledgerKey(workspace)]: JSON.parse(JSON.stringify({ rows: [r, p] })) },
        results: {
          'workspace.readContext': {
            workspaceId: id,
            displayName: 'Test',
            branch: 'main',
            terminals: []
          },
          'workspace.list': {
            workspaces: [
              {
                id,
                name: 'Test',
                kind: 'folder',
                projectId: 'perf',
                path,
                branch: 'main',
                hostId: 'local'
              }
            ],
            truncated: false
          },
          'agent.listSessions': (params: { workspaceId: string; limit: number }) => {
            calls.push(params.workspaceId)
            assert.equal(params.limit, 200)
            return {
              sessions: [
                session(r.id, { workspaceId: id }),
                session(randomUUID(), { workspaceId: id, sessionId: 'external', totalTokens: 400 })
              ],
              truncated: false
            }
          },
          'statusBar.update': { ok: true }
        }
      })
      const app = await mountWorker(worker, { host })
      try {
        const get = async () => object(object(await app.request('insights', { workspace })).data)
        const stale = object(await app.request('insights', { workspace: 'wrong', scope: 'workspace' }))
        assert.equal(stale.code, 'FOCUS_CHANGED')
        assert.equal(calls.length, 0)
        const a = await get()
        assert.equal(a.available, allow)
        assert.equal(object(a.summary).tokens, allow ? 767 : 150)
        assert.equal(object(a.summary).calls, 2)
        const result = object(await app.request('insights', { workspace, scope: 'workspace' }))
        if (allow) {
          assert.equal(object(result.data).tokens, 1017)
          assert.doesNotMatch(JSON.stringify(result.data), /confidential|external|sessionId/)
          assert.deepEqual(calls, [id, id])
        } else {
          assert.equal(result.code, 'NO_HISTORY')
          assert.equal(calls.length, 0)
        }
        const answer = object(await app.request('annotate', { workspace, id: p.id, vote: 1 }))
        assert.equal(answer.ok, true)
        assert.equal(object((await get()).summary).positive, 1)
        assert.equal(object(await app.request('clear', { workspace, history: true })).ok, true)
        assert.equal(object((await get()).summary).calls, 0)
        assert.equal(host.callsOf('agent.launch').length, 0)
      } finally {
        await app.deactivate()
      }
    }
  } finally {
    await rm(path, { force: true, recursive: true })
  }
})
