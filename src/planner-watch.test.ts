import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runFile, binary } from './local.ts'
import { responseWatch } from './planner-watch.ts'
import { plannerAnswer } from './orca-planner.ts'

const lines = (...rows: unknown[]) => rows.map((x) => JSON.stringify(x)).join('\n')
const result = { status: 'SUCCESS', finished_reason: 'done', num_turns: 1, response: '준비 완료' }
const success = lines({ event: 'init' }, { event: 'result', result })
const claude = lines({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  stop_reason: 'end_turn',
  result: '준비 완료'
})
const codex = lines(
  { type: 'item.completed', item: { type: 'agent_message', text: '준비 완료' } },
  { type: 'turn.completed' }
)
const snap = (stdout: string) => ({ code: 0, stdout, stderr: '', cut: false })
const push = (watch: ReturnType<typeof responseWatch>, row: unknown) =>
  watch.output(Buffer.from(JSON.stringify(row) + '\n'))
const step = (text_delta: string) => ({ event: 'step_update', step_update: { text_delta } })

// A real process, with no provider, real login, external service or project files.
async function child(agent: string, stdout: string, end = '', cancel?: AbortController) {
  const cwd = await mkdtemp(join(tmpdir(), 'governor-watch-'))
  try {
    const watch = responseWatch(agent)
    const output = watch.output
    const script = [
      'const b = Buffer.from(' + JSON.stringify(stdout) + ')',
      'const n=b.indexOf("준")+1',
      'process.stdout.write(b.subarray(0,n))',
      'setTimeout(()=>process.stdout.write(b.subarray(n)),20)',
      'setTimeout(()=>process.exit(9),9000)',
      end
    ].join('\n')
    return await runFile(binary('node', cwd), ['-e', script], cwd, 4000, '', cancel?.signal, undefined, {
      ...watch,
      output(bytes) {
        const candidate = output(bytes)
        if (candidate && cancel) setTimeout(() => cancel.abort(), 20)
        return candidate
      }
    })
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 })
  }
}

test('A verified final answer survives an idle child, split UTF-8 and absent last newline', async () => {
  await Promise.all(
    [
      ['antigravity', success + '\n'],
      ['antigravity', success],
      ['claude', claude],
      ['codex', codex]
    ].map(async ([agent, data]) => {
      const received = await child(agent, data)
      assert.equal(received.stdout, data)
      assert.equal(plannerAnswer(agent, received), '준비 완료')
    })
  )
})
test('Cancellation, normal failure, extra frames and truncated output beat early success', async () => {
  const [failed, duplicate, truncated] = await Promise.all([
    child('antigravity', success, 'setTimeout(()=>process.exit(3),55)'),
    child('antigravity', success, 'setTimeout(()=>process.stdout.write("\\n"+b.toString()),55)'),
    child('antigravity', success + '\n', 'setTimeout(()=>process.stdout.write("{"),55)'),
    assert.rejects(child('antigravity', success, '', new AbortController()), /ABORTED/)
  ])
  assert.equal(failed.code, 3)
  for (const r of [failed, duplicate, truncated])
    assert.throws(() => plannerAnswer('antigravity', r), /UNCONFIRMED_ANSWER/)
})
test('Even an explicit terminal frame cannot override a timeout, tool operation or refused completion', () => {
  for (const [agent, data] of [
    ['antigravity', lines({ event: 'result', result: { ...result, finished_reason: 'TIME_LIMIT' } })],
    [
      'antigravity',
      lines(
        { event: 'message', message: { content: [{ type: 'tool_use' }] } },
        { event: 'result', result }
      )
    ],
    ['antigravity', lines({ event: 'error', error: true }, { event: 'result', result })],
    ['antigravity', lines({ event: 'result', result }, { event: 'step_update' })],
    ['claude', claude.replace('end_turn', 'max_tokens')],
    ['codex', codex + '\n' + codex]
  ]) {
    const watch = responseWatch(agent)
    watch.output(Buffer.from(data + '\n'))
    assert(watch.terminal(snap(data)))
    assert.throws(() => plannerAnswer(agent, snap(data)), /TIMEOUT|UNCONFIRMED_ANSWER/)
  }
})
test('Headers, user input, reasoning, malformed data and heartbeat traffic never extend the timer', () => {
  for (const agent of ['antigravity', 'codex', 'claude']) {
    const phases: string[] = []
    const watch = responseWatch(agent, (phase) => phases.push(phase))
    for (const event of [
      { event: 'init' },
      { event: 'user', message: { role: 'user', content: [{ type: 'text', text: 'private' }] } },
      { event: 'step_update', step_update: { thinking_delta: 'private' } },
      { type: 'item.completed', item: { type: 'reasoning', text: 'private' } },
      { type: 'heartbeat', text: 'fake' },
      step(' ')
    ])
      push(watch, event)
    watch.output(Buffer.from('not json\n{"event":"res'))
    assert.equal(watch.terminal(snap('no result')), false)
    assert.equal(watch.extend(), 0)
    assert.deepEqual(phases, [])
  }
})
test('Real answer progress gets up to two extra minutes, with a 45-second idle cutoff', () => {
  const phases: string[] = []
  let now = 230000
  const watch = responseWatch(
    'antigravity',
    (p) => phases.push(p),
    () => now
  )
  const utf8 = Buffer.from(JSON.stringify(step('토큰')) + '\n')
  for (const b of utf8) watch.output(Buffer.from([b]))
  now = 240000
  assert.equal(watch.extend(), 35000)
  now = 270000
  push(watch, step('토큰'))
  assert.equal(watch.extend(), 5000)
  for (now = 275000; now < 360000; now += 5000) {
    push(watch, step(String(now)))
    assert.equal(watch.extend(), Math.min(45000, 360000 - now))
  }
  push(watch, step('more'))
  assert.equal(watch.extend(), 0)
  assert.deepEqual(phases, ['receiving', 'extended'])
  const codexWatch = responseWatch('codex', undefined, () => now)
  push(codexWatch, { type: 'item.completed', item: { type: 'agent_message', text: 'answer' } })
  now += 45000
  assert.equal(codexWatch.extend(), 0)
})
test('An unchanged CLI or unrecognized agent cannot get early success from arbitrary JSON', () => {
  for (const [agent, data] of [
    ['codex', success],
    ['antigravity', claude],
    ['claude', codex],
    ['other', success]
  ]) {
    const watch = responseWatch(agent)
    watch.output(Buffer.from(data + '\n'))
    assert(!watch.terminal(snap(data)))
    assert.equal(watch.extend(), 0)
  }
})
