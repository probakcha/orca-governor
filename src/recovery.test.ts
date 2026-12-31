import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { plannerRoute, plannerKind, recheckRoute } from './router.ts'
import { preferences } from './types.ts'
import type { Provider } from './types.ts'
import { Availability, askAvailable } from './availability.ts'
import { RetryOffers, verifyRetry, retryCatalog, requestDigest } from './recovery.ts'
import { readLedger } from './activity.ts'
import type { Activity } from './activity.ts'
import { adjustment, experience } from './insights.ts'

const question = 'Governor 플러그인이 개선·보완할 점이 있는지 확인해줄래?'
const now = Date.now()
function provider(id = 'antigravity', models = ['gemini-4-neon', 'gemini-4-hydrogen']): Provider {
  return {
    id,
    name: id,
    primary: true,
    remaining: 88,
    reset: null,
    unavailable: false,
    models: models.map((model, i) => ({
      id: model,
      label: model,
      primary: i === 0,
      efforts: ['low', 'medium', 'high', 'xhigh']
    })),
    accounts: [
      {
        key: id === 'codex' ? 'b'.repeat(24) : 'a'.repeat(24),
        label: 'active',
        active: true,
        system: false,
        canSwitch: false,
        unavailable: false,
        duplicate: false,
        remaining: 88,
        reset: null,
        updated: now,
        windows: []
      }
    ]
  }
}
const input = (options: Record<string, unknown> = {}, providers = [provider()]) => ({
  mode: 'ask' as const,
  goal: question,
  stats: [],
  lang: 'ko' as const,
  providers,
  policy: preferences({ allowUltra: true, allowPersistent: true, ...options })
})
const original = plannerRoute(input())!
function row(outcome: Activity['outcome'] = 'timeout', offset = 0): Activity {
  const id = randomUUID()
  return {
    id,
    goal: id,
    topic: 'governor',
    area: 'demo',
    stage: 'ask',
    depth: 3,
    kind: 'analysis',
    agent: original.agent,
    model: original.model,
    effort: 'high',
    at: now - 241000 + offset,
    ms: 240000,
    outcome,
    reviewRequest: true
  }
}
test('Quality uses high for a routine read-only review and keeps deeper effort for complex work', () => {
  for (const allow of [
    { allowUltra: true, allowPersistent: false },
    { allowUltra: false, allowPersistent: true },
    { allowUltra: true, allowPersistent: true }
  ]) {
    const i = input({ ...allow, strategy: 'economy' })
    assert.equal(i.policy.strategy, 'quality')
    assert.equal(plannerKind(i.goal, i.mode), 'analysis')
    for (const goal of [question, 'Review this plugin for possible improvements']) {
      const r = plannerRoute({ ...i, goal })!
      assert.equal(r.model, 'gemini-4-neon')
      assert.equal(r.effort, 'high')
      assert.match(r.reason, /품질 우선/)
    }
    for (const goal of [
      '아키텍처와 동시성 검토',
      '결제 코드 검토',
      '코드 심층 검토',
      'Review multiple modules',
      'Thorough review of this plugin'
    ])
      assert.equal(plannerRoute({ ...i, goal })?.effort, 'xhigh', goal)
    assert.equal(plannerRoute({ ...i, mode: 'auto' })?.effort, 'xhigh')
    assert.equal(recheckRoute(original, i.providers, i.policy, 'ko')?.effort, 'xhigh')
    for (const name of ['gemini-flash', 'gemini-4-hydrogen', 'gemini-4-mini', 'model-orchestrator']) {
      assert.equal(recheckRoute(original, [provider('antigravity', [name])], i.policy, 'ko'), null)
    }
  }
})
test('The first timeout excludes one model immediately, including after a restart, and expires without moving', () => {
  let time = now
  const health = new Availability(() => time)
  const i = { ...input(), health }
  assert.equal(plannerRoute(i)?.model, original.model)
  health.fail(original, 'timeout')
  assert.notEqual(plannerRoute(i)?.model, original.model)
  assert.equal(health.delay(original), 120000)
  const restored = new Availability(() => time)
  const history = [row()]
  restored.restore(history)
  assert.equal(restored.delay(original), 119000)
  assert.equal(restored.delay({ ...original, agent: 'codex' }), 0)
  assert.equal(restored.delay({ ...original, model: 'another' }), 0)
  time += 119001
  restored.restore(history)
  assert.equal(restored.delay(original), 0)
  const firstPenalty = restored.penalty(original)
  time += 20 * 60000
  assert(restored.penalty(original) > 0 && restored.penalty(original) < firstPenalty)
  time += 40 * 60000
  assert.equal(restored.penalty(original), 0)
  for (const rows of [
    [row('answered', 800), row()],
    [{ ...row(), stage: 'execute' as const }],
    [{ ...row(), verification: true }],
    [row('timeout', 600000)],
    [row('timeout', -610000)]
  ]) {
    const other = new Availability(() => now)
    other.restore(rows)
    assert.equal(other.delay(original), 0)
  }
})
test('Timed out reviews affect reliability in their own cohort and never create review evidence', () => {
  const rows = Array.from({ length: 5 }, () => row())
  const restored = readLedger({ rows: [...rows, { ...row(), reviewRequest: 'private' }] }).rows
  assert.equal(restored.length, 6)
  assert.equal(restored.filter((r) => r.reviewRequest).length, 5)
  const data = experience(restored, 'demo', now)
  const reviews = data.find((r) => r.reviewTask)!
  assert.equal(reviews.timedOut, 5)
  assert.equal(reviews.reviews, 0)
  assert.equal(reviews.tokens, null)
  assert.equal(reviews.reviewSamples, 0)
  assert((adjustment(data, { ...reviews, review: true }, 'quality')?.value ?? 0) < 0)
  assert.equal(adjustment(data, { ...reviews, review: false }, 'quality'), undefined)
})
test('A proven preflight timeout allows one alternative. An uncertain send never does.', async () => {
  for (const [code, sent, switched, n] of [
    ['PREFLIGHT_TIMEOUT', false, false, 2],
    ['PREFLIGHT_TIMEOUT', true, false, 1],
    ['PREFLIGHT_TIMEOUT', false, true, 1],
    ['TIMEOUT', false, false, 1],
    ['TIMEOUT', true, false, 1],
    ['START_FAILED', true, false, 1]
  ] as const) {
    let calls = 0
    const result = askAvailable({
      route: { ...original },
      health: new Availability(),
      aborted: () => false,
      sent: () => sent,
      switched: () => switched,
      send: async () => {
        if (++calls === 1) throw Error(code)
        return 'yes'
      },
      alternative: async () => ({ ...original, agent: 'codex', model: 'other' })
    })
    if (n === 2) assert.equal(await result, 'yes')
    else await assert.rejects(result, new RegExp(code))
    assert.equal(calls, n)
  }
})
test('A user-initiated retry is single use, bound to panel, workspace, active login, model, effort, policy and evidence', () => {
  let at = now
  const offers = new RetryOffers(() => at)
  const i = input()
  const groupId = randomUUID()
  const digest = requestDigest('private source', i.policy)
  const reply = offers.offer('A', 'p', { digest, route: original, goal: groupId }, i)!
  assert.equal(reply.model, 'gemini-4-hydrogen')
  assert.doesNotMatch(JSON.stringify(reply), /private|a{24}|source|hold|digest/)
  const take = (key = 'A', panel = 'p', token: string = reply.token) => offers.take(key, panel, token)
  for (const call of [() => take('other'), () => take('A', 'other'), () => take('A', 'p', 'forged')])
    assert.throws(call, /STALE_RETRY/)
  const ticket = take()
  assert.equal(ticket.goal, groupId)
  assert.throws(() => take(), /STALE_RETRY/)
  const restricted = retryCatalog(i.providers, ticket.target)
  assert.equal(restricted.length, 1)
  assert.equal(restricted[0].models.length, 1)
  assert.equal(restricted[0].accounts![0].held, original.account?.estimate.cost)
  assert.equal(i.providers[0].accounts![0].held, undefined)
  const route = plannerRoute({ ...i, providers: restricted })!
  verifyRetry(ticket, route, digest)
  for (const change of [
    { account: { ...route.account!, change: true } },
    { account: { ...route.account!, key: 'other' } },
    { agent: 'claude' },
    { model: 'changed' },
    { effort: 'max' }
  ])
    assert.throws(() => verifyRetry(ticket, { ...route, ...change }, digest), /STALE_RETRY/)
  for (const hash of [
    requestDigest('different', i.policy),
    requestDigest('private source', { ...i.policy, askCode: false })
  ])
    assert.throws(() => verifyRetry(ticket, route, hash), /STALE_RETRY/)
  const later = offers.offer('A', 'p', { digest, route: original, goal: groupId }, i)!
  at += 300001
  assert.throws(() => take('A', 'p', later.token), /STALE_RETRY/)
})
test('A retry respects provider pins, opt-outs, group membership, spare capacity and fresh availability', () => {
  const offers = new RetryOffers()
  const codex = provider('codex', ['astra'])
  const only = provider('antigravity', [original.model])
  const choose = (i: ReturnType<typeof input>) =>
    offers.offer('A', 'p', { digest: 'digest', route: original, goal: randomUUID() }, i)
  assert.equal(choose(input({}, [only, codex]))?.model, 'astra')
  for (const policy of [{ planner: 'local' }, { planner: 'antigravity' }, { blocked: ['codex'] }])
    assert.equal(choose(input(policy, [only, codex])), undefined)
  const grouped = input({}, [only, codex])
  grouped.policy.pool = {
    id: 'one',
    name: 'one',
    strategy: 'auto',
    switching: true,
    members: [original.account!.key],
    floors: {},
    rules: []
  }
  assert.equal(choose(grouped), undefined)
  for (const patch of [
    { active: false },
    { remaining: null },
    { remaining: 10 },
    { unavailable: true },
    { duplicate: true }
  ]) {
    const other = provider('codex', ['other'])
    Object.assign(other.accounts![0], patch)
    assert.equal(choose(input({}, [only, other])), undefined)
  }
  const low = provider()
  low.accounts![0].remaining = 10 + original.account!.estimate.cost
  assert.equal(choose(input({}, [low])), undefined)
  const health = new Availability()
  health.fail({ agent: 'codex', model: 'astra' }, 'timeout')
  assert.equal(choose({ ...input({}, [only, codex]), ...{ health } }), undefined)
})
