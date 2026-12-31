import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { roster } from './accounts.ts'
import { binary, runFile } from './local.ts'
import { plannerEnv, selectedLogin, verifyLogin } from './planner-runtime.ts'
import { askOrca, backgroundRequest, plannerAnswer, responseLimit } from './orca-planner.ts'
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
const message = 'Read data only\n--model unintended "quoted" && echo text'
const success = (stdout: string) => ({ code: 0, cut: false, stdout, stderr: '' })
const stream = (...rows: unknown[]) => success(rows.map((r) => JSON.stringify(r)).join('\n'))
const agySuccess = stream(
  { event: 'init' },
  { event: 'result', result: { status: 'SUCCESS', response: 'OK' } }
)
const fakeLogin = {
  activeAccountId: 'acct',
  accounts: [{ id: 'acct', email: 'test@example.test' }],
  currentAccount: { email: 'test@example.test' },
  chatUsesAgy: true,
  agyInstalled: true
}
const agy = plannerRoute({ ...initial, providers: [catalog('antigravity')] })!

function harness(output = agySuccess, probe = 'test@example.test', check = async () => {}) {
  const calls: { args: string[]; input: unknown; cwd: string; ms?: number }[] = []
  let authorized = false
  const port: PlannerPort = {
    file: '/trusted/agy',
    account: async () => fakeLogin,
    permit: async (start) => {
      authorized = true
      try {
        await start()
      } finally {
        authorized = false
      }
    },
    beforeSend: check,
    run: async (file, args, cwd, _ms, input, _signal, env) => {
      assert.equal(file, '/trusted/agy')
      assert.notEqual(cwd, source.path)
      assert.equal(authorized, true)
      assert.equal(env?.AGY_UNIFIED_LOGIN, '1')
      assert.equal(env?.ORCA_AGENT_SESSION_ID, undefined)
      calls.push({ args, input, cwd, ms: _ms })
      return args[0] === 'login' ? success(probe) : output
    }
  }
  return { calls, port, start: (signal?: AbortSignal) => askOrca(port, source, agy, message, signal) }
}

