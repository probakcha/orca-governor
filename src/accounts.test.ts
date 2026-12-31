import { test, mockHost, mountWorker } from 'orca/testing'
import * as worker from './worker.ts'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { start, tick } from './engine.ts'
import type { Port } from './engine.ts'
import { localPlan, prepare } from './planning.ts'
import { initialBook, object } from './types.ts'
import type { Context } from './types.ts'
import assert from 'node:assert/strict'
import { accountsFor, blankGroups, normalizeGroups, groupKey, roster } from './accounts.ts'
import { canRun, chooseAccount, estimate, observe, rememberCost } from './allocation.ts'
import { LaunchGate, checkPolicy, hostBusy } from './gate.ts'
import type { GatePort } from './gate.ts'
import { routeFor, providersFrom, plannerRoute, planningPolicy, canPlan } from './router.ts'
import { preferences } from './types.ts'
import type { Pool, Metric, Allocation, Provider } from './types.ts'

const now = Date.now()
const minute = 60000
function quota(id: string | null, left: number, minutes = 200) {
  return {
    provider: 'codex',
    status: 'ok',
    updatedAt: now,
    session: { usedPercent: 100 - left, resetsAt: now + minutes * minute },
    weekly: { usedPercent: 3, resetsAt: now + 12000 * minute },
    usageMetadata: { readingAccount: { runtime: 'host', accountId: id } }
  }
}
const state = (id: string | null = 'id-one') => ({
  accounts: [
    {
      id: 'id-one',
      managedHomeRuntime: 'host',
      email: 'personal@example.test',
      providerAccountId: 'member-one'
    },
    {
      id: 'id-two',
      managedHomeRuntime: 'host',
      email: 'company@example.test',
      providerAccountId: 'member-two'
    },
    { id: 'linux', managedHomeRuntime: 'wsl', email: 'wsl@example.test' }
  ],
  activeAccountId: id,
  systemDefault: { hasAuth: true, email: 'third@example.test', providerAccountId: 'member-three' }
})
const model = { id: 'gpt-test', label: 'Test', primary: true, efforts: ['medium', 'high'] }
function rows(a = 32, b = 86, id = 'id-one') {
  return {
    codex: state(id),
    rateLimits: {
      codex: id === 'id-one' ? quota('id-one', a, 12) : quota('id-two', b),
      inactiveCodexAccounts: [
        { accountId: 'codex-system-default', rateLimits: quota(null, 56, 50) },
        id === 'id-one'
          ? { accountId: 'id-two', rateLimits: quota('id-two', b) }
          : { accountId: 'id-one', rateLimits: quota('id-one', a, 12) }
      ]
    }
  }
}
function provider(a = 32, b = 86, id = 'id-one'): Provider {
  const p = providersFrom(
    { agents: [{ id: 'codex', name: 'Codex' }] },
    [{ agent: 'codex', models: [model] }],
    rows(a, b, id),
    now
  )
  return p[0]
}
const [one, two, sys] = provider().accounts!.map((a) => a.key)
const group = (strategy: Allocation = 'auto'): Pool => ({
  id: 'public',
  name: 'Examples',
  members: [one, two],
  strategy,
  switching: true,
  floors: {},
  rules: ['weekly', 'remaining']
})
const policy = (pool?: Pool) => ({ ...preferences({}), pool })
function pick(p = provider(), pool?: Pool, sticky = '') {
  return chooseAccount({ provider: p, model, policy: policy(pool), depth: 3, now, sticky })?.account?.key
}
const routing = (pool: Pool, p = provider(7, 90)) =>
  routeFor({
    goal: 'Build a form',
    kind: 'build',
    risk: false,
    policy: policy(pool),
    providers: [p],
    lang: 'en',
    stats: []
  })!

