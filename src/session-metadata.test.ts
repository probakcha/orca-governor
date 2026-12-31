import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, mkdir, writeFile, link, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { SessionReader, validSessionId } from './session-metadata.ts'
import { combineSegments, detailKey, localKey, readSessionDetails } from './session-files.ts'
import { workspaceView, dispatchTitle, missingSessions, localUsage } from './meter.ts'
import type { Activity } from './activity.ts'
import { Journal } from './journal.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { object } from './types.ts'
import * as worker from './worker.ts'

const workspace = 'folder:fixture'
const folder = join(tmpdir(), 'fixture')
const id = randomUUID()
const start = Date.now() - 160000
const stamp = (ms: number) => new Date(start + ms).toISOString()
const metadata = (cwd = folder) => ({ type: 'session_meta', timestamp: stamp(0), payload: { cwd, id } })
const settings = (model: string, effort = 'high') => ({
  type: 'turn_context',
  payload: { model, effort, cwd: folder }
})
const count = (total: number, last: number, t = 200) => ({
  timestamp: stamp(t),
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: last } }
  }
})
const codexUsage = (value: number, model = 'm', response_id = 'resp') => ({
  type: 'token_usage_record',
  payload: { model, thread_id: id, response_id, usage: { total_tokens: value } }
})
const claude = (model: string, effort: string, tokens: number, mid = 'm1') => ({
  type: 'assistant',
  timestamp: stamp(0),
  cwd: folder,
  sessionId: id,
  effort,
  message: {
    id: mid,
    model,
    content: 'sensitive information',
    usage: {
      input_tokens: tokens,
      output_tokens: 20,
      cache_creation_input_tokens: 30,
      cache_read_input_tokens: 60
    }
  }
})
const agy = (model: string, index = 0) => ({
  created_at: stamp(index),
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  step_index: index,
  model,
  input_tokens: 80,
  output_tokens: 12,
  cache_read_tokens: 61,
  content: 'private'
})
const session = (agent: string, extra = {}) => ({
  agent,
  workspaceId: workspace,
  sessionId: id,
  hostId: 'local',
  title: 'do not leak',
  createdAt: start,
  updatedAt: start + 5000,
  messageCount: 3,
  running: false,
  totalTokens: 0,
  ...extra
})
const read = (provider: string, ...values: unknown[]) => {
  const r = new SessionReader(provider, id, folder)
  for (const v of values) r.accept(typeof v === 'string' ? v : JSON.stringify(v))
  return r.finish()
}
const ref = { agent: 'codex', first: start, last: start + 5000, id, tokens: null, dates: [start] }
test('Codex uses each cumulative token delta once, including returns to earlier reasoning settings', () => {
  const facts = read(
    'codex',
    metadata(),
    settings('gpt-test', 'low'),
    codexUsage(90, 'gpt-test'),
    count(90, 90),
    count(90, 90),
    settings('gpt-test', 'persistent'),
    count(200, 110),
    settings('gpt-2', 'medium'),
    count(215, 15),
    settings('gpt-test', 'low'),
    count(250, 35)
  )!
  assert.equal(facts.changes, 3)
  assert.deepEqual(facts.parts, [
    { model: 'gpt-test', effort: 'low', segments: 2, tokens: 125 },
    { model: 'gpt-test', effort: 'persistent', segments: 1, tokens: 110 },
    { model: 'gpt-2', effort: 'medium', segments: 1, tokens: 15 }
  ])
  assert.equal(facts.total, 250)
  assert.equal(facts.lastRoute, 'gpt-test|low')
})
test('Non-model settings do not erase active effort, unknown effort stays empty, null rate-limit pings never count', () => {
  const facts = read(
    'codex',
    metadata(),
    settings('m', 'xhigh'),
    {
      type: 'event_msg',
      payload: { type: 'thread_settings_applied', thread_settings: { other: true } }
    },
    count(55, 55),
    { type: 'event_msg', payload: { type: 'token_count', info: null } },
    settings('new-model', 'untrusted effort'),
    count(73, 18)
  )!
  assert.equal(facts.parts[0].effort, 'xhigh')
  assert.equal(facts.parts[1].effort, '')
  assert.equal(facts.total, 73)
})
test('Response-only logs deduplicate ids and later usage counters supersede partial copies', () => {
  const facts = read(
    'codex',
    metadata(),
    settings('m'),
    codexUsage(42),
    codexUsage(42),
    codexUsage(60),
    codexUsage(11, 'm', 'other')
  )!
  assert.equal(facts.total, 71)
  assert.equal(facts.parts[0].effort, 'high')
})
test('Never count inherited history or sum inconsistent snapshots on resumed sessions', () => {
  const early = read('codex', metadata(), settings('m'), count(80, 80))!
  const late = read(
    'codex',
    { ...metadata(), timestamp: stamp(400) },
    settings('m', 'low'),
    count(110, 30, 450)
  )!
  const good = combineSegments(ref, [late, early])!
  assert.equal(good.tokens, 110)
  assert.equal(good.changes, 1)
  assert.equal(good.parts[1].tokens, 30)
  assert.equal(combineSegments(ref, [late])?.tokens, null)
  assert.equal(combineSegments(ref, [early, early])?.tokens, null)
  assert.equal(combineSegments({ ...ref, tokens: 130 }, [early, late])?.tokens, null)
  const broken = read('codex', metadata(), settings('m'), count(80, 80), count(2, 2))!
  assert.equal(broken.total, null)
  assert.ok(broken.partial)
})
test('A model switch can be measured only when the record and its scope are valid', () => {
  const ok = [metadata(), settings('m'), count(20, 20)]
  assert.equal(read('codex', ...ok, '{"truncated"')?.total, null)
  assert.equal(read('codex', metadata(folder + '-other'), settings('m'), count(40, 40)), undefined)
  assert.equal(
    read('codex', { type: 'session_meta', payload: { id: randomUUID(), cwd: folder } }, settings('m')),
    undefined
  )
  assert.equal(
    read('codex', metadata(), {
      type: 'response_item',
      payload: { text: JSON.stringify(settings('faked')) }
    }),
    undefined
  )
  assert.equal(
    read('codex', metadata(), settings('person@secret.test', 'secret'))?.parts[0]?.model,
    undefined
  )
  assert.equal(validSessionId('../not-a-session'), false)
})
test('Claude streamed fragments take maxima per bucket. A model name is never inferred from tool text', () => {
  const first = claude('claude-test', 'low', 14)
  const copy = claude('claude-test', 'low', 8)
  copy.message.usage.output_tokens = 40
  const stats = read(
    'claude',
    first,
    copy,
    claude('claude-next', 'max', 9, 'm2'),
    { ...claude('ignore', 'medium', 800, 'm3'), isSidechain: true },
    { type: 'user', message: { model: 'fake' } }
  )!
  assert.equal(stats.total, 14 + 40 + 30 + 60 + 9 + 20 + 30 + 60)
  assert.equal(stats.changes, 1)
  assert.equal(stats.parts.length, 2)
  assert.doesNotMatch(JSON.stringify(stats), /sensitive|private|ignore|fake|fixture/)
  assert.equal(read('claude', { ...first, sessionId: randomUUID() }), undefined)
  assert.equal(read('claude', { ...first, cwd: folder + '-neighbor' }), undefined)
})
test('Antigravity planner responses split recognized effort variants and keep cache reads out of the total', () => {
  const a = agy('gemini-4-test-high')
  const facts = read(
    'antigravity',
    a,
    a,
    agy('gemini-4-test:low', 1),
    { ...agy('custom', 2), total_tokens: 135 },
    { ...agy('bad', 3), source: 'USER_EXPLICIT' }
  )!
  assert.equal(facts.total, 92 + 92 + 135)
  assert.equal(facts.changes, 2)
  assert.deepEqual(
    facts.parts.map((x) => [x.model, x.effort]),
    [
      ['gemini-4-test', 'high'],
      ['gemini-4-test', 'low'],
      ['custom', '']
    ]
  )
  assert.equal(read('antigravity', { ...a, conversation_id: randomUUID() }), undefined)
})
test('Governor badges need one distinct session matching agent, workspace, dispatch marker and launch time', () => {
  const a = {
    id: randomUUID(),
    agent: 'codex',
    stage: 'execute',
    at: start,
    ms: 7000,
    model: 'planned',
    effort: 'medium'
  } as Activity
  const row = session('codex', { title: dispatchTitle(a.id) + ' • project', totalTokens: 120 })
  const view = (...sessions: unknown[]) => workspaceView({ sessions }, workspace, [a], 0)
  const recorded = view(row, { ...row, totalTokens: 0 }).sessions[0]
  assert.equal(recorded.source, 'assigned')
  assert.equal(recorded.effort, 'medium')
  assert.equal(recorded.model, 'planned')
  assert.equal(view(row, { ...row, sessionId: randomUUID() }).sessions[0].source, 'unknown')
  assert.equal(view({ ...row, agent: 'claude' }).sessions[0].governor, false)
  assert.equal(view({ ...row, createdAt: start - 9000 }).sessions[0].governor, false)
  assert.equal(view({ ...row, title: 'Governor backup' }).sessions[0].source, 'unknown')
  assert.equal(view({ ...row, workspaceId: 'another' }).sessions.length, 0)
  assert.doesNotMatch(JSON.stringify(view(row)), /project|title|sessionId|workspaceId/)
})
test('Actual model is shown alongside requested settings. Only recorded per-setting usage is attributed', () => {
  const a = {
    id: randomUUID(),
    agent: 'codex',
    stage: 'execute',
    at: start,
    ms: 7000,
    model: 'planned',
    effort: 'medium'
  } as Activity
  const r = session('codex', { title: dispatchTitle(a.id) })
  const reading = combineSegments(ref, [
    read('codex', metadata(), settings('m'), count(30, 30), settings('n', 'low'), count(60, 30))!
  ])!
  const d = workspaceView({ sessions: [r, { ...r, totalTokens: 60 }] }, workspace, [a], 0, Date.now(), {
    entries: new Map([[localKey('codex', id), reading]]),
    limited: false
  })
  assert.equal(d.sessions.length, 1)
  assert.equal(d.sessions[0].model, 'n')
  assert.equal(d.sessions[0].effort, 'low')
  assert.equal(d.sessions[0].source, 'provider')
  assert.deepEqual(d.sessions[0].assigned, { model: 'planned', effort: 'medium' })
  assert.equal(d.models.length, 2)
  assert.equal(d.tokens, 60)
  assert.equal(
    d.models.reduce((n, v) => n + v.tokens, 0),
    60
  )
  assert.equal(d.identified, 1)
})

