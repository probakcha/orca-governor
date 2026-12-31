import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import type { JsonValue } from 'orca/worker'
import { TaskShelves, taskSnapshot, taskLifetime } from './tasks.ts'
import { object } from './types.ts'

const answer = {
  id: 'q1',
  group: 'q1',
  mode: 'ask',
  kind: 'answer',
  at: 5,
  input: '범위를 검토해줘',
  output: '설명 <img src=x>',
  ticket: 'not-for-disk',
  trace: 'test-id',
  selected: [0],
  instruction: '수정 전 확인',
  suggested: true,
  details: true,
  session: 'provider-session',
  context: { body: 'source text' },
  raw: 'raw response',
  account: 'unrelated-account'
}
const plan = {
  id: 'p1',
  group: 'q1',
  parent: 'q1',
  mode: 'plan',
  kind: 'draft',
  at: 10,
  input: '수정 전 확인',
  scope: '확인 범위',
  linked: true,
  selected: [0],
  restricted: true
}
const auto = { id: 'a1', group: 'a1', mode: 'auto', kind: 'draft', at: 12, input: 'independent' }
const state = {
  v: 1,
  mode: 'plan',
  last: { ask: 'q1', plan: 'p1', auto: 'a1' },
  items: [answer, plan, auto]
}
function fixture() {
  const disk = new Map<string, JsonValue>()
  const storage = {
    async get(k: string) {
      return structuredClone(disk.get(k) ?? null)
    },
    async set(k: string, v: JsonValue) {
      disk.set(k, structuredClone(v))
    },
    async delete(k: string) {
      disk.delete(k)
    },
    async keys() {
      return [...disk.keys()]
    }
  }
  return { disk, storage, desk: new TaskShelves(storage) }
}

test('three drafts survive a remount in memory, isolated by branch and workspace, without disk writes', async () => {
  const { desk, disk, storage } = fixture()
  const lease = await desk.open('project', 'feature/a')
  assert.equal(lease.stored, false)
  assert.equal(lease.state, null)
  const v = await desk.save('project', 'feature/a', { ...lease, state })
  assert.equal(v.revision, 1)
  assert.equal(disk.size, 0)
  const loaded = await desk.open('project', 'feature/a')
  assert.deepEqual(loaded.state, taskSnapshot(state))
  assert.match(JSON.stringify(loaded.state), /not-for-disk/)
  assert.doesNotMatch(
    JSON.stringify(loaded.state),
    /raw response|provider-session|unrelated-account|source text/
  )
  assert.equal((await desk.open('other', 'feature/a')).state, null)
  assert.equal((await desk.open('project', 'feature.b')).state, null)
  await assert.rejects(desk.save('other', 'feature/a', { ...lease, state }), /TASKS_CHANGED/)
  await assert.rejects(desk.save('project', 'feature/a', { ...lease, state }), /TASKS_CHANGED/)
  desk.close()
  const restarted = new TaskShelves(storage)
  assert.equal((await restarted.open('project', 'feature/a')).state, null)
  restarted.close()
})

test('one opt-in survives restart without a continuation, account, provider session or file body, opt-out removes the copy', async () => {
  const { desk, disk, storage } = fixture()
  const l = await desk.open('project', 'feature/a')
  await desk.save('project', 'feature/a', { ...l, state, store: true })
  assert.equal(disk.size, 1)
  assert.doesNotMatch(
    JSON.stringify([...disk]),
    /not-for-disk|raw response|provider-session|unrelated-account|source text|feature\/a/
  )
  desk.close()
  const restarted = new TaskShelves(storage)
  const loaded = await restarted.open('project', 'feature/a')
  assert.deepEqual(loaded.state, taskSnapshot(state, true))
  assert.equal(loaded.stored, true)
  assert.equal((await restarted.open('project', 'other')).stored, false)
  await restarted.save('project', 'feature/a', { ...loaded, state, store: false })
  assert.equal(disk.size, 0)
  assert.deepEqual((await restarted.open('project', 'feature/a')).state, taskSnapshot(state))
  restarted.close()
})
test('late and parallel writes cannot resurrect an erased workspace or overwrite newer edits', async () => {
  const { desk, disk } = fixture()
  const lease = await desk.open('a', 'main')
  const req = { ...lease, state, store: true }
  const values = await Promise.allSettled([desk.save('a', 'main', req), desk.save('a', 'main', req)])
  assert.deepEqual(
    values.map((v) => v.status),
    ['fulfilled', 'rejected']
  )
  for (const [workspace, branch] of [
    ['a', 'next'],
    ['b', 'main']
  ]) {
    const view = await desk.open(workspace, branch)
    await desk.save(workspace, branch, { ...view, state, store: true })
  }
  assert.equal(disk.size, 3)
  await desk.erase('a')
  assert.equal(disk.size, 1)
  await assert.rejects(desk.save('a', 'main', { ...req, revision: 1 }), /TASKS_CHANGED/)
  assert.equal((await desk.open('a', 'main')).state, null)
  assert.equal((await desk.open('a', 'next')).state, null)
  assert.ok((await desk.open('b', 'main')).state)
  desk.close()
})
test('invalid, oversized or secret-bearing local snapshots never replace a good copy', async () => {
  const { desk, disk } = fixture()
  const lease = await desk.open('a', 'main')
  const first = await desk.save('a', 'main', { ...lease, state, store: true })
  const saved = structuredClone([...disk])
  for (const bad of [
    { ...state, v: 2 },
    { ...state, mode: 'other' },
    { ...state, last: { plan: 'a1' } },
    { ...state, items: [answer, answer] },
    { ...state, items: [plan, auto] },
    { ...state, items: [answer, { ...plan, selected: [0, 0] }, auto] },
    { ...state, items: [answer, plan, { ...auto, input: 'x'.repeat(6001) }] }
  ])
    assert.throws(() => taskSnapshot(bad), /TASKS_INVALID/)
  const huge = {
    ...state,
    items: [
      answer,
      plan,
      auto,
      ...['b', 'c', 'd'].map((id) => ({ ...answer, id, group: id, output: '큰'.repeat(48000) }))
    ]
  }
  assert.throws(() => taskSnapshot(huge), /TASKS_FULL/)
  for (const secret of [
    'sk-' + 'x'.repeat(25),
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'Bearer abcdef123456789',
    'password=abcdefg'
  ]) {
    const bad = { ...state, items: [{ ...answer, output: secret }, plan, auto] }
    await assert.rejects(desk.save('a', 'main', { ...lease, ...first, state: bad }), /TASKS_SECRET/)
    assert.deepEqual([...disk], saved)
  }
  desk.close()
  const key = saved[0][0]
  disk.set(key, { v: 3, unsafe: 'newer format' })
  await assert.rejects(desk.open('a', 'main'), /TASKS_INVALID/)
  assert.deepEqual(object(disk.get(key)).v, 3)
  await desk.erase('a')
  assert.equal(disk.size, 0)
  desk.close()
})
test('a timed-out temporary copy cannot be reopened or recovered via a stale lease', async () => {
  const { desk } = fixture()
  const lease = await desk.open('project', 'main')
  const first = await desk.save('project', 'main', { ...lease, state })
  const now = Date.now
  try {
    Date.now = () => now() + taskLifetime + 100
    const fresh = await desk.open('project', 'main')
    assert.equal(fresh.state, null)
    assert.notEqual(fresh.session, lease.session)
    await assert.rejects(desk.save('project', 'main', { ...lease, ...first, state }), /TASKS_CHANGED/)
  } finally {
    Date.now = now
    desk.close()
  }
})