test('only masked, opaque host accounts leave the adapter, including inactive System', () => {
  const data = provider().accounts!
  assert.deepEqual(
    data.map((v) => v.remaining),
    [32, 86, 56]
  )
  assert.equal(data[2].system, true)
  assert.equal(data[1].windows.length, 2)
  assert.equal(new Set([one, two, sys]).size, 3)
  assert.doesNotMatch(JSON.stringify(data), /example\.test|id-one|member-|@|linux|personal|company/)
  assert.equal(roster('codex', state(null)).find((r) => r.active)?.key, sys)
  assert.equal(roster('codex', state('id-two')).find((r) => r.active)?.key, two)
})
test('same identity is not charged twice, a different sign-in invalidates the stored grant', () => {
  const p = state()
  p.systemDefault.email = p.accounts[0].email
  p.systemDefault.providerAccountId = 'member-one'
  assert.equal(roster('codex', p).filter((x) => x.duplicate).length, 1)
  p.accounts[0].email = 'someone@sample.test'
  assert.notEqual(roster('codex', p)[0].key, one)
  assert.notEqual(groupKey('work'), groupKey('personal'))
})
test('Claude per-organization identity and Antigravity shared-login semantics', () => {
  const a = { id: 'a', email: 'alex@example.test', organizationUuid: 'orgA' }
  const c = roster('claude', {
    accounts: [a, { ...a, id: 'b', organizationUuid: 'orgB' }],
    activeAccountId: 'a',
    systemDefaultEmail: a.email,
    systemDefaultOrganizationUuid: 'orgA'
  })
  assert.deepEqual(
    c.map((v) => v.duplicate),
    [false, false, true]
  )
  const ag = accountsFor('antigravity', {
    antigravity: { ...state(), activeAccountId: 'id-two' },
    rateLimits: {}
  })
  assert.ok(ag?.every((v) => !v.canSwitch))
})
test('inactive usage must be fresh, correct for that login and free of auth failures', () => {
  for (const patch of [
    { updatedAt: now - 46 * minute },
    { updatedAt: 0 },
    { error: 'network' },
    { status: 'signed_out' },
    { usageMetadata: { readingAccount: { accountId: 'id-one' } } }
  ]) {
    const raw = rows(3, 98)
    Object.assign(raw.rateLimits.inactiveCodexAccounts[1].rateLimits, patch)
    const accounts = accountsFor('codex', raw, now)!
    assert.equal(accounts[1].remaining, null)
    assert.equal(pick({ ...provider(), accounts }, group()), undefined)
  }
})
test('project pools never expand by accident or permit an unbound planner', () => {
  const approved = group()
  const cfg = normalizeGroups({ pools: [approved], selected: approved.id, revision: 'r1' })
  assert.deepEqual(cfg.pools[0], approved)
  assert.throws(() => normalizeGroups({ ...cfg, selected: 'not-there' }), /INVALID_POOL/)
  for (const members of [[], ['id-one'], [one, one], ['__proto__']]) {
    assert.throws(() => normalizeGroups({ ...cfg, pools: [{ ...approved, members }] }), /INVALID_POOL/)
  }
  const pick = (pool: Pool, p = provider(7, 90)) =>
    plannerRoute({
      policy: policy(pool),
      providers: [p],
      mode: 'ask',
      lang: 'ko',
      stats: [],
      goal: '기능 검토'
    })
  const selected = pick(approved)!
  assert.equal(selected.account?.key, two)
  assert.equal(selected.account?.change, true)
  assert.equal(canPlan(selected, [provider(7, 90)], policy(approved)), false)
  assert.equal(canPlan(selected, [provider(7, 90, 'id-two')], policy(approved)), true)
  assert.equal(canPlan(selected, [provider(7, 11, 'id-two')], policy(approved)), false)
  assert.equal(pick({ ...approved, members: [one] }), null)
  assert.equal(pick({ ...approved, switching: false }), null)
  assert.equal(pick(approved, { ...provider(7, 90), unavailableForSwitch: true }), null)
  assert.equal(pick({ ...approved, floors: { [two]: 89 } }), null)
  assert.throws(() => checkPolicy(policy(approved), blankGroups()), /GROUP_CHANGED/)
  assert.throws(() => checkPolicy({ ...policy(approved), groupRevision: 'r0' }, cfg), /GROUP_CHANGED/)
  checkPolicy({ ...policy(approved), groupRevision: 'r1' }, cfg)
})
test('default is current login only and switching needs both accounts in the group', () => {
  const p = provider(3, 90)
  assert.equal(pick(), one)
  assert.equal(pick(p), undefined)
  assert.equal(pick(p, { ...group(), switching: false }), undefined)
  assert.equal(pick(p, { ...group(), members: [one] }), undefined)
  assert.equal(pick(p, { ...group(), members: [two] }), undefined)
  assert.equal(pick(p, group()), two)
  assert.equal(pick({ ...p, unavailableForSwitch: true }, group()), undefined)
  assert.equal(pick({ ...p, accounts: undefined }, group()), undefined)
})
test('each allocation strategy, stickiness, configurable order and tie breakers', () => {
  const p = provider()
  assert.equal(pick(p, group('economy')), one)
  for (const strategy of ['balanced', 'performance', 'reserve', 'custom'] as Allocation[])
    assert.equal(pick(p, group(strategy)), two)
  assert.equal(pick(p, group('balanced'), one), one)
  assert.equal(pick(p, group('priority')), one)
  assert.equal(pick(p, { ...group('priority'), members: [two, one] }), two)
  assert.equal(pick(p, { ...group('custom'), rules: ['active', 'remaining'] }), one)
  assert.equal(pick(p, { ...group('custom'), rules: ['remaining', 'active'] }), two)
  assert.equal(pick(provider(12, 86), group('economy')), two)
  assert.equal(pick(provider(12, 86), group('auto'), one), two)
  assert.equal(pick(provider(34, 38), group('auto')), one)
})
test('in-flight work and individual floors reduce capacity without reducing the shared floor', () => {
  const p = provider(8, 92)
  assert.equal(pick(p, { ...group(), floors: { [one]: 0, [two]: 95 } }), undefined)
  p.accounts![1].held = 83
  assert.equal(pick(p, group()), undefined)
  p.accounts![1].held = 12
  assert.equal(routing(group(), p).remaining, 80)
})
test('planned inactive route must become active and still have model access after a switch', () => {
  const m = group(),
    r = routing(m)
  assert.equal(r.account?.change, true)
  assert.ok(canRun(r, [provider(7, 90)], policy(m)))
  assert.ok(!canRun(r, [provider(7, 90)], policy(m), true))
  assert.ok(canRun(r, [provider(7, 90, 'id-two')], policy(m), true))
  assert.ok(!canRun(r, [{ ...provider(7, 90, 'id-two'), models: [] }], policy(m), true))
  assert.ok(!canRun(r, [provider(7, 5, 'id-two')], policy(m), true))
})
test('learn from the same account and quota window only, with a bounded sample history', () => {
  const r = routing(group(), provider(90, 40))
  const p = provider(81, 42)
  const a = p.accounts![0]
  assert.equal(observe(r, [p], now), undefined)
  a.updated += 1000
  assert.equal(observe(r, [p], now), 9)
  a.held = 3
  assert.equal(observe(r, [p], now), undefined)
  a.held = 0
  a.windows[0].reset = now + 22 * minute
  assert.equal(observe(r, [p], now), undefined)
  assert.equal(observe(r, [p], now + 15 * minute), undefined)
  const history: Metric = { key: 'k', duration: 180, counts: 3, passed: 2 }
  for (const v of [2, 3]) rememberCost(history, one, v)
  assert.equal(estimate(history, one, 3).cost, 5)
  rememberCost(history, one, 9)
  assert.deepEqual(estimate(history, one, 3), { cost: 9, seconds: 60, samples: 3 })
  assert.equal(estimate(history, two, 3).samples, 0)
  for (let n = 1; n <= 30; n++) rememberCost(history, one, n)
  assert.equal(estimate(history, one, 3).samples, 12)
})
function host() {
  const g = group(),
    r = routing(g),
    cfg = { selected: g.id, pools: [g], revision: '' },
    p = policy(g)
  let active = 'id-one',
    swaps = 0,
    sent = 0,
    recorded = 0
  const args: string[][] = []
  const port: GatePort = {
    policies: async () => cfg,
    providerBusy: () => false,
    host: async () => ({ agents: [], truncated: false }),
    account: async (cmd) => {
      args.push(cmd)
      if (cmd[0] === 'select') {
        active = cmd.at(-1)!
        swaps++
      }
      return state(active)
    },
    safe: async () => {},
    invalidate: () => {},
    changed: async () => {
      recorded++
    },
    refresh: async () => [provider(7, 90, active)]
  }
  const gate = new LaunchGate()
  const run = (
    send = async () => {
      sent++
    }
  ) => gate.withRoute(port, r, p, send)
  return { run, port, r, p, args, cfg, swaps: () => swaps, sent: () => sent, recorded: () => recorded }
}
test('a group-bound planning turn uses the execution gate and rechecks the selected member after a switch', async () => {
  for (const blocked of [false, true]) {
    const x = host()
    const policy = { ...x.p, agent: 'claude', model: 'other', effort: 'low' }
    const route = plannerRoute({
      goal: 'Review a draft',
      mode: 'plan',
      lang: 'en',
      policy,
      stats: [],
      providers: [provider(7, 90)]
    })!
    assert.equal(route.account?.key, two)
    if (blocked) x.port.providerBusy = () => true
    let confirmed = 0
    const run = () =>
      new LaunchGate().withRoute(x.port, route, planningPolicy(policy), async () => {
        assert.ok(canPlan(route, await x.port.refresh(), policy))
        confirmed++
      })
    if (blocked) await assert.rejects(run(), /PROVIDER_BUSY/)
    else await run()
    assert.equal(x.swaps(), blocked ? 0 : 1)
    assert.equal(confirmed, blocked ? 0 : 1)
  }
})
test('an Antigravity chat cannot charge a different restored login or use signed-out model buckets', () => {
  for (const flags of [
    { chatAgySignedOut: true },
    { restoresSelectionAtLaunch: true, selectedAccountId: 'other' }
  ]) {
    const p = providersFrom(
      { agents: [{ id: 'antigravity' }] },
      [{ agent: 'antigravity', models: [{ id: 'gemini-4-neon' }] }],
      {
        antigravity: { ...state(), ...flags },
        rateLimits: {
          antigravity: {
            updatedAt: now,
            session: { usedPercent: 5 },
            buckets: [{ id: 'gemini-5h', usedPercent: 5 }]
          }
        }
      },
      now
    )
    assert.equal(p[0].accounts![0].unavailable, true)
    assert.equal(
      plannerRoute({
        goal: 'Consider this',
        mode: 'plan',
        lang: 'en',
        policy: preferences({ planner: 'antigravity' }),
        providers: p,
        stats: []
      }),
      null
    )
  }
})
test('switch only at launch, using the exact local id and verifying before sending', async () => {
  const x = host()
  await x.run()
  assert.equal(x.swaps(), 1)
  assert.equal(x.sent(), 1)
  assert.equal(x.recorded(), 1)
  assert.deepEqual(
    x.args.find((c) => c[0] === 'select'),
    ['select', '--agent', 'codex', '--account', 'id-two']
  )
  assert.equal(x.args.at(-1)![0], 'list')
})
test('ambiguous host inventory, permission prompts and in-flight jobs forbid switches', async () => {
  for (const data of [
    {},
    { truncated: true, agents: [] },
    { truncated: false, agents: [{ state: 'working', agent: 'codex' }] },
    { truncated: false, agents: [{ state: 'waiting', agent: 'codex' }] }
  ]) {
    const x = host()
    x.port.host = async () => data
    await assert.rejects(x.run(), /PROVIDER_BUSY/)
    assert.equal(x.swaps(), 0)
  }
  assert.equal(
    hostBusy(
      {
        truncated: false,
        agents: [
          { state: 'working', agent: 'claude' },
          { state: 'done', agent: 'codex' }
        ]
      },
      'codex'
    ),
    false
  )
  const x = host()
  x.port.providerBusy = () => true
  await assert.rejects(x.run(), /PROVIDER_BUSY/)
})
test('stale group, changed account and lost acknowledgments never result in dispatch', async () => {
  const w = host()
  w.cfg.revision = 'new'
  await assert.rejects(w.run(), /GROUP_CHANGED/)
  assert.equal(w.swaps(), 0)
  const x = host()
  x.port.account = async () => state()
  await assert.rejects(x.run(), /SWITCH_UNCONFIRMED/)
  assert.equal(x.sent(), 0)
  const y = host()
  y.port.refresh = async () => [provider(7, 11, 'id-two')]
  await assert.rejects(y.run(), /ACCOUNT_UNAVAILABLE/)
  assert.equal(y.sent(), 0)
  const z = host()
  z.port.account = async (args) => {
    if (args[0] === 'select') throw Error('TIMEOUT')
    return state()
  }
  await assert.rejects(z.run(), /SWITCH_UNCONFIRMED/)
  assert.equal(z.sent(), 0)
})
test('provider lease covers the launch acknowledgment and always releases', async () => {
  const x = host()
  await x.run(async () => {
    await assert.rejects(x.run(), /PROVIDER_BUSY/)
  })
  await x.run()
  assert.equal(x.swaps(), 1)
  assert.equal(x.sent(), 1)
})

