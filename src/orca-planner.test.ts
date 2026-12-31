import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { askOrca, plannerAnswer } from './orca-planner.ts'
import type { PlannerPort } from './orca-planner.ts'
import { plannerRoute, providersFrom, canPlan } from './router.ts'
import { preferences } from './types.ts'
import type { Mode, Provider } from './types.ts'
import { draft } from './planning.ts'

const source = {
  id: 'folder:x',
  path: '/example',
  branch: 'main',
  project: null,
  selector: 'folder:x',
  label: 'Example'
}
const context = {
  stack: ['TypeScript'],
  git: true,
  revision: 'abc',
  dirty: [],
  overlap: [],
  concurrent: 0,
  incomplete: false,
  checks: [],
  paths: ['src/app.ts'],
  hints: []
}
const now = Date.now()
const catalog = (id = 'codex', left = 90) =>
  providersFrom(
    { agents: [{ id, name: id }] },
    [
      {
        agent: id,
        models: [
          { id: 'model-astra', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'mini', efforts: ['low', 'medium'] }
        ]
      }
    ],
    {
      [id]: { activeAccountId: 'acct', accounts: [{ id: 'acct', email: 'test@example.test' }] },
      rateLimits: { [id]: { session: { usedPercent: 100 - left }, updatedAt: now } }
    },
    now
  )[0]
const provider = catalog()
const initial = {
  source,
  context,
  goal: 'Review the code architecture',
  mode: 'ask' as Mode,
  policy: preferences({}),
  providers: [provider],
  lang: 'en' as const,
  stats: []
}
const route = plannerRoute(initial)!
const sessionId = 'chat-example'
const session = 'orca_session_id:' + sessionId
const requestId = 'request-example'
const message = 'Use only this supplied example.\n--flag "quoted" & echo hello'
const entry = (role: string, text: string) => ({ role, text, kind: 'message' })
const history = (prompt = message) => ({
  kind: 'chat',
  orcaSessionId: sessionId,
  agent: 'codex',
  state: 'done',
  limited: false,
  entries: [entry('user', prompt), entry('assistant', 'Final reply')]
})
function harness(override: Record<string, unknown> = {}, guard = async () => {}) {
  const calls: string[][] = []
  let lease = false
  const outputs: Record<string, unknown> = {
    empty: { orcaSessionId: sessionId, kind: 'chat', agent: 'codex', entries: [], limited: false },
    launch: { outcome: { kind: 'structured', handle: session } },
    show: {
      orcaSessionId: sessionId,
      kind: 'chat',
      places: [{ kind: 'chat', agent: 'codex', worktreeId: source.id, hostId: 'local' }]
    },
    rename: {},
    send: { status: 'accepted', receipt: { kind: 'chat', requestId, orcaSessionId: sessionId } },
    wait: { status: 'done', turn: 'own', outcome: 'success', orcaSessionId: sessionId, requestId },
    read: history(),
    ...override
  }
  const port: PlannerPort = {
    permit: async (send) => {
      lease = true
      try {
        await send()
      } finally {
        lease = false
      }
    },
    beforeSend: guard,
    call: async (args) => {
      const command = args[1] === 'read' && args.at(-1) === '1' ? 'empty' : args[1]
      assert.equal(lease, ['launch', 'show', 'empty', 'rename', 'send'].includes(command))
      calls.push(args)
      const result = outputs[command]
      if (result instanceof Error) throw result
      return result
    }
  }
  return {
    port,
    calls,
    run: (signal?: AbortSignal, prompt = message) =>
      askOrca(port, source, route, prompt, 'ask', 'en', signal)
  }
}

