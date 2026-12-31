import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/worker'
import { initialBook, object } from './types.ts'
import { Records } from './records.ts'
import * as worker from './worker.ts'

const key = 'project.test'
const good = { title: 'earlier', agent: 'A', when: 1, count: 1, phase: 'passed' }
const metric = { key: 'docs|a', counts: 1, passed: 1, duration: 3 }
const broken = {
  history: [good, null],
  stats: {},
  run: { phase: 'running', session: 'private-session' },
  preview: null
}
function fixture() {
  const items = new Map<string, JsonValue>()
  let writes = 0
  const storage = {
    async get(k: string) {
      return items.get(k) ?? null
    },
    async set(k: string, v: JsonValue) {
      writes++
      items.set(k, structuredClone(v))
    },
    async keys() {
      return [...items.keys()]
    },
    async delete(k: string) {
      items.delete(k)
    }
  }
  return { items, storage, records: new Records(storage), writes: () => writes }
}
test('absent checkpoints are empty while damaged checkpoints are protected from writes', async () => {
  const { records, items, writes } = fixture()
  assert.deepEqual(await records.read(key), initialBook())
  for (const bad of [
    false,
    [],
    { history: [] },
    { stats: [] },
    { history: {}, stats: [metric] },
    broken,
    { stats: [null], history: [] },
    { stats: [], history: [], run: { phase: 'running' } }
  ]) {
    items.set(key, bad as JsonValue)
    await assert.rejects(records.read(key), /DAMAGED_BOOK/)
    const before = writes()
    const book = await records.read(key, true)
    assert.equal(book.damage?.saved, true)
    assert.equal(writes(), before)
    assert.deepEqual(items.get(key + '.backup.' + book.damage!.id), bad)
    assert.ok(!JSON.stringify(book).includes('private-session'))
    await assert.rejects(records.save(key, initialBook()), /DAMAGED_BOOK/)
    assert.deepEqual(items.get(key), bad)
  }
})
test('repair requires a fresh verified copy and explicit acknowledgement, never restores launch permission', async () => {
  const { records, items } = fixture()
  const bad = { ...broken, stats: [metric], preview: { key: 'unsafe' } }
  items.set(key, bad)
  const { damage } = await records.read(key, true)
  assert.equal(damage?.hasRun, true)
  await assert.rejects(records.repair(key, damage!.id, false), /REVIEW_REQUIRED/)
  items.set(key, { ...bad, stats: null })
  await assert.rejects(records.repair(key, damage!.id, true), /RECORD_CHANGED/)
  items.set(key, bad)
  await records.repair(key, damage!.id, true)
  assert.deepEqual(await records.read(key), { ...initialBook(), history: [good], stats: [metric] })
  await assert.rejects(records.repair(key, damage!.id, true), /RECORD_CHANGED/)
  assert.deepEqual(items.get(key + '.backup.' + damage!.id), bad)
  items.set('project.test-other.backup.1', true)
  await records.erase(key)
  assert.deepEqual([...items.keys()], ['project.test-other.backup.1'])
})
test('read errors, backup write failures or invalid backup readback keep the original untouched', async () => {
  const { items, storage } = fixture()
  items.set(key, broken)
  const failed = new Records({
    ...storage,
    async get() {
      throw Error('READ_FAILED')
    }
  })
  await assert.rejects(failed.save(key, initialBook()), /RECORDS_UNAVAILABLE/)
  for (const set of [
    async () => {
      throw Error('FULL')
    },
    async () => {}
  ]) {
    const limited = new Records({ ...storage, set })
    const { damage } = await limited.read(key, true)
    assert.equal(damage?.saved, false)
    await assert.rejects(limited.repair(key, damage!.id, true))
    assert.deepEqual(items.get(key), broken)
  }
})
test('the worker exposes damage, denies plan and launch, and can explicitly salvage the workspace', async () => {
  const path = await mkdtemp(join(tmpdir(), 'governor-damage-'))
  try {
    const id = 'folder:test',
      workspace = createHash('sha256')
        .update(JSON.stringify([id, path]))
        .digest('hex')
        .slice(0, 32)
    const host = mockHost({
      storage: { ['project.' + workspace]: broken },
      results: {
        'workspace.readContext': { workspaceId: id, displayName: 'Test', branch: 'main', terminals: [] },
        'workspace.list': {
          workspaces: [{ id, name: 'Test', kind: 'folder', path, branch: 'main', hostId: 'local' }],
          truncated: false
        },
        'statusBar.update': { ok: true }
      }
    })
    const app = await mountWorker(worker, { host })
    try {
      const result = object(await app.request('overview', { fast: true }))
      const b = object(object(result.data).book)
      const damage = object(b.damage)
      assert.equal(damage.saved, true)
      assert.deepEqual(b.history, [good])
      assert.ok(!JSON.stringify(result).includes('private-session'))
      for (const op of ['draft', 'start', 'clear', 'recover']) {
        const r = object(await app.request(op, { workspace, mode: 'auto', goal: 'Fix typo' }))
        assert.equal(r.code, 'DAMAGED_BOOK', op)
      }
      assert.equal(
        object(await app.request('repairBook', { workspace, id: String(damage.id), confirmed: true }))
          .ok,
        true
      )
      const repaired = object(await app.request('book', { workspace }))
      assert.deepEqual(repaired.data, { ...initialBook(), history: [good] })
      assert.equal(host.callsOf('agent.launch').length, 0)
    } finally {
      await app.deactivate()
    }
  } finally {
    await rm(path, { force: true, recursive: true })
  }
})
test('a pending writer is paused when malformed history is repaired and its session receipt survives', async () => {
  const { records, items } = fixture()
  items.set(key, {
    stats: [metric],
    history: {},
    preview: null,
    run: { id: 'prior', phase: 'running', session: 'orca_session_id:saved-id', preview: { lang: 'en' } }
  })
  const { damage } = await records.read(key, true)
  await records.repair(key, damage!.id, true)
  const next = await records.read(key)
  assert.equal(next.run?.phase, 'paused')
  assert.equal(next.run?.session, 'orca_session_id:saved-id')
  assert.equal(next.run?.recovery, 'session')
  assert.equal(next.run?.pause, true)
  assert.deepEqual(next.stats, [metric])
  assert.deepEqual(next.history, [])
  assert.equal(next.preview, null)
})