test('a confirmed limit hands off once within the approved pool through a verified switch', async () => {
  const x = host()
  const b = initialBook(),
    goal = 'Make a small table'
  const source = {
    id: 'project',
    label: 'Example',
    path: 'example',
    selector: 'id:project',
    branch: 'main',
    project: 'p'
  }
  const ctx: Context = {
    stack: [],
    revision: 'abcdef',
    dirty: [],
    paths: [],
    hints: [],
    checks: ['diff', 'node'],
    overlap: [],
    concurrent: 0,
    git: true,
    incomplete: false
  }
  let catalog = [provider(83, 65)],
    turn = 0
  const p = { ...x.p, check: 'node' as const }
  const preview = prepare(
    {
      goal,
      context: ctx,
      stats: [],
      providers: catalog,
      lang: 'en',
      policy: p,
      source,
      mode: 'auto'
    },
    localPlan(goal, ctx, 'en')
  )
  b.preview = preview
  const prompts: string[] = []
  const port: Port = {
    providers: async () => catalog,
    context: async () => ctx,
    verify: async () => [{ name: 'node --test', ok: true, info: 'passed' }],
    save: async () => {},
    cancelled: () => false,
    permit: async (_, book, send) => new LaunchGate().withRoute(x.port, book.run!.route, p, send),
    call: async (_, args) => {
      if (args[1] === 'launch') {
        turn++
        prompts.push(args.at(-1)!)
        return {
          outcome: { kind: 'structured', handle: 'orca_session_id:example-' + turn },
          prompt: { outcome: 'journaled' }
        }
      }
      return {
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text:
              'GOVERNOR_RESULT ' +
              JSON.stringify({
                run: b.run!.id,
                attempt: b.run!.lastDispatch,
                part: 1,
                status: turn === 1 ? 'limited' : 'done',
                summary: 'Header added',
                next: 'Verify all 3 rows',
                checks: ['rows verified']
              })
          }
        ]
      }
    }
  }
  await start(port, source, b, preview.key, true)
  assert.equal(b.run?.route.account?.key, one)
  catalog = [provider(0, 90)]
  ctx.dirty = ['table.ts']
  await tick(port, source, b)
  assert.equal(x.swaps(), 1)
  assert.equal(b.run?.route.account?.key, two)
  assert.equal(b.run?.index, 0)
  assert.equal(b.run?.launches, 2)
  assert.match(prompts[1], /Verify all 3 rows/)
  assert.doesNotMatch(prompts.join(' '), /example\.test|#\w{4}|id-two/)
  catalog = [provider(0, 79, 'id-two')]
  await tick(port, source, b)
  assert.equal(b.run?.phase, 'passed')
  assert.equal(turn, 2)
})

