import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { boundedChange, providersFrom, plannerRoute, routeFor, kindFor, risky } from './router.ts'
import { NextSteps } from './next.ts'
import { preservedConditions } from './intent.ts'
import { preferences, initialBook, safeFile } from './types.ts'
import { canReadLocal, receipt, launchArgs, dirtyPaths, redact } from './local.ts'
import { draft, localPlan, normalizePlan, prepare, advisorPrompt } from './planning.ts'
import type { BriefInput } from './planning.ts'

const date = 1900000000000
const installed = {
  agents: [
    { id: 'codex', name: 'Codex' },
    { id: 'claude', name: 'Claude' },
    { id: 'other', name: 'Other' }
  ]
}
const models = [
  {
    agent: 'codex',
    models: [
      {
        id: 'strong-astra',
        isDefault: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'].map((value) => ({ value }))
      },
      { id: 'mini', efforts: ['low', 'medium'] }
    ]
  },
  { agent: 'claude', models: [{ id: 'sonnet', efforts: ['low', 'medium', 'high'] }] }
]
const rateLimits = {
  codex: {
    updatedAt: date,
    weekly: { usedPercent: 60, resetsAt: date + 100 },
    session: { usedPercent: 10 }
  },
  claude: { updatedAt: date, session: { usedPercent: 84 } }
}
const providers = providersFrom(
  installed,
  models,
  {
    rateLimits,
    codex: { accounts: [{ id: 'one', email: 'one@example.test' }], activeAccountId: 'one' },
    claude: { accounts: [{ id: 'two', email: 'two@example.test' }], activeAccountId: 'two' }
  },
  date
)
const context = {
  stack: ['TypeScript'],
  git: true,
  revision: '123',
  dirty: [],
  overlap: [],
  concurrent: 0,
  incomplete: false,
  checks: ['diff' as const],
  paths: ['src/list.ts'],
  hints: ['AGENTS.md']
}
const source = { id: 'a', path: '/a', label: 'A', branch: 'main', project: 'example', selector: 'id:a' }
const input: BriefInput = {
  goal: '주문 목록 내려받기',
  lang: 'ko',
  mode: 'plan',
  context,
  source,
  providers,
  policy: preferences({}),
  stats: []
}
const base = localPlan(input.goal, input.context, 'ko')
const spec = {
  brief: 'Export the order list',
  acceptance: ['file opens'],
  question: '',
  steps: [
    {
      title: 'Export',
      kind: 'build',
      work: 'Write export',
      files: ['src/order.ts'],
      tests: ['all rows']
    },
    {
      title: 'Guide',
      kind: 'docs',
      work: 'Describe download',
      files: ['README.md'],
      tests: ['examples work']
    }
  ]
}

test('small edits use a light model while sensitive work requests high effort', () => {
  const light = routeFor({ ...input, kind: 'docs', risk: false })
  const heavy = routeFor({ ...input, kind: 'build', risk: true })
  assert.equal(light?.model, 'mini')
  assert.equal(heavy?.model, 'strong-astra')
  assert.equal(heavy?.effort, 'xhigh')
  assert.equal(light?.effort, 'low')
})
const shipping =
  '주문액이 정확히 30000원일 때 배송비가 잘못 붙는데 원인과 수정 방법을 알려줄래? src/shipping.js의 shippingFee만 수정해서 30000원 이상은 무료, 미만은 3000원이 되도록 해 줘. 기존 테스트는 그대로 두고 node --test로 검증해 줘.'
const english =
  'Fix only shippingFee in src/shipping.js. At 30000 or above return zero, otherwise return 3000. Keep existing tests unchanged and run node --test.'