const temporary = async (run: (home: string, app: string) => Promise<void>) => {
  const temp = await mkdtemp(join(tmpdir(), 'governor-metadata-'))
  try {
    await run(join(temp, 'home'), join(temp, 'app'))
  } finally {
    await rm(temp, { force: true, recursive: true })
  }
}
const fileFor = (home: string, sid = id) =>
  join(
    home,
    '.codex',
    'sessions',
    ...stamp(0).slice(0, 10).split('-'),
    'rollout-2026-12-31T12-00-00-' + sid + '.jsonl'
  )
const save = async (file: string, rows: unknown[]) => {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, rows.map((x) => JSON.stringify(x)).join('\n'))
}
const dispatch: Activity = {
  id: randomUUID(),
  run: randomUUID(),
  goal: randomUUID(),
  at: start,
  ms: 7000,
  step: 1,
  stage: 'execute',
  outcome: 'verified',
  kind: 'test',
  depth: 2,
  area: 'test',
  topic: 'shipping',
  agent: 'antigravity',
  model: 'planned',
  effort: 'medium'
}
const header = dispatchTitle(dispatch.id) + ' • part 1/1\nprivate goals'
const result =
  'GOVERNOR_RESULT ' +
  JSON.stringify({
    attempt: dispatch.id,
    run: dispatch.run,
    part: 1,
    status: 'done',
    summary: 'private content'
  })
