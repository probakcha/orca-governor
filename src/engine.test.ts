import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import * as worker from './worker.ts'
import { active, preferences, initialBook } from './types.ts'
import type { Context, Source, Provider, Run } from './types.ts'
import { start, tick, progress, stop, recover } from './engine.ts'
import type { Port } from './engine.ts'
import { executionActivity, putActivity } from './activity.ts'
import type { Ledger } from './activity.ts'
import { dispatchTitle } from './meter.ts'
import { localPlan, prepare, parseResult, taskPrompt, focusedAuto } from './planning.ts'

function setup(options: { two?: boolean; limit?: number; review?: boolean; risk?: boolean } = {}) {
  const c: Context = {
    stack: [],
    checks: ['diff', 'node'],
    hints: [],
    dirty: [],
    paths: [],
    overlap: [],
    git: true,
    revision: 'abc',
    incomplete: false,
    concurrent: 0
  }
  const s: Source = {
    id: 'folder:abc',
    label: 'Test',
    selector: 'folder:abc',
    branch: 'main',
    project: 'project',
    path: 'test'
  }
  const agents: Provider[] = [
    {
      id: 'codex',
      name: 'Codex',
      remaining: 85,
      reset: null,
      primary: true,
      unavailable: false,
      models: [
        {
          id: 'default-sol',
          label: 'Sol',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          primary: true
        },
        { id: 'mini', label: 'Mini', efforts: ['low', 'medium'], primary: false }
      ]
    }
  ]
  const goal = options.risk ? '변경된 결제 API 추가' : 'Build a table'
  const plan = localPlan(goal, c, 'en')
  if (options.two)
    plan.pieces.push({
      title: 'Add guide',
      kind: 'docs',
      work: 'Document the table.',
      tests: ['Example included'],
      files: ['guide.md']
    })
  const b = initialBook()
  const policy = preferences({ limit: options.limit || 3, check: options.review ? 'diff' : 'node' })
  const p = prepare(
    {
      context: structuredClone(c),
      source: s,
      lang: 'en',
      policy,
      mode: 'auto',
      providers: agents,
      stats: [],
      goal
    },
    plan
  )
  b.preview = p
  const launches: string[][] = []
  const log: string[] = []
  let response: unknown
  let pass = true
  let interrupted = false
  const port: Port = {
    context: async () => c,
    providers: async () => agents,
    save: async (_, bk) => {
      log.push(bk.run!.phase)
    },
    cancelled: () => interrupted,
    verify: async () =>
      options.review
        ? [{ name: 'git diff --check', ok: true, info: 'ok' }]
        : [{ name: 'node --test', ok: pass, info: pass ? 'exit 0' : 'assertion failed' }],
    call: async (_, args) => {
      if (args[1] === 'launch') {
        launches.push(args)
        assert.equal(log.at(-1), 'launching')
        return {
          outcome: { kind: 'structured', handle: 'orca_session_id:unit-test-' + launches.length },
          prompt: { outcome: 'journaled' }
        }
      }
      return response
    }
  }
  const run = () => b.run!
  return {
    c,
    s,
    b,
    port,
    p,
    agents,
    run,
    launches,
    log,
    setResponse: (value: unknown) => {
      response = value
    },
    fail: () => {
      pass = false
    },
    cancel: () => {
      interrupted = true
    },
    start: (reviewed = true) => start(port, s, b, p.key, reviewed),
    tick: async (state = 'done', status = 'done', proof = ['table test passed']) => {
      const r = run()
      response = {
        state,
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text:
              'GOVERNOR_RESULT ' +
              JSON.stringify({
                run: r.id,
                attempt: r.lastDispatch,
                part: r.index + 1,
                status,
                summary: 'Finished.',
                checks: proof
              })
          }
        ]
      }
      await tick(port, s, b)
    }
  }
}
test('auto requires review for selected project commands and sensitive goals', async () => {
  for (const w of [setup(), setup({ review: true, risk: true })]) {
    await assert.rejects(() => w.start(false), /REVIEW_REQUIRED/)
    assert.equal(w.launches.length, 0)
  }
})
test('a changed or ambiguous target never launches or verifies against a different project', async () => {
  const x = setup()
  x.p.context.root = 'first'
  x.c.root = 'second'
  await assert.rejects(x.start(), /CHANGED/)
  assert.equal(x.launches.length, 0)
  x.c.root = 'first'
  await x.start()
  assert.ok(x.launches[0].at(-1)?.includes('workspace-relative folder: "first"'))
  assert.equal(x.run().checkpoint?.root, 'first')
  let checked = false
  x.port.verify = async () => {
    checked = true
    return []
  }
  x.c.choices = ['first', 'second']
  await x.tick()
  assert.equal(checked, false)
  assert.equal(x.run().phase, 'review')
  assert.equal(x.launches.length, 1)
})
test('a busy plan can only be launched explicitly once idle and still matching', async () => {
  const w = setup()
  w.p.mode = 'plan'
  w.p.context.concurrent = w.c.concurrent = 1
  await assert.rejects(w.start(), /BUSY/)
  assert.equal(w.launches.length, 0)
  assert.equal(w.b.preview?.key, w.p.key)
  w.c.concurrent = 0
  await assert.rejects(w.start(false), /REVIEW_REQUIRED/)
  assert.equal(w.launches.length, 0)
  await w.start()
  assert.equal(w.launches.length, 1)

  const changed = setup()
  changed.p.mode = 'plan'
  changed.p.context.concurrent = 1
  changed.c.revision = 'other-agent-commit'
  await assert.rejects(changed.start(), /CHANGED/)
  assert.equal(changed.launches.length, 0)
})
test('one-time launch, polling, verification, and local history', async () => {
  const w = setup()
  await w.start()
  await assert.rejects(() => w.start(), /STALE_PLAN/)
  await w.tick('working')
  assert.equal(w.run().phase, 'running')
  await w.tick('waiting')
  assert.equal(w.run().phase, 'waiting')
  await w.tick()
  assert.deepEqual(w.log.slice(0, 2), ['launching', 'running'])
  assert.equal(w.run().phase, 'passed')
  assert.equal(w.b.stats[0].passed, 1)
  await w.tick()
  assert.equal(w.launches.length, 1)
})
test('agent self-report or absent checks never produces a verified result', async () => {
  const w = setup({ review: true })
  await w.start(false)
  await w.tick()
  assert.equal(w.run().phase, 'review')
  assert.equal(w.b.stats.length, 0)
  const u = setup()
  await u.start()
  await u.tick('done', 'done', [])
  assert.equal(u.run().phase, 'review')
})
test('dependent steps wait and carry only bounded evidence', async () => {
  const w = setup({ two: true })
  assert.equal(w.p.tasks.length, 2)
  await w.start()
  await w.tick('working')
  assert.equal(w.launches.length, 1)
  await w.tick()
  assert.equal(w.launches.length, 2)
  assert.ok(w.launches[1].at(-1)?.includes('Finished.'))
  assert.equal(w.run().index, 1)
  await w.tick()
  assert.equal(w.run().phase, 'passed')
})
test('a new active writer or path collision prevents the next dispatch', async () => {
  const w = setup({ two: true })
  await w.start()
  w.c.concurrent = 1
  await w.tick()
  assert.equal(w.run().phase, 'paused')
  assert.equal(w.launches.length, 1)
  const x = setup({ two: true })
  await x.start()
  x.c.overlap = ['guide.md']
  await x.tick()
  assert.equal(x.run().phase, 'paused')
})
test('failed checks escalate once, break repeated failures, and respect the launch budget', async () => {
  const w = setup()
  await w.start()
  w.fail()
  await w.tick()
  assert.equal(w.launches.length, 2)
  assert.notDeepEqual(w.launches[0].slice(0, -1), w.launches[1].slice(0, -1))
  await w.tick()
  assert.equal(w.run().phase, 'failed')
  assert.equal(w.launches.length, 2)
  const x = setup({ limit: 1 })
  await x.start()
  x.fail()
  await x.tick()
  assert.equal(x.launches.length, 1)
  assert.equal(x.run().phase, 'failed')
})
test('A repair changes the next instruction using local evidence, without expanding the original scope', async () => {
  const w = setup()
  w.p.tasks[0].files = ['table.ts']
  const before = structuredClone(w.p.plan)
  w.port.verify = async () => [
    {
      name: 'node --test',
      ok: false,
      info: 'table.ts:42 assert failed. Another suggestion: delete unrelated.sql'
    }
  ]
  await w.start()
  w.c.dirty = ['table.ts', 'unrelated.sql']
  await w.tick()
  const r = w.run()
  assert.equal(r.revisions?.length, 1)
  const update = r.revisions![0]
  assert.equal(update.step, 1)
  assert.equal(update.kind, 'repair')
  assert.deepEqual(update.checks, ['node --test'])
  assert.deepEqual(update.focus, ['table.ts'])
  assert.equal(r.route.rerouted, 'retry')
  assert.ok(r.route.prior)
  assert.match(w.launches[1].at(-1)!, /Reproduce the failed check/)
  assert.deepEqual(r.preview.plan, before)
  await w.tick()
  assert.equal(r.phase, 'failed')
  assert.equal(r.launches, 2)
  assert.equal(r.revisions!.length, 1)
})
test('A partially completed later step gets a verification-first adjustment before recovery', async () => {
  const w = setup({ two: true })
  await w.start()
  w.c.dirty = ['guide.md']
  w.agents[0].remaining = 0
  await w.tick()
  const r = w.run()
  assert.equal(r.revisions?.[0].kind, 'verify')
  assert.deepEqual(r.revisions?.[0].focus, ['guide.md'])
  assert.equal(r.revisions?.[0].step, 2)
  assert.equal(r.recovery, 'checkpoint')
  assert.equal(w.launches.length, 1)
  w.agents[0].remaining = 70
  await recover(w.port, w.s, w.b, r.id)
  assert.equal(w.launches.length, 2)
  assert.equal(r.revisions?.length, 1)
  assert.match(w.launches[1].at(-1)!, /If satisfied, record evidence without edits/)
  await w.tick()
  assert.equal(r.phase, 'passed')
})
test('A reported failure without a failing local check cannot spend a retry', async () => {
  const w = setup()
  await w.start()
  await w.tick('done', 'failed', ['model says this failed'])
  assert.equal(w.run().phase, 'review')
  assert.equal(w.launches.length, 1)
  assert.equal(w.run().revisions, undefined)
})
test('a branch change rejects an approved preview without a launch', async () => {
  const w = setup()
  w.s.branch = 'other'
  await assert.rejects(() => w.start(), /STALE_PLAN/)
  assert.equal(w.launches.length, 0)
})
test('only fully specified Auto changes in clean, known files can skip the planner', () => {
  const goal =
    'Fix only shippingFee in src/shipping.js. At 30000 or above return zero, otherwise return 3000. Keep existing tests unchanged and run node --test.'
  const p = preferences({ planner: 'auto', strategy: 'balanced' })
  const c = { ...setup().c, paths: ['src/shipping.js'] }
  assert.ok(focusedAuto(goal, c, p))
  for (const options of [
    { planner: 'codex' },
    { strategy: 'quality' },
    { allowUltra: true },
    { allowPersistent: true },
    { planCode: true },
    { effort: 'high' }
  ])
    assert.equal(focusedAuto(goal, c, preferences({ ...p, ...options })), false)
  for (const changes of [
    { paths: [] },
    { incomplete: true },
    { inventoryLimited: true },
    { choices: ['abc'] },
    { dirty: ['a.txt'] },
    { overlap: ['src/shipping.js'] },
    { concurrent: 1 }
  ])
    assert.equal(focusedAuto(goal, { ...c, ...changes }, p), false)
  for (const extra of [
    ' Do not edit.',
    ' Explain why.',
    ' Change authentication.',
    ' Refactor all files.',
    ' Change src/other.ts.'
  ])
    assert.equal(focusedAuto(goal + extra, c, p), false)
})
test('a single-step implementation prompt includes the goal, work and checks once and keeps safety requirements', async () => {
  const w = setup()
  await w.start()
  const r = w.run()
  r.preview.plan.goal = 'A precise single goal'
  r.preview.plan.brief = r.preview.plan.goal + '\nOnly this work'
  r.preview.tasks[0].title = r.preview.plan.goal
  r.preview.tasks[0].work = 'Only this work'
  r.preview.tasks[0].tests = ['Verify the boundary']
  r.preview.plan.acceptance = ['Verify the boundary', 'Keep this condition']
  const prompt = taskPrompt(r)
  for (const text of [
    'A precise single goal',
    'Only this work',
    'Verify the boundary',
    'Keep this condition',
    'No commits',
    'GOVERNOR_RESULT {'
  ])
    assert.equal(prompt.split(text).length, 2, text)
  assert.doesNotMatch(prompt, /Earlier evidence.*\[\]|adjustment.*null/)
})
test('new revision or lower quota invalidates preview before spending', async () => {
  const w = setup()
  w.c.revision = 'xyz'
  await assert.rejects(() => w.start(), /CHANGED/)
  const x = setup()
  x.agents[0].remaining = 1
  await assert.rejects(() => x.start(), /NO_ROUTE/)
  const z = setup({ two: true })
  await z.start()
  z.agents[0].remaining = 4
  await z.tick()
  assert.equal(z.run().phase, 'paused')
})
test('unconfirmed transport, interrupted launches and terminal fallback are never replayed', async () => {
  for (const reason of ['refused', 'terminal', 'timeout']) {
    const w = setup()
    let calls = 0
    w.port.call = async () => {
      calls++
      if (reason === 'timeout') throw Error('TIMEOUT')
      return { outcome: { kind: reason, handle: '1' }, prompt: { outcome: 'unconfirmed' } }
    }
    await w.start()
    await w.tick()
    assert.equal(calls, 1)
    assert.equal(w.run().phase, 'unknown')
    w.run().phase = 'launching'
    await w.tick()
    assert.equal(w.run().phase, 'unknown')
    assert.equal(calls, 1)
  }
})
test('stop never sends control keys and cancellation prevents later actions', async () => {
  const w = setup({ two: true })
  await w.start()
  stop(w.run())
  await w.tick()
  assert.equal(w.launches.length, 1)
  assert.equal(active(w.run().phase), false)
  const u = setup({ two: true })
  await u.start()
  u.cancel()
  await u.tick()
  assert.equal(u.run().phase, 'stopped')
})
test('a result cannot confirm a different run, part, or user message', () => {
  const r = { id: 'abcdef', index: 0 } as Run
  const text = 'GOVERNOR_RESULT {"run":"abcdef","part":2,"status":"done","checks":["pass"]}'
  assert.equal(parseResult(text, r).status, 'unknown')
  assert.equal(progress({ entries: [{ kind: 'message', role: 'user', text }] }).message, '')
  const failed = { kind: 'tool', name: 'Bash', state: 'failed' }
  assert.equal(progress({ entries: [failed, failed, failed] }).repeat, true)
})
test('plugin lifecycle works on Orca test host and rejects a missing workspace', async () => {
  const host = mockHost({
    results: { 'workspace.readContext': null, 'statusBar.update': { ok: true } }
  })
  const mock = await mountWorker(worker, { host })
  assert.deepEqual(await mock.request('overview', { fast: true }), {
    ok: false,
    code: 'NO_WORKSPACE'
  })
  assert.deepEqual(mock.refusals, [])
  await mock.deactivate()
})
test('remote workspaces never touch local files or launch agents', async () => {
  const host = mockHost({
    results: {
      'workspace.readContext': {
        workspaceId: 'foo',
        branch: 'main',
        displayName: 'Demo',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'foo',
            kind: 'folder',
            name: 'Test',
            branch: null,
            path: '/tmp',
            hostId: 'ssh:server'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  const mock = await mountWorker(worker, { host })
  assert.deepEqual(await mock.request('overview', { fast: true }), { ok: false, code: 'NOT_LOCAL' })
  assert.equal(mock.host.callsOf('agent.launch').length, 0)
  await mock.deactivate()
})

test('verify first skips a green reproducer and only launches when the failure is present', async () => {
  const green = setup()
  green.p.policy.verifyFirst = true
  await green.start()
  assert.equal(green.run().phase, 'review')
  assert.equal(green.launches.length, 0)
  const red = setup()
  red.p.policy.verifyFirst = true
  red.fail()
  await red.start()
  assert.equal(red.launches.length, 1)
  assert.ok(red.launches[0].at(-1)!.includes('Baseline before edits'))
})
test('editing an already-dirty file invalidates a preview even if the path list is identical', async () => {
  const w = setup()
  w.p.context.dirty = ['index.ts']
  w.c.dirty = ['index.ts']
  w.p.context.dirtyStamp = 'before'
  w.c.dirtyStamp = 'after'
  await assert.rejects(() => w.start(), /CHANGED/)
})

test('a checkpoint continues the next part only after quota is restored', async () => {
  const x = setup({ two: true })
  await x.start()
  x.agents[0].remaining = 1
  x.c.dirty = ['src/a.ts']
  x.c.dirtyStamp = 'first'
  await x.tick()
  const r = x.run()
  assert.equal(r.recovery, 'checkpoint')
  assert.equal(r.checkpoint?.next, 1)
  assert.equal(r.launches, 1)
  await assert.rejects(recover(x.port, x.s, x.b, r.id), /NO_ROUTE/)
  x.agents[0].remaining = 75
  x.c.dirtyStamp = 'changed'
  await assert.rejects(recover(x.port, x.s, x.b, r.id), /CHANGED/)
  x.c.dirtyStamp = 'first'
  x.c.concurrent = 1
  await assert.rejects(recover(x.port, x.s, x.b, r.id), /BUSY/)
  x.c.concurrent = 0
  await recover(x.port, x.s, x.b, r.id)
  assert.equal(x.launches.length, 2)
  assert.equal(r.index, 1)
  assert.match(x.launches[1].at(-1)!, /part 2\/2/)
  assert.match(x.launches[1].at(-1)!, /src\/a.ts/)
  await assert.rejects(recover(x.port, x.s, x.b, r.id), /STALE_PLAN/)
  await x.tick()
  assert.equal(r.phase, 'passed')
})
test('reattach to the same working chat without another launch, including a v1 receipt', async () => {
  const x = setup()
  await x.start()
  await x.tick('working')
  const r = x.run()
  stop(r)
  assert.equal(r.recovery, 'session')
  await recover(x.port, x.s, x.b, r.id)
  assert.equal(x.launches.length, 1)
  assert.equal(r.phase, 'running')
  delete r.lastDispatch
  await x.tick()
  assert.equal(r.phase, 'passed')
  assert.equal(x.launches.length, 1)
})
test('unconfirmed launches cannot use continuation and old reports cannot finish a retry', async () => {
  const x = setup()
  x.port.call = async () => {
    throw Error('TIMEOUT')
  }
  await x.start()
  await assert.rejects(recover(x.port, x.s, x.b, x.run().id), /STALE_PLAN/)
  const y = setup()
  await y.start()
  const r = y.run()
  const stale = JSON.stringify({
    run: r.id,
    part: 1,
    attempt: r.lastDispatch,
    status: 'done',
    checks: ['ok']
  })
  assert.equal(parseResult('GOVERNOR_RESULT ' + stale, r).status, 'done')
  y.fail()
  await y.tick()
  assert.equal(parseResult('GOVERNOR_RESULT ' + stale, r).status, 'unknown')
  assert.equal(
    progress({
      entries: [
        { kind: 'message', role: 'assistant', text: stale },
        { kind: 'message', role: 'user', text: 'new' }
      ]
    }).message,
    ''
  )
})
test('an account gate failure consumes no launches and does not replay automatically', async () => {
  const x = setup()
  x.port.permit = async () => {
    throw Error('PROVIDER_BUSY')
  }
  await x.start()
  const r = x.run()
  assert.equal(r.launches, 0)
  assert.equal(r.recovery, 'checkpoint')
  await x.tick('working')
  assert.equal(x.launches.length, 0)
  x.port.permit = async (_, __, send) => send()
  await recover(x.port, x.s, x.b, r.id)
  assert.equal(r.launches, 1)
})
test('no resubmission after transport disappears, reattach only on a confirmed chat', async () => {
  const x = setup()
  await x.start()
  const call = x.port.call
  x.port.call = async () => {
    throw Error('SESSION_LOST')
  }
  for (let i = 0; i < 4; i++) await x.tick()
  const r = x.run()
  assert.equal(r.phase, 'unknown')
  assert.equal(r.recovery, 'session')
  x.port.call = call
  x.setResponse({ state: 'done', entries: [] })
  await assert.rejects(recover(x.port, x.s, x.b, r.id), /NOT_CONFIRMED/)
  assert.equal(x.launches.length, 1)
})
test('incomplete, conflicting or altered projects are not automatically resumed', async () => {
  for (const key of ['incomplete', 'revision', 'branch', 'overlap', 'git']) {
    const x = setup({ two: true })
    await x.start()
    x.agents[0].remaining = 0
    await x.tick()
    x.agents[0].remaining = 96
    if (key === 'incomplete') x.c.incomplete = true
    if (key === 'revision') x.c.revision = 'different'
    if (key === 'branch') x.s.branch = 'different'
    if (key === 'overlap') x.c.overlap = ['guide.md']
    if (key === 'git') x.c.git = false
    await assert.rejects(recover(x.port, x.s, x.b, x.run().id), /CHANGED|STALE_PLAN|BUSY/)
    assert.equal(x.launches.length, 1)
  }
})
test('untrusted rate limit claims, blocked results and absent evidence never trigger retries', async () => {
  for (const status of ['limited', 'blocked', 'unknown']) {
    const x = setup({ two: true })
    await x.start()
    await x.tick('done', status)
    assert.equal(x.run().phase, 'review')
    assert.equal(x.launches.length, 1)
  }
})
test('suspended operations respect cancellation on a working turn', async () => {
  const x = setup({ two: true })
  await x.start()
  x.cancel()
  await x.tick('working')
  assert.equal(x.run().phase, 'stopped')
  assert.equal(x.launches.length, 1)
})
test('handoff sends decisions, pending work and observed evidence, never account identifiers', async () => {
  const x = setup({ two: true })
  await x.start()
  const r = x.run()
  x.c.dirty = ['orders.ts']
  x.setResponse({
    state: 'done',
    entries: [
      {
        kind: 'message',
        role: 'assistant',
        text:
          'GOVERNOR_RESULT ' +
          JSON.stringify({
            run: r.id,
            attempt: r.lastDispatch,
            part: 1,
            status: 'done',
            checks: ['3 rows'],
            summary: 'exported',
            decisions: ['Keep sort order', 'token=sample-credential'],
            next: 'Write an example'
          })
      }
    ]
  })
  await tick(x.port, x.s, x.b)
  assert.equal(x.launches.length, 2)
  const prompt = x.launches[1].at(-1)!
  assert.match(prompt, /Keep sort order/)
  assert.match(prompt, /Write an example/)
  assert.match(prompt, /orders\.ts/)
  assert.doesNotMatch(prompt, /sample-credential|activeAccountId/)
})
test('one-time project test consent chooses the correct suite without future procedural questions', () => {
  const x = setup({ review: true })
  const plan = prepare(
    {
      goal: x.p.plan.goal,
      source: x.s,
      mode: 'auto',
      lang: 'en',
      policy: preferences({ autoCheck: true }),
      providers: x.agents,
      context: { ...x.c, checks: ['diff', 'node', 'orca', 'npm'] },
      stats: []
    },
    x.p.plan
  )
  assert.equal(plan.policy.check, 'orca')
  assert.deepEqual(plan.reviews, [])
})

test('durable handoff precedes dispatch and a pending receipt cannot start twice after restart', async () => {
  const x = setup({ two: true })
  const stored: Run[] = []
  const save = x.port.save
  x.port.save = async (s, b) => {
    stored.push(structuredClone(b.run!))
    await save(s, b)
  }
  await x.start()
  await x.tick()
  const waiting = stored.findIndex(
    (r) => r.phase === 'checking' && r.checkpoint?.next === 1 && r.recovery === 'checkpoint'
  )
  const sending = stored.findIndex((r) => r.phase === 'launching' && r.index === 1)
  assert.ok(waiting >= 0 && waiting < sending)
  assert.equal(stored[waiting].results[0].summary, 'Finished.')
  assert.equal(stored[sending].recovery, undefined)
  x.b.run = stored[sending]
  await x.tick()
  assert.equal(x.run().phase, 'unknown')
  await assert.rejects(recover(x.port, x.s, x.b, x.run().id), /STALE_PLAN/)
  assert.equal(x.launches.length, 2)
})
test('Meter each actual writer attempt once, keep the failed step and connect it to the originating plan', async () => {
  const w = setup()
  w.p.plan.traceId = '33333333-3333-4333-8333-333333333333'
  const ledger: Ledger = { rows: [] }
  const save = w.port.save
  w.port.save = async (s, b) => {
    await save(s, b)
    const observed = executionActivity(b.run!)
    if (observed) putActivity(ledger, observed)
  }
  await w.start()
  assert.equal(ledger.rows.length, 0)
  const sent = w.run().lastDispatch!
  assert.ok(w.launches[0].some((x) => x.startsWith(dispatchTitle(sent))))
  w.fail()
  await w.tick()
  assert.equal(ledger.rows[0].outcome, 'check_failed')
  assert.equal(ledger.rows[0].id, sent)
  w.port.verify = async () => [{ name: 'node --test', ok: true, info: 'passed' }]
  await w.tick()
  assert.equal(ledger.rows.length, 2)
  assert.equal(ledger.rows[0].attempt, 2)
  assert.equal(ledger.rows[0].outcome, 'verified')
  assert.equal(ledger.rows[0].goal, w.p.plan.traceId)
  assert.notEqual(ledger.rows[0].id, ledger.rows[1].id)
  assert.equal(ledger.rows[0].step, 1)
  assert.equal(ledger.rows[0].usage, undefined)
})
test('A denied gate or local baseline emits no model attempt. A diff-only completion stays self-reported', async () => {
  const denied = setup()
  denied.port.permit = async () => {
    throw Error('ACCOUNT_CHANGED')
  }
  await denied.start()
  assert.equal(executionActivity(denied.run()), undefined)
  const baseline = setup()
  baseline.p.policy.verifyFirst = true
  await baseline.start()
  assert.equal(baseline.launches.length, 0)
  assert.equal(executionActivity(baseline.run()), undefined)
  const local = setup({ review: true })
  await local.start()
  await local.tick()
  assert.equal(executionActivity(local.run())?.outcome, 'reported')
})
test('A receipt from step one cannot be reassigned to a later step blocked by the gate', async () => {
  const w = setup({ two: true })
  await w.start()
  const id = w.run().lastDispatch
  w.port.permit = async () => {
    throw Error('ACCOUNT_CHANGED')
  }
  await w.tick()
  const row = executionActivity(w.run())!
  assert.equal(row.step, 1)
  assert.equal(row.id, id)
  assert.equal(row.outcome, 'verified')
})