test('planner verifies the login, then runs exactly once in an isolated directory with no Orca UI commands', async () => {
  const h = harness()
  assert.equal(await h.start(), 'OK')
  assert.equal(h.calls.length, 2)
  assert.deepEqual(h.calls[0].args, ['login', '--status'])
  const request = h.calls[1]
  assert.equal(request.cwd, h.calls[0].cwd)
  assert.ok(!existsSync(request.cwd))
  assert.equal(JSON.parse(String(request.input)).message.content[0].text, message)
  assert.ok(!JSON.stringify(request.args).includes('quoted'))
  assert.ok(
    !h.calls.some((c) =>
      c.args.some((v) =>
        ['chat', 'launch', 'send', 'terminal', '--resume', '--continue', '--focus'].includes(v)
      )
    )
  )
  assert.ok(request.args.includes('--no-server'))
  assert.equal(request.args[request.args.indexOf('--print-timeout') + 1], '0s')
  assert.equal(request.ms, responseLimit(agy, message))
  assert.ok(request.args.includes('--sandbox'))
  assert.ok(request.args.includes('--disable-slash-commands'))
})
test('model and reasoning use supported flags, with no question, excerpt or login data in arguments', () => {
  for (const agent of ['codex', 'claude', 'antigravity']) {
    const selected = plannerRoute({ ...initial, providers: [catalog(agent)] })!
    const { args, input } = backgroundRequest(selected, message)
    assert.equal(args[args.indexOf('--model') + 1], selected.model)
    assert.equal(args[args.indexOf('--effort') + 1], selected.effort)
    assert.doesNotMatch(JSON.stringify(args), /quoted|example\.test|acct/)
    assert.ok(input.includes('quoted'))
    if (agent === 'codex') {
      for (const flag of [
        '--ephemeral',
        '--ignore-user-config',
        'read-only',
        '--no-subagents',
        '--no-read-memories',
        '--json'
      ])
        assert.ok(args.includes(flag))
      assert.equal(args.at(-1), '-')
    }
    if (agent === 'claude') {
      assert.ok(args.includes('--no-session-persistence') && args.includes('--restricted'))
      assert.equal(args[args.indexOf('--tools') + 1], '')
    }
    if (agent === 'antigravity') {
      const settings = JSON.parse(args[args.indexOf('--settings') + 1])
      assert.equal(settings.allowNonWorkspaceAccess, false)
      assert.ok(settings.permissions.deny.includes('read_file(*)'))
      assert.ok(settings.permissions.deny.includes('command(*)'))
      assert.ok(!settings.permissions.deny.includes('unsandboxed(*)'))
    }
    assert.equal(
      backgroundRequest({ ...selected, effort: '' }, message).args.includes('--effort'),
      false
    )
  }
  assert.throws(() => backgroundRequest({ ...route, model: '--x' }, message), /ACCOUNT_UNAVAILABLE/)
  assert.throws(() => backgroundRequest(route, 'a'.repeat(48001)), /BRIEF_TOO_LARGE/)
  assert.throws(() => backgroundRequest({ ...route, agent: 'other' }, message), /ACCOUNT_UNAVAILABLE/)
})
test('mismatched accounts, missing runtimes, cancellation and revoked policy never dispatch', async () => {
  for (const address of [
    '',
    'other@example.test',
    'badtest@example.test',
    'test@example.test and other@example.test'
  ]) {
    const h = harness(agySuccess, address)
    await assert.rejects(h.start(), /ACCOUNT_CHANGED/)
    assert.equal(h.calls.length, 1)
    assert.ok(!existsSync(h.calls[0].cwd))
  }
  const missing = harness()
  missing.port.file = ''
  await assert.rejects(missing.start(), /NO_RUNTIME/)
  assert.equal(missing.calls.length, 0)
  const stale = harness()
  stale.port.account = async () => ({ ...fakeLogin, activeAccountId: 'replaced' })
  await assert.rejects(stale.start(), /ACCOUNT_CHANGED/)
  assert.equal(stale.calls.length, 0)
  const changed = harness(agySuccess, undefined, async () => {
    throw Error('GROUP_CHANGED')
  })
  await assert.rejects(changed.start(), /GROUP_CHANGED/)
  assert.equal(changed.calls.length, 1)
  const ac = new AbortController()
  const cancelled = harness(agySuccess, undefined, async () => ac.abort())
  await assert.rejects(cancelled.start(ac.signal), /ABORTED/)
  await assert.rejects(cancelled.start(ac.signal), /ABORTED/)
  assert.equal(cancelled.calls.length, 1)
})
test('cancelling a live request stops its child, discards partial output and cleans up without a retry', async () => {
  const h = harness()
  const original = h.port.run!
  const ac = new AbortController()
  let seen = ''
  h.port.run = async (file, args, cwd, ms, input, signal, env) => {
    const result = await original(file, args, cwd, ms, input, signal, env)
    if (args[0] === 'login') return result
    // A real child waits on stdin. Split a UTF-8 character between replies.
    const script = [
      "process.stdin.once('data', () => {",
      "  const b = Buffer.from(JSON.stringify({ progress: '준비' }) + '\\n')",
      "  const end = b.indexOf('준') + 1",
      '  process.stdout.write(b.subarray(0, end))',
      '  setTimeout(() => process.stdout.write(b.subarray(end)), 20)',
      '})',
      'process.stdin.resume()'
    ].join('\n')
    return runFile(
      binary('node', cwd),
      ['-e', script],
      cwd,
      6000,
      {
        first: 'start\n',
        next: (row) => {
          seen = String(row.progress)
          ac.abort()
          return undefined
        }
      },
      signal
    )
  }
  await assert.rejects(h.start(ac.signal), /ABORTED/)
  assert.equal(seen, '준비')
  assert.equal(h.calls.length, 2)
  assert.ok(!existsSync(h.calls[1].cwd))
})
test('large reviews and high-effort answers can outlast the 120-second panel limit', () => {
  for (const agent of ['codex', 'claude', 'antigravity']) {
    const simple = { ...route, agent, effort: 'low' }
    assert.equal(responseLimit(simple, 'hi'), 120000)
    assert.equal(responseLimit(simple, 'x'.repeat(15183)), 240000)
    assert.equal(responseLimit({ ...simple, effort: 'high' }, 'review'), 240000)
    assert.equal(responseLimit({ ...simple, effort: 'xhigh' }, 'review'), 240000)
  }
})
test('a zero-exit agy timeout cannot be accepted as a complete review, even with partial output', async () => {
  for (const finished_reason of [
    'TIMEOUT',
    'PRINT_TIMEOUT',
    'time_limit',
    'TIMED_OUT',
    'deadline_exceeded'
  ]) {
    const h = harness(
      stream(
        { event: 'step_update', step_update: { text_delta: 'partial' } },
        {
          event: 'result',
          result: { status: 'SUCCESS', response: 'partial', num_turns: 1, finished_reason }
        }
      )
    )
    await assert.rejects(h.start(), /TIMEOUT/)
    assert.equal(h.calls.length, 2)
    assert.ok(!existsSync(h.calls[1].cwd))
  }
  for (const patch of [{ num_turns: 2 }, { finished_reason: 'CANCELED' }, { response: '' }]) {
    assert.throws(
      () =>
        plannerAnswer(
          'antigravity',
          stream({ event: 'result', result: { status: 'SUCCESS', response: 'text', ...patch } })
        ),
      /UNCONFIRMED_ANSWER/
    )
  }
})
test('failure before identity verification never implies the model received the prompt', async () => {
  const h = harness()
  let probes = 0
  h.port.run = async (_file, args) => {
    probes++
    assert.equal(args[0], 'login')
    throw Error('TIMEOUT')
  }
  await assert.rejects(h.start(), /ACCOUNT_UNAVAILABLE/)
  assert.equal(probes, 1)
})
test('A failed account probe does not mark a request as sent or start the model', async () => {
  const h = harness()
  let sent = false
  h.port.sent = () => {
    sent = true
  }
  h.port.account = async () => {
    throw Error('TIMEOUT')
  }
  await assert.rejects(h.start(), /PREFLIGHT_TIMEOUT/)
  assert.equal(sent, false)
  assert.equal(h.calls.length, 0)
})
test('The actual planner only emits progress labels and preserves the original invocation', async () => {
  const h = harness()
  const run = h.port.run!
  const labels: string[] = []
  h.port.progress = (step) => labels.push(step)
  h.port.sent = () => labels.push('sent')
  h.port.run = async (...args) => {
    const result = await run(...args)
    const watch = args[7]
    if (args[1][0] === 'login') assert(!watch)
    else {
      assert(watch)
      watch.output(
        Buffer.from(
          JSON.stringify({ event: 'step_update', step_update: { text_delta: 'private' } }) + '\n'
        )
      )
      watch.output(Buffer.from(agySuccess.stdout))
      assert(watch.terminal(result))
    }
    return result
  }
  assert.equal(await h.start(), 'OK')
  assert.deepEqual(labels, ['sent', 'waiting', 'receiving', 'validating'])
  assert.equal(h.calls.length, 2)
})
test('only verified final output is accepted, never a partial answer or a tool operation', async () => {
  const done = { type: 'turn.completed' }
  const text = { type: 'item.completed', item: { type: 'agent_message', text: 'Final' } }
  const result = { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'Answer' }
  assert.equal(plannerAnswer('codex', stream(text, done)), 'Final')
  assert.equal(plannerAnswer('claude', stream(result)), 'Answer')
  assert.equal(plannerAnswer('antigravity', agySuccess), 'OK')
  for (const failed of [
    stream(text),
    stream(text, { type: 'turn.failed' }),
    stream(text, { type: 'error' }, done),
    stream({ type: 'item.started', item: { type: 'command_execution' } }, text, done),
    stream(text, done, done)
  ]) {
    assert.throws(() => plannerAnswer('codex', failed))
  }
  for (const patch of [
    { is_error: true },
    { num_turns: 2 },
    { permission_denials: [{}] },
    { result: ' ' },
    { subtype: 'error' }
  ]) {
    assert.throws(() => plannerAnswer('claude', stream({ ...result, ...patch })))
  }
  for (const failed of [
    stream({ event: 'result', result: { status: 'ERROR', response: 'Partial' } }),
    { ...agySuccess, code: 1 },
    { ...agySuccess, cut: true },
    success('{"event":"tool_call"}\n' + agySuccess.stdout),
    success('not JSON')
  ]) {
    const h = harness(failed)
    await assert.rejects(h.start())
    assert.equal(h.calls.length, 2)
    assert.ok(!existsSync(h.calls[0].cwd))
  }
})