const question = {
  type: 'USER_INPUT',
  source: 'USER_EXPLICIT',
  status: 'DONE',
  created_at: stamp(0),
  content: '<USER_REQUEST>\n' + header + '\n</USER_REQUEST>'
}
const finish = { ...agy('gemini-4-test-high', 2), status: 'DONE', content: 'private\n' + result }
const rawSession = session('antigravity', { running: true })
const history = { sessions: [rawSession] }
test('A renamed, stale-running session can fill one finished dispatch once using both markers, without copying text', () =>
  temporary(async (home, app) => {
    await save(
      join(
        home,
        '.gemini',
        'antigravity-cli',
        'brain',
        id,
        '.system_generated',
        'logs',
        'transcript_full.jsonl'
      ),
      [question, { ...agy('gemini-4-test-high', 1), status: 'DONE' }, finish, finish]
    )
    const candidates = missingSessions(
      {
        sessions: [
          rawSession,
          session('codex'),
          session('antigravity', { hostId: 'remote' }),
          session('antigravity', { workspaceId: 'neighbor' }),
          session('antigravity', { updatedAt: start + 20000 }),
          session('antigravity', { sessionId: 'invalid' })
        ]
      },
      workspace,
      [dispatch]
    )
    assert.deepEqual(candidates, history)
    const details = await readSessionDetails(candidates, workspace, folder, undefined, { home, app })
    const expected = {
      source: 'local',
      model: 'gemini-4-test',
      effort: 'high',
      input: 160,
      output: 24,
      read: 122,
      total: 184
    }
    assert.deepEqual(localUsage(history, workspace, dispatch, details), expected)
    const view = workspaceView(history, workspace, [dispatch], 0, Date.now(), details)
    assert.equal(view.sessions[0].governor, true)
    assert.equal(view.tokens, 184)
    assert.ok(!JSON.stringify(view).includes(dispatch.id))
    let writes = 0,
      store: unknown = { rows: [dispatch] }
    const journal = new Journal({
      get: async () => structuredClone(store),
      set: async (_key: string, value: unknown) => {
        store = value
        writes++
      }
    } as unknown as OrcaWorkerApi['storage'])
    assert.equal(await journal.reconcile('fixture', workspace, history), false)
    assert.equal(await journal.reconcile('fixture', workspace, history, details), true)
    assert.equal(await journal.reconcile('fixture', workspace, history, details), false)
    assert.equal(writes, 1)
    const ledger = await journal.read('fixture')
    assert.deepEqual(ledger.rows[0].usage, expected)
    assert.doesNotMatch(
      JSON.stringify(store),
      /do not leak|private|USER_REQUEST|GOVERNOR_RESULT|sessionId/
    )
    assert.ok(!JSON.stringify(store).includes(id))
    assert.equal(missingSessions(history, workspace, ledger.rows).sessions.length, 0)
    for (const change of [
      { step: 2 },
      { run: randomUUID() },
      { id: randomUUID() },
      { agent: 'codex' },
      { outcome: 'unconfirmed' as const },
      { outcome: 'failed' as const },
      { outcome: 'cancelled' as const },
      { at: start - 30000 },
      { usage: { source: 'provider' as const, total: 1 } }
    ])
      assert.equal(localUsage(history, workspace, { ...dispatch, ...change }, details), undefined)
    for (const change of [
      { hostId: 'remote' },
      { workspaceId: 'neighbor' },
      { agent: 'claude' },
      { totalTokens: 100 },
      { createdAt: start - 6000 },
      { updatedAt: start + 13000 },
      { title: dispatchTitle(randomUUID()) },
      { title: dispatchTitle(dispatch.id) + 'X' }
    ])
      assert.equal(
        localUsage({ sessions: [{ ...rawSession, ...change }] }, workspace, dispatch, details),
        undefined
      )
    assert.equal(
      localUsage({ sessions: [rawSession, rawSession] }, workspace, dispatch, details),
      undefined
    )
    assert.equal(localUsage(history, workspace, dispatch, { ...details, limited: true }), undefined)
    const native = {
      sessions: [session('antigravity', { title: dispatchTitle(dispatch.id), totalTokens: 999 })]
    }
    assert.equal(missingSessions(native, workspace, [dispatch]).sessions.length, 0)
  }))