test('planner opens only the selected chat, requests its supported effort and submits once after the login check', async () => {
  const { calls, run } = harness()
  assert.equal(await run(), 'Final reply')
  assert.deepEqual(
    calls.map((c) => c[1]),
    ['launch', 'show', 'read', 'rename', 'send', 'wait', 'read']
  )
  assert.deepEqual(calls[0], [
    'agent',
    'launch',
    '--worktree',
    source.selector,
    '--agent',
    'codex',
    '--surface',
    'chat',
    '--model',
    'model-astra',
    '--effort',
    'xhigh'
  ])
  assert.deepEqual(calls[4], ['agent', 'send', session, '--text', message])
  assert.equal(calls[5][2], requestId)
  assert.equal(calls[6][2], session)
  assert.doesNotMatch(JSON.stringify(calls), /example\.test|#|--focus|--retry/)
})
test('no brief is sent after a terminal fallback, an unaddressable tab, a changed login or cancellation', async () => {
  for (const launch of [
    { outcome: { kind: 'terminal', handle: session } },
    { outcome: { kind: 'structured', handle: 'term' } }
  ]) {
    const { calls, run } = harness({ launch })
    await assert.rejects(run(), /CHAT_UNAVAILABLE/)
    assert.equal(calls.length, 1)
  }
  for (const mismatch of [
    { agent: 'claude' },
    { worktreeId: 'elsewhere' },
    { hostId: 'remote' },
    { kind: 'terminal' }
  ]) {
    const wrong = harness({
      show: {
        orcaSessionId: sessionId,
        kind: 'chat',
        places: [{ kind: 'chat', agent: 'codex', worktreeId: source.id, ...mismatch }]
      }
    })
    await assert.rejects(wrong.run(), /CHAT_UNAVAILABLE/)
    assert.equal(wrong.calls.length, 3)
  }
  const fresh = { orcaSessionId: sessionId, kind: 'chat', places: [] }
  assert.equal(await harness({ show: fresh }).run(), 'Final reply')
  await assert.rejects(harness({ show: fresh, empty: history() }).run(), /CHAT_UNAVAILABLE/)
  const x = harness({}, async () => {
    throw Error('ACCOUNT_CHANGED')
  })
  await assert.rejects(x.run(), /ACCOUNT_CHANGED/)
  assert.ok(!x.calls.find((c) => c[1] === 'send'))
  const abort = new AbortController()
  const y = harness({}, async () => abort.abort())
  await assert.rejects(y.run(abort.signal), /ABORTED/)
  assert.equal(
    y.calls.some((c) => c[1] === 'send'),
    false
  )
  const z = harness()
  await assert.rejects(z.run(undefined, '"'.repeat(16000)), /BRIEF_TOO_LARGE/)
  await assert.rejects(z.run(abort.signal), /ABORTED/)
  assert.equal(z.calls.length, 0)
})
test('missing, ambiguous and failed receipts never cause a resend or an unverified read', async () => {
  for (const patch of [
    { send: new Error('TIMEOUT') },
    { send: { status: 'accepted', receipt: { requestId, kind: 'chat', orcaSessionId: 'different' } } },
    { send: { status: 'refused' } },
    { wait: { status: 'timed_out' } },
    { wait: { status: 'unproven' } },
    ...[
      { turn: 'shared' },
      { outcome: 'failure' },
      { orcaSessionId: 'other' },
      { requestId: 'different' }
    ].map((v) => ({
      wait: {
        status: 'done',
        requestId,
        orcaSessionId: sessionId,
        outcome: 'success',
        turn: 'own',
        ...v
      }
    }))
  ]) {
    const { calls, run } = harness(patch)
    await assert.rejects(run())
    assert.equal(calls.filter((c) => c[1] === 'send').length, 1)
    assert.equal(
      calls.some((c) => c[1] === 'read' && c.at(-1) !== '1'),
      false
    )
  }
})
test('only the complete reply to this exact planning turn is accepted', () => {
  const h = history()
  const [user, answer] = h.entries
  for (const patch of [
    { agent: 'other' },
    { orcaSessionId: 'other' },
    { limited: true },
    { kind: 'terminal' },
    { state: 'working' },
    { entries: [answer] },
    { entries: [user, user, answer] },
    { entries: [user, answer, user] },
    { entries: [user, { kind: 'tool' }, answer] },
    { entries: [user, { ...answer, tools: [{}] }] },
    { entries: [user, { ...answer, shortened: true }] },
    { entries: [user, { ...answer, text: '' }] },
    { entries: [entry('user', 'something else'), answer] }
  ])
    assert.throws(
      () => plannerAnswer({ ...h, ...patch }, session, route.agent, message),
      /UNCONFIRMED_ANSWER/
    )
})

test('all four entry points use the planner route independently of the writer and keep its selection visible', async () => {
  for (const mode of ['enhance', 'plan', 'auto', 'ask'] as const) {
    let count = 0
    const p = await draft(
      {
        ...initial,
        mode,
        providers: [provider, catalog('claude')],
        policy: preferences({ agent: 'claude', model: 'mini', effort: 'low', planner: 'codex' })
      },
      undefined,
      async (_, r, prompt) => {
        count++
        assert.equal(r.model, 'model-astra')
        assert.equal(r.effort, 'xhigh')
        assert.ok(r.account && !r.account.change)
        assert.doesNotMatch(prompt, /example\.test|acct|accountId/)
        return mode === 'ask'
          ? 'OK'
          : JSON.stringify({ brief: 'Inspect', steps: [{ work: 'Inspect the UI', title: 'Inspect' }] })
      }
    )
    assert.equal(count, 1)
    assert.equal(p.plan.plannerRoute?.agent, 'codex')
    assert.equal(p.plan.source, 'codex')
    assert.equal(p.tasks[0].route?.agent, 'claude')
    assert.equal(p.tasks[0].route?.effort, 'low')
    assert.doesNotMatch(JSON.stringify(p), /example\.test|acct/)
  }
})
test('quota, stale identities, opt-outs and missing catalogs fail closed before billing; auto requires review', async () => {
  const without = (p: Provider) => plannerRoute({ ...initial, providers: [p] })
  for (const p of [
    { ...provider, models: [] },
    { ...provider, accounts: [] },
    { ...provider, accounts: undefined },
    { ...provider, unavailable: true },
    catalog('codex', 17),
    catalog('other'),
    { ...provider, accounts: provider.accounts!.map((a) => ({ ...a, remaining: null })) },
    { ...provider, accounts: provider.accounts!.map((a) => ({ ...a, held: 80 })) }
  ]) {
    assert.equal(without(p), null)
    assert.equal(canPlan(route, [p], initial.policy), false)
  }
  assert.equal(without(catalog('codex', 18))?.agent, 'codex')
  const unknown = { ...provider, accounts: provider.accounts!.map((a) => ({ ...a, remaining: null })) }
  const pin = preferences({ planner: 'codex' })
  assert.equal(plannerRoute({ ...initial, providers: [unknown], policy: pin })?.remaining, null)
  assert.equal(
    plannerRoute({ ...initial, providers: [unknown], policy: { ...pin, knownOnly: true } }),
    null
  )
  assert.equal(canPlan(route, [provider], preferences({ blocked: ['codex'] })), false)
  assert.equal(canPlan(route, [provider], preferences({ planner: 'local' })), false)
  let sent = 0
  const p = await draft(
    { ...initial, goal: 'Add the print button', providers: [], mode: 'auto' },
    undefined,
    async () => {
      sent++
      return 'bad'
    }
  )
  assert.equal(sent, 0)
  assert.equal(p.plan.source, 'local')
  assert.ok(p.reviews.includes(p.plan.note))
  assert.ok(p.plan.note.includes('Orca'))
})
test('Gemini is not a mini model. A light request and an architectural review use different models and supported efforts', () => {
  const google = {
    ...catalog('antigravity'),
    models: [
      { id: 'gemini-4-neon', label: 'Neon', primary: true, efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-hydrogen', label: 'Hydrogen', primary: false, efforts: ['low', 'medium'] },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator', primary: false, efforts: [] }
    ]
  }
  const pick = (goal: string, providers = [google]) => plannerRoute({ ...initial, goal, providers })
  assert.equal(pick('Fix a typo in README')?.model, 'gemini-4-hydrogen')
  assert.equal(pick('한 줄로 요약해 줘')?.effort, 'low')
  assert.equal(pick('코드 리뷰와 설계 개선')?.effort, 'high')
  assert.equal(pick('결제 마이그레이션 설계')?.effort, 'xhigh')
  assert.equal(pick('문서 오타 수정', [google, catalog('claude')])?.agent, 'claude')
  assert.equal(pick('Analyze a crash', [google, provider])?.agent, 'codex')
  const noEffort = { ...provider, models: provider.models.map((m) => ({ ...m, efforts: [] })) }
  assert.equal(pick('Quick review', [noEffort])?.effort, '')
})
test('a failure or cancellation cannot turn into automatic implementation or a second AI call', async () => {
  let sent = 0
  const p = await draft({ ...initial, mode: 'auto' }, undefined, async () => {
    sent++
    throw Error('TIMEOUT')
  })
  assert.equal(sent, 1)
  assert.equal(p.plan.plannerRoute, undefined)
  assert.ok(p.reviews.some((r) => r.includes('timed out')))
  for (const code of ['GROUP_CHANGED', 'ABORTED', 'FOCUS_CHANGED', 'REVIEW_REQUIRED']) {
    await assert.rejects(
      draft(initial, undefined, async () => {
        throw Error(code)
      }),
      new RegExp(code)
    )
  }
})