test('worker upgrades an interrupted v1 chat without new execution or loss of metrics and protects saved project groups', async () => {
  const path = await mkdtemp(join(tmpdir(), 'governor-v1-'))
  try {
    const id = 'folder:test',
      projectId = 'scope'
    const key = createHash('sha256')
      .update(JSON.stringify([id, path]))
      .digest('hex')
      .slice(0, 32)
    const history = [{ title: 'A previous task', phase: 'passed', count: 1, when: now, agent: 'Codex' }]
    const stats = [{ key: 'docs|codex|mini|low', counts: 2, passed: 2, duration: 20 }]
    const legacy = {
      phase: 'running',
      id: 'prior',
      session: 'orca_session_id:saved-id',
      preview: { lang: 'en' }
    }
    const host = mockHost({
      storage: {
        ['project.' + key]: { history, stats, run: legacy, preview: null },
        [groupKey(projectId)]: {
          pools: [{ ...group(), switching: false }],
          selected: 'public',
          revision: 'r1'
        }
      },
      results: {
        'workspace.readContext': {
          workspaceId: id,
          displayName: 'Fixture',
          branch: 'main',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            { id, name: 'Fixture', kind: 'folder', projectId, path, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'agents.list': { agents: [] },
        'statusBar.update': { ok: true }
      }
    })
    const app = await mountWorker(worker, { host })
    try {
      const value = object(await app.request('overview', { fast: true }))
      assert.equal(value.ok, true, JSON.stringify(value))
      const book = object(object(value.data).book)
      assert.deepEqual(book.history, history)
      assert.deepEqual(book.stats, stats)
      assert.equal(object(book.run).phase, 'paused')
      assert.equal(object(book.run).recovery, 'session')
      const dismissed = object(
        object(await app.request('clear', { workspace: key, history: false })).data
      )
      assert.deepEqual(dismissed.history, history)
      assert.deepEqual(dismissed.stats, stats)
      assert.equal(dismissed.preview, null)
      assert.equal(object(dismissed.run).phase, 'paused')
      assert.equal(host.callsOf('agent.launch').length, 0)
      const config = { pools: [group()], selected: 'public', revision: 'r1' }
      const payload = { workspace: key, groups: config }
      assert.equal(object(await app.request('setGroups', payload)).code, 'SWITCH_CONSENT')
      assert.equal(object(await app.request('setGroups', { ...payload, consent: true })).ok, true)
      assert.equal(
        object(await app.request('setGroups', { ...payload, consent: true })).code,
        'GROUP_CHANGED'
      )
      assert.equal(object(await app.request('clear', { workspace: key, history: true })).ok, true)
      const refreshed = object(object(await app.request('overview', { fast: true })).data)
      assert.equal(object(refreshed.groups).selected, 'public')
      assert.equal(object(refreshed.book).run, null)
      assert.deepEqual(app.refusals, [])
    } finally {
      await app.deactivate()
    }
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('revoking a workspace test grant or changing a project group invalidates a saved preview before any agent call', async () => {
  const path = await mkdtemp(join(tmpdir(), 'governor-permissions-'))
  try {
    const id = 'folder:test',
      projectId = 'permissions'
    const workspace = createHash('sha256')
      .update(JSON.stringify([id, path]))
      .digest('hex')
      .slice(0, 32)
    for (const changed of ['tests', 'project', 'planCode', 'allowUltra', 'allowPersistent']) {
      const preview = {
        key: 'k',
        workspace: id,
        created: Date.now(),
        mode: 'auto',
        blocks: [],
        reviews: [],
        plan: { question: '', goal: 'Demo' },
        policy: {
          ...preferences({ autoCheck: changed === 'tests', [changed]: true }),
          groupRevision: changed === 'project' ? 'stale' : ''
        }
      }
      const host = mockHost({
        storage: {
          ['prefs.' + workspace]: { autoCheck: false },
          ['project.' + workspace]: { history: [], stats: [], run: null, preview }
        },
        results: {
          'workspace.readContext': {
            workspaceId: id,
            displayName: 'Test',
            branch: 'main',
            terminals: []
          },
          'workspace.list': {
            workspaces: [
              { id, name: 'Test', kind: 'folder', projectId, path, branch: 'main', hostId: 'local' }
            ],
            truncated: false
          },
          'statusBar.update': { ok: true }
        }
      })
      const app = await mountWorker(worker, { host })
      try {
        const response = object(await app.request('start', { workspace, key: 'k', reviewed: true }))
        assert.equal(response.code, changed === 'project' ? 'GROUP_CHANGED' : 'REVIEW_REQUIRED')
        assert.equal(host.callsOf('agents.list').length, 0)
        assert.equal(host.callsOf('agent.launch').length, 0)
      } finally {
        await app.deactivate()
      }
    }
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})
test('a short term usage sample never estimates a weekly window', () => {
  const m: Metric = { key: 'model', counts: 0, passed: 0, duration: 0 }
  for (const cost of [3, 4, 7]) rememberCost(m, one, cost, 'session')
  assert.equal(estimate(m, one, 2, 'weekly').samples, 0)
  assert.equal(estimate(m, one, 2, 'session').cost, 7)
})