test('Only a single complete provider turn can prove local usage. Tool text, extra turns and broken logs do not', () => {
  for (const values of [
    [finish],
    [question],
    [question, { ...finish, status: 'RUNNING' }],
    [question, { ...finish, created_at: null }],
    [question, { ...finish, model: '' }],
    [{ ...question, created_at: null }, finish],
    [question, { ...finish, content: result.replace(dispatch.id, randomUUID()) }],
    [question, { ...finish, content: result.replace('"part":1', '"part":2') }],
    [question, { ...finish, type: 'GENERIC' }],
    [question, { ...finish, content: 'Quoted ' + result }],
    [{ ...question, content: 'Example\n' + header }, finish],
    [question, finish, question],
    [question, finish, agy('other', 3)],
    [question, '{', finish],
    [question, finish, '{'],
    [question, { ...finish, content: 'GOVERNOR_RESULT {' }],
    [{ ...question, source: 'TOOL' }, finish]
  ])
    assert.equal(read('antigravity', ...values)?.dispatch, undefined)
  const detail = combineSegments({ ...ref, agent: 'antigravity' }, [
    read('antigravity', question, { ...finish, created_at: stamp(30000) })!
  ])!
  assert.equal(
    localUsage(history, workspace, dispatch, {
      entries: new Map([[localKey('antigravity', id), detail]]),
      limited: false
    }),
    undefined
  )
})
test('Codex and Claude require their own typed user and final message events', () => {
  const msg = (type: string, message: string) => ({
    type: 'event_msg',
    timestamp: stamp(100),
    payload: { type, message }
  })
  const codex = [metadata(), settings('gpt-test'), msg('user_message', header), count(120, 120)]
  assert.equal(read('codex', ...codex, msg('agent_message', result))?.dispatch?.attempt, dispatch.id)
  assert.equal(read('codex', ...codex, msg('tool_output', result))?.dispatch, undefined)
  const user = {
    type: 'user',
    sessionId: id,
    cwd: folder,
    timestamp: stamp(0),
    message: { content: header }
  }
  const answer = claude('claude-test', 'high', 10)
  answer.message.content = result
  assert.equal(read('claude', user, answer)?.dispatch?.attempt, dispatch.id)
  assert.equal(read('claude', user, { ...answer, isSidechain: true })?.dispatch, undefined)
  assert.equal(read('claude', user, answer, user)?.dispatch, undefined)
})
test('Discovery reads only UUID files from local, in-scope sessions, deduplicates snapshots and supports cancellation', () =>
  temporary(async (home, app) => {
    const file = fileFor(home)
    await save(file, [
      metadata(),
      { type: 'user', text: '개인'.repeat(50000) },
      settings('m'),
      count(32, 32)
    ])
    const inspect = async (rows: unknown[], signal?: AbortSignal) =>
      readSessionDetails({ sessions: rows }, workspace, folder, signal, { home, app })
    const row = session('codex')
    for (const invalid of [
      { hostId: 'remote' },
      { workspaceId: 'wrong' },
      { sessionId: '../../outside' },
      { sessionId: randomUUID() },
      { agent: 'sql' }
    ]) {
      assert.equal((await inspect([{ ...row, ...invalid }])).entries.size, 0)
    }
    const older = await readSessionDetails(
      { sessions: [row] },
      workspace,
      folder,
      undefined,
      { home, app },
      row.updatedAt + 1
    )
    assert.equal(older.entries.size, 0)
    const d = await inspect([row, row])
    assert.equal(d.entries.size, 1)
    assert.equal(d.entries.get(localKey('codex', id))?.tokens, 32)
    assert.equal((await inspect([row], AbortSignal.abort())).entries.size, 0)
    const publicView = workspaceView({ sessions: [row] }, workspace, [], 0, Date.now(), d)
    assert.doesNotMatch(JSON.stringify(publicView), /개인|fixture|not leak|jsonl/)
  }))