test('planner processes never inherit another user login, provider override, Orca session or shell command', () => {
  const vars = plannerEnv({
    HOME: 'C:/local',
    CODEX_HOME: 'wrong',
    CLAUDE_CONFIG_DIR: 'wrong',
    OPENAI_API_KEY: 'no',
    GEMINI_API_KEY: 'do not use',
    ANTHROPIC_BASE_URL: 'override',
    ORCA_AGENT_SESSION_ID: 'session',
    ORCA_PAIRING_CODE: 'hidden',
    NODE_OPTIONS: '--require file',
    HTTPS_PROXY: 'http://someone@example.test',
    AGY_UNIFIED_LOGIN: 'wrong'
  })
  assert.deepEqual(vars, { HOME: 'C:/local' })
})
test('uses a verified managed Codex home, rejects other memberships and never asks for credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'governor-profile-'))
  const host = {
    activeAccountId: 'primary',
    accounts: [
      {
        id: 'primary',
        managedHomeRuntime: 'host',
        email: 'a@example.test',
        providerAccountId: 'id-selected'
      }
    ]
  }
  const key = roster('codex', host)[0].key
  const home = join(root, 'codex-accounts', 'primary', 'home')
  const expected = { ...route, account: { ...route.account!, key } }
  try {
    await assert.rejects(selectedLogin(source, expected, host, root), /ACCOUNT_UNAVAILABLE/)
    await mkdir(home, { recursive: true })
    const login = await selectedLogin(source, expected, host, root)
    assert.equal(login.env.CODEX_HOME, home)
    for (const v of ['id-selected', 'another']) {
      const run = () =>
        verifyLogin('codex', login, async (args, conversation) => {
          assert.deepEqual(args, ['app-server', '--listen', 'stdio://'])
          if (typeof conversation === 'string') throw Error('missing probe')
          const q = conversation.next({ id: 1, result: { codexHome: home } })
          assert.ok(q?.includes('account/read') && q.includes('"refreshToken":false'))
          assert.equal(
            conversation.next({
              id: 2,
              result: {
                account: { type: 'chatgpt', email: 'a@example.test' },
                workspaceRouting: { chatgptAccountId: v }
              }
            }),
            null
          )
          return success('')
        })
      if (v === 'id-selected') await run()
      else await assert.rejects(run(), /ACCOUNT_CHANGED/)
    }
    await assert.rejects(
      selectedLogin({ ...source, path: root }, expected, host, root),
      /ACCOUNT_UNAVAILABLE/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('Claude verifies both the profile and organization before sending data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'governor-claude-'))
  const home = join(root, 'claude-profiles', 'one', 'home')
  const record = { id: 'one', email: 'org@example.test', organizationUuid: 'org', home }
  const raw = { accounts: [record], activeAccountId: 'one' }
  const key = roster('claude', raw)[0].key
  const expected = { ...route, agent: 'claude', account: { ...route.account!, key } }
  try {
    await mkdir(home, { recursive: true })
    const login = await selectedLogin(source, expected, raw, root)
    assert.equal(login.env.CLAUDE_CONFIG_DIR, home)
    const check = (change: object) =>
      verifyLogin('claude', login, async (args) => {
        assert.deepEqual(args, ['auth', 'status', '--json'])
        return stream({
          loggedIn: true,
          orgId: 'org',
          email: record.email,
          configDirectory: home,
          ...change
        })
      })
    await check({})
    for (const mismatch of [
      { loggedIn: false },
      { orgId: 'other' },
      { email: 'different@example.test' },
      { configDirectory: root }
    ])
      await assert.rejects(check(mismatch), /ACCOUNT_CHANGED/)
    await assert.rejects(
      selectedLogin(source, expected, { ...raw, accounts: [{ ...record, home: root }] }, root),
      /ACCOUNT_CHANGED/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('missing background tools cannot start a visible planner or change writer availability', async () => {
  const p = await draft({ ...initial, mode: 'auto', planningProviders: [] }, undefined, async () => {
    throw Error('must not run')
  })
  assert.equal(p.plan.source, 'local')
  assert.ok(p.reviews.includes(p.plan.note))
  assert.equal(p.tasks[0].route?.agent, 'codex')
  const other = catalog('claude')
  const r = await draft({ ...initial, planningProviders: [other] }, undefined, async () => 'Result')
  assert.equal(r.plan.plannerRoute?.agent, 'claude')
  assert.equal(r.plan.background, true)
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
