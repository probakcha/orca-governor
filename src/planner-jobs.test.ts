import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { PlannerJobs } from './planner-jobs.ts'

const owner = { panel: 'one', workspace: 'w1' }
const signal = () => new AbortController().signal
const pending = (data: unknown) => {
  const ticket = (data as { pending: string }).pending
  assert.match(ticket, /^[0-9a-f-]{36}$/)
  assert.deepEqual(Object.keys(data as object), ['pending'])
  return ticket
}
function review() {
  let done!: (v: string) => void
  const value = new Promise<string>((resolve) => {
    done = resolve
  })
  let calls = 0
  let cancelled = false
  return {
    done,
    calls: () => calls,
    cancelled: () => cancelled,
    run: async (s: AbortSignal) => {
      calls++
      s.addEventListener(
        'abort',
        () => {
          cancelled = true
          done('late')
        },
        { once: true }
      )
      return value
    }
  }
}

test('long reviews cross panel deadlines with just one model call and a single-use result', async () => {
  const jobs = new PlannerJobs(4, 2000)
  const r = review()
  const original = new AbortController()
  const key = pending(await jobs.start(owner, original.signal, r.run))
  original.abort()
  for (let i = 0; i < 6; i++) assert.equal(pending(await jobs.wait(owner, key, signal())), key)
  assert.equal(r.cancelled(), false)
  r.done('finished')
  assert.equal(await jobs.wait(owner, key, signal()), 'finished')
  await assert.rejects(jobs.wait(owner, key, signal()), /PLANNER_EXPIRED/)
  assert.equal(r.calls(), 1)
})

test('tickets cannot cross workspaces or panels and concurrent waits cannot duplicate an answer', async () => {
  const jobs = new PlannerJobs(6, 2000)
  const r = review()
  const key = pending(await jobs.start(owner, signal(), r.run))
  await assert.rejects(jobs.start(owner, signal(), r.run), /IN_PROGRESS/)
  await assert.rejects(jobs.wait({ ...owner, panel: 'two' }, key, signal()), /PLANNER_EXPIRED/)
  await assert.rejects(jobs.wait({ ...owner, workspace: 'w2' }, key, signal()), /PLANNER_EXPIRED/)
  const wait = jobs.wait(owner, key, signal())
  await assert.rejects(jobs.wait(owner, key, signal()), /IN_PROGRESS/)
  r.done('only one')
  assert.equal(await wait, 'only one')
  assert.equal(r.calls(), 1)
})

test('cancellation while waiting, a closed worker and a lost ticket all stop the original job', async () => {
  for (const how of ['cancel', 'close', 'orphan']) {
    const jobs = new PlannerJobs(3, how === 'orphan' ? 12 : 2000)
    const r = review()
    const key = pending(await jobs.start(owner, signal(), r.run))
    if (how === 'orphan') await delay(40)
    else {
      const call = new AbortController()
      const work = jobs.wait(owner, key, call.signal)
      if (how === 'close') jobs.close()
      else call.abort()
      await assert.rejects(work, /ABORTED/)
    }
    assert.equal(r.cancelled(), true)
    await assert.rejects(jobs.wait(owner, key, signal()), /PLANNER_EXPIRED/)
    assert.equal(r.calls(), 1)
    assert.equal(await jobs.start(owner, signal(), async () => 'next'), 'next')
  }
})

test('an aborted start never dispatches and a failed job is never repeated', async () => {
  const jobs = new PlannerJobs(5, 2000)
  const r = review()
  await assert.rejects(jobs.start(owner, AbortSignal.abort(), r.run), /ABORTED/)
  assert.equal(r.calls(), 0)
  let reject!: (e: Error) => void
  const ticket = pending(
    await jobs.start(
      owner,
      signal(),
      () =>
        new Promise((_, fail) => {
          reject = fail
        })
    )
  )
  reject(Error('TIMEOUT'))
  await assert.rejects(jobs.wait(owner, ticket, signal()), /TIMEOUT/)
  await assert.rejects(jobs.wait(owner, ticket, signal()), /PLANNER_EXPIRED/)
})