test('Discovery rejects hard links and linked directories even for a correct session id', () =>
  temporary(async (home, app) => {
    const outside = join(app, 'else', 'not-a-session')
    await save(outside, [metadata(), settings('m'), count(900, 900)])
    const r = { sessions: [session('codex')] }
    const target = fileFor(home)
    await mkdir(dirname(target), { recursive: true })
    await link(outside, target)
    assert.equal(
      (await readSessionDetails(r, workspace, folder, undefined, { home, app })).entries.size,
      0
    )
    const redirected = join(app, 'other')
    await mkdir(redirected, { recursive: true })
    await symlink(
      join(home, '.codex'),
      join(redirected, '.codex'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await rm(target)
    await save(target, [metadata(), settings('other'), count(30, 30)])
    assert.equal(
      (await readSessionDetails(r, workspace, folder, undefined, { home: redirected, app })).entries
        .size,
      0
    )
  }))
test('Large or incomplete files cannot fabricate per-model token totals', () =>
  temporary(async (home, app) => {
    const target = fileFor(home)
    await save(target, [
      metadata(),
      { type: 'event_msg', text: 'x'.repeat(2100000) },
      settings('m'),
      count(30, 30)
    ])
    const r = { sessions: [session('codex', { totalTokens: 77 })] }
    const d = await readSessionDetails(r, workspace, folder, undefined, { home, app })
    assert.ok(d.entries.get(localKey('codex', id))?.partial)
    const view = workspaceView(r, workspace, [], 0, Date.now(), d)
    assert.equal(view.tokens, 77)
    assert.equal(view.models.length, 0)
  }))
test('Read the matching Claude project and Antigravity slot, once per session, even with a short transcript copy', () =>
  temporary(async (home, app) => {
    const bucket = folder.replace(/[^a-zA-Z0-9]/g, '-')
    await save(join(home, '.claude', 'projects', bucket, id + '.jsonl'), [
      claude('claude-example', 'medium', 20)
    ])
    const logs = join(app, 'agy-sessions', 'a'.repeat(32), 'brain', id, '.system_generated', 'logs')
    await save(join(logs, 'transcript_full.jsonl'), [agy('gemini-example-low')])
    await save(join(logs, 'transcript.jsonl'), [agy('gemini-example-low')])
    const d = await readSessionDetails(
      { sessions: [session('claude'), session('antigravity')] },
      workspace,
      folder,
      undefined,
      { home, app }
    )
    assert.equal(d.entries.get(localKey('claude', id))?.tokens, 130)
    assert.equal(d.entries.get(localKey('antigravity', id))?.tokens, 92)
    const late = await readSessionDetails(
      { sessions: [session('antigravity', { createdAt: start - 990000, updatedAt: start - 800000 })] },
      workspace,
      folder,
      undefined,
      { home, app }
    )
    assert.equal(late.entries.size, 0)
  }))
test('Opt-in is workspace specific, revocable, and Governor skips session reads without a missing execution', () =>
  temporary(async (path, appPath) => {
    await mkdir(path, { recursive: true })
    await mkdir(appPath, { recursive: true })
    const spaces = [path, appPath].map((dir, n) => ({
      id: 'folder:fixture' + n,
      name: 'Test',
      kind: 'folder',
      projectId: 'p',
      path: dir,
      branch: 'main',
      hostId: 'local'
    }))
    let active = 0
    const key = () =>
      createHash('sha256')
        .update(JSON.stringify([spaces[active].id, spaces[active].path]))
        .digest('hex')
        .slice(0, 32)
    const first = key()
    let lookups = 0,
      unavailable = false
    const host = mockHost({
      results: {
        'workspace.readContext': () => ({
          workspaceId: spaces[active].id,
          displayName: 'Test',
          branch: 'main',
          terminals: []
        }),
        'workspace.list': { workspaces: spaces, truncated: false },
        'agent.listSessions': () => {
          lookups++
          if (unavailable) throw Error('offline')
          return { sessions: [], truncated: false }
        },
        'statusBar.update': { ok: true }
      }
    })
    const app = await mountWorker(worker, { host })
    try {
      const view = async (scope = 'workspace') =>
        object(object(await app.request('insights', { workspace: key(), scope })).data)
      const consent = async (enabled: boolean, value: boolean, w = key()) =>
        object(await app.request('sessionDetails', { workspace: w, enabled, consent: value }))
      assert.equal((await view()).enabled, false)
      assert.equal((await consent(true, false)).code, 'SESSION_CONSENT')
      assert.equal((await consent(true, true)).ok, true)
      assert.equal((await view()).enabled, true)
      await view('governor')
      assert.equal(lookups, 2)
      active = 1
      assert.equal((await view()).enabled, false)
      assert.notEqual(detailKey(key()), detailKey(first))
      assert.equal((await consent(true, true, first)).code, 'FOCUS_CHANGED')
      active = 0
      unavailable = true
      const offline = await view()
      assert.equal(offline.historyError, true)
      assert.equal(offline.enabled, true)
      assert.equal(offline.sessions, undefined)
      assert.equal((await consent(false, false)).ok, true)
      unavailable = false
      assert.equal((await view()).enabled, false)
      assert.equal(host.callsOf('agent.launch').length, 0)
    } finally {
      await app.deactivate()
    }
  }))