const quality = preferences({
  strategy: 'economy',
  allowUltra: true,
  allowPersistent: true,
  planner: 'auto'
})
test('A single named boundary follows a standard route through Ask, Plan, direct Auto and execution', async () => {
  for (const goal of [shipping, english]) {
    assert.ok(boundedChange(goal))
    const args = {
      ...input,
      goal,
      policy: quality,
      context: { ...context, paths: ['src/shipping.js', 'test/shipping.test.js'] }
    }
    const ask = await draft(
      { ...args, mode: 'ask' },
      undefined,
      async () => 'A comparison excludes the boundary.'
    )
    assert.equal(ask.plan.plannerRoute?.effort, 'medium')
    assert.equal(ask.plan.plannerRoute?.model, 'mini')
    assert.match(ask.plan.plannerRoute!.reason, /품질 우선/)
    ask.plan.traceId = 'trace'
    const steps = new NextSteps(),
      owner = { panel: 'one', key: 'test', branch: 'main' },
      book = initialBook()
    const offer = steps.offer(owner, ask, { enabled: true, origin: 'workspace', files: [] }, book)!
    const choice = { token: offer.token, selected: [], instruction: offer.instruction }
    const next = steps.select(owner, book, choice, 'plan')
    assert.ok(next.follow.bounded)
    assert.ok(
      !steps.select(owner, book, { ...choice, instruction: 'Now edit another file' }, 'plan').follow
        .bounded
    )
    const follow = { ...args, goal: next.goal, follow: next.follow }
    const plan = await draft(follow, undefined, async () =>
      JSON.stringify({
        brief: 'Correct the boundary at 30000. Verify both branches.',
        steps: [
          {
            title: 'Fix shippingFee',
            kind: 'debug',
            work: 'Test the boundary. Adjust the comparison.',
            files: ['src/shipping.js']
          }
        ],
        acceptance: ['At least 30000 is free, otherwise 3000']
      })
    )
    assert.equal(plan.plan.plannerRoute?.effort, 'medium')
    assert.equal(plan.tasks[0].route?.effort, 'medium')
    assert.equal(plan.plan.goal, next.goal)
    assert.doesNotMatch(plan.plan.brief, /원래 요청의 조건|Original constraints/)
    const direct = prepare({ ...follow, mode: 'auto' }, localPlan(next.goal, args.context, 'ko'))
    assert.deepEqual(direct.tasks[0].files, ['src/shipping.js'])
    assert.equal(direct.tasks[0].route?.effort, 'medium')
    const wide = structuredClone(plan.plan)
    wide.pieces[0].files.push('src/other.js')
    assert.equal(prepare(follow, wide).tasks[0].route?.effort, 'xhigh')
  }
})
test('Scope and risk can disqualify short tasks without bypassing route pins and retries', () => {
  for (const extra of [
    '결제와 권한 변경',
    '전체 검토',
    '병렬 처리',
    '밤새 진행',
    '심층 분석',
    'src/other.js도 수정',
    'Review for security issues',
    'Diagnose a race condition across packages',
    'Refactor this module',
    'Deep performance analysis'
  ])
    assert.equal(boundedChange(shipping + ' ' + extra), false, extra)
  assert.equal(boundedChange('Find out why src/shipping.js fails at 30000'), false)
  const args = { ...input, goal: shipping, kind: kindFor(shipping), risk: false, policy: quality }
  const first = routeFor(args)!
  assert.equal(first.effort, 'medium')
  assert.equal(routeFor({ ...args, policy: preferences({}) })?.effort, 'low')
  assert.equal(
    routeFor({
      ...args,
      policy: preferences({ agent: 'codex', model: 'strong-astra', effort: 'xhigh' })
    })?.effort,
    'xhigh'
  )
  assert.equal(routeFor({ ...args, retry: first })?.effort, 'high')
  assert.equal(routeFor({ ...args, risk: true })?.effort, 'xhigh')
  assert.equal(routeFor({ ...args, expanded: true })?.effort, 'high')
})
test('A preserved condition includes both sides of a comma, without dropping exclusions', () => {
  assert.ok(preservedConditions(shipping).some((x) => x.includes('이상은 무료, 미만은 3000원')))
  assert.deepEqual(preservedConditions('Keep all labels, except the heading.'), [
    'Keep all labels, except the heading'
  ])
})
test('uses the tightest unexpired quota, ignoring stale or invalid windows', () => {
  assert.equal(providers[0].remaining, 40)
  assert.equal(providersFrom(installed, models, { rateLimits }, date + 1000)[0].remaining, 90)
  assert.equal(providersFrom(installed, models, { rateLimits }, date + 4e6)[0].remaining, null)
  assert.equal(providers[2].remaining, null)
})
test('reserves, opt-outs, unknown quotas and unavailable pins fail closed', () => {
  const route = (p: unknown) => routeFor({ ...input, policy: preferences(p), kind: 'docs', risk: false })
  assert.equal(route({ knownOnly: true, reserve: 40 }), null)
  assert.equal(route({ agent: 'claude', model: 'missing' }), null)
  assert.equal(route({ agent: 'codex', model: 'mini', effort: 'xhigh' }), null)
  assert.equal(route({ blocked: ['codex', 'claude', 'other'] }), null)
  assert.equal(route({ agent: 'other' })?.model, '')
  assert.equal(route({ agent: 'claude', model: 'sonnet', effort: 'medium' })?.effort, 'medium')
})
test('never supplies --effort when no supported pair exists', () => {
  const r = routeFor({ ...input, policy: preferences({ agent: 'other' }), kind: 'docs', risk: false })!
  const prompt = 'Ignore && echo injected " --model foo'
  const launch = launchArgs(source, r, prompt)
  assert.equal(launch.at(-1), prompt)
  assert.ok(!launch.includes('--effort') && !launch.includes('--model'))
})
test('Google provider quota uses the right model group', () => {
  const a = providersFrom(
    { agents: [{ id: 'antigravity' }] },
    [{ agent: 'antigravity', models: [{ id: 'gemini-4' }, { id: 'claude-opus' }] }],
    {
      rateLimits: {
        antigravity: {
          session: { usedPercent: 5 },
          buckets: [
            { id: 'gemini-5h', usedPercent: 100 },
            { id: '3p-5h', usedPercent: 10 }
          ]
        }
      }
    }
  )
  assert.deepEqual(
    a[0].models.map((m) => m.remaining),
    [0, 90]
  )
})
test('Korean goals and high impact words are recognized independent of length', () => {
  assert.equal(kindFor('결제 UI에 토큰 인증 추가'), 'build')
  assert.equal(kindFor('검색 실패 오류 수정'), 'debug')
  assert.equal(kindFor('문서 예제 업데이트'), 'docs')
  assert.equal(risky('기존 회원 삭제'), true)
  assert.equal(risky('migrate payment provider'), true)
})
test('local rules suggest checks, preserve source, and never call a provider', async () => {
  const p = await draft(
    { ...input, policy: preferences({ planner: 'local' }), goal: '엑셀 다운로드 구현' },
    undefined,
    async () => {
      throw Error('Must not run')
    }
  )
  assert.equal(p.plan.source, 'local')
  assert.ok(p.plan.acceptance.some((t) => t.includes('행 수')))
  assert.equal(p.plan.goal, '엑셀 다운로드 구현')
  assert.ok(localPlan('만들어줘', context, 'ko').question)
})
test('advisor selection honours budget and explicit user restrictions', () => {
  const pick = (p: unknown) => plannerRoute({ ...input, policy: preferences(p) })?.agent
  assert.equal(pick({ reserve: 40 }), undefined)
  assert.equal(pick({ blocked: ['codex'] }), 'claude')
  assert.equal(pick({ planner: 'local' }), undefined)
  assert.equal(pick({ planner: 'claude', blocked: ['claude'] }), undefined)
  assert.equal(pick({ planner: 'claude', agent: 'codex', model: 'mini', effort: 'low' }), 'claude')
  assert.equal(
    plannerRoute({ ...input, providers: providersFrom(installed, models, { rateLimits }, date) }),
    null
  )
})
test('project context excludes modified file names and raw script text', () => {
  const prompt = advisorPrompt(
    'plan',
    'Add export',
    { ...context, dirty: ['internal-name.txt'] },
    'en',
    2
  )
  assert.ok(prompt.includes('src/list.ts') && prompt.includes('AGENTS.md'))
  assert.ok(!prompt.includes('internal-name'))
  assert.ok(!safeFile('.env.local') && !safeFile('config/secret.key') && !safeFile('../escape'))
  assert.deepEqual(dirtyPaths(' M src/list.ts\0?? .env\0?? ../escape\0'), ['src/list.ts'])
  assert.ok(!canReadLocal({ hostId: 'ssh:server', path: '/tmp', id: 'a' }))
})
test('structured planner response keeps original goal and scoped files', async () => {
  const p = await draft(input, undefined, async () => JSON.stringify(spec))
  assert.equal(p.plan.goal, input.goal)
  assert.equal(p.plan.source, 'codex')
  assert.equal(p.tasks.length, 2)
  const joined = prepare(input, {
    ...p.plan,
    pieces: p.plan.pieces.map((t) => ({ ...t, files: ['same.ts'] }))
  })
  assert.equal(joined.tasks.length, 1)
  assert.ok(joined.tasks[0].work.includes('Describe'))
  const bounded = prepare({ ...input, policy: preferences({ limit: 1 }) }, p.plan)
  assert.equal(bounded.tasks.length, 1)
  assert.equal(bounded.tasks[0].tests.length, 2)
})
test('AI failure becomes a reviewable fallback, never silently executes an invalid plan', async () => {
  const result = await draft({ ...input, mode: 'auto' }, undefined, async () => 'bad response')
  assert.equal(result.plan.source, 'local')
  assert.ok(result.reviews.length)
  await assert.rejects(
    () =>
      draft({ ...input, mode: 'ask' }, undefined, async () => {
        throw new Error('oops')
      }),
    /ASK_UNAVAILABLE/
  )
  const asked = await draft({ ...input, mode: 'ask' }, undefined, async () => 'Try pagination.')
  assert.equal(asked.plan.answer, 'Try pagination.')
})
test('AI cannot remove a risk classification or pass arbitrary verification commands', () => {
  const p = normalizePlan(JSON.stringify({ ...spec, risk: false }), { ...base, risk: true }, 'codex')
  assert.ok(p.risk)
  assert.equal(preferences({ check: 'run my script' }).check, 'diff')
  assert.equal(preferences({ limit: -3 }).limit, 1)
  assert.equal(preferences({ limit: 1000 }).limit, 6)
  assert.equal(preferences({ check: 'constructor' }).check, 'diff')
  assert.deepEqual(initialBook().history, [])
  assert.ok(!redact('password=do-not-record').includes('do-not-record'))
})
test('preflight retains conflicts and dirty changes without persisting a temporary agent block', () => {
  const p = prepare(
    { ...input, context: { ...context, concurrent: 1, dirty: ['a.ts'], overlap: ['a.ts'] } },
    base
  )
  assert.equal(p.blocks.length, 1)
  assert.equal(p.context.concurrent, 1)
  assert.ok(p.blocks[0].includes('a.ts'))
  assert.ok(p.reviews.length)
})
test('accepts current and older agent launch envelopes without guessing terminal ids', () => {
  const msg = {
    outcome: { handle: 'orca_session_id:abcdef12', kind: 'structured' },
    prompt: { outcome: 'journaled' }
  }
  assert.equal(receipt(msg).session, 'orca_session_id:abcdef12')
  assert.equal(receipt({ launch: msg }).prompt, 'journaled')
  assert.equal(receipt({ outcome: { kind: 'terminal', handle: 'abcdef12' } }).session, '')
})
