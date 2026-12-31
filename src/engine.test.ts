import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import * as worker from './worker.ts'
import { active, preferences, initialBook } from './types.ts'
import type { Context, Source, Provider, Run } from './types.ts'
import { start, tick, progress, stop } from './engine.ts'
import type { Port } from './engine.ts'
import { localPlan, prepare, parseResult } from './planning.ts'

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
        { id: 'default-sol', label: 'Sol', efforts: ['low', 'medium', 'high', 'xhigh'], primary: true },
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
      planners: [],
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
  const host = mockHost({ results: { 'workspace.readContext': null, 'statusBar.update': { ok: true } } })
  const mock = await mountWorker(worker, { host })
  assert.deepEqual(await mock.request('overview', { fast: true }), { ok: false, code: 'NO_WORKSPACE' })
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
          { id: 'foo', kind: 'folder', name: 'Test', branch: null, path: '/tmp', hostId: 'ssh:server' }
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
