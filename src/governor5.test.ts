import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Provider, Source } from './types.ts'
import { preferences } from './types.ts'
import type { Activity } from './activity.ts'
import { readLedger } from './activity.ts'
import { adjustment, experience, dashboard, reportData } from './insights.ts'
import { plannerRoute, planningPolicy, recheckRoute } from './router.ts'
import { contextFor, binary, runFile } from './local.ts'
import { allowedPaths, projectFile } from './project.ts'
import { localSyntax } from './syntax.ts'
import { reviewFor, reviewTrace } from './review.ts'
import { advisorPrompt, draft } from './planning.ts'
import { numbered } from './evidence.ts'
import type { Reviewed, ReviewStats } from './findings.ts'
import { assess, applyCheck, renderReview, targetedCheck } from './findings.ts'

const goal =
  '제공된 프로젝트 자료를 바탕으로 Governor 플러그인의 개선·보완 가능성을 검토하고 근거와 사용자 영향을 포함해 우선순위별로 제안한다.'
const quality = preferences({ strategy: 'quality' })
const catalog = (remaining: number | null = 88): Provider => ({
  id: 'codex',
  name: 'Codex',
  primary: true,
  unavailable: false,
  remaining,
  reset: null,
  models: [
    {
      id: 'full',
      label: 'Full',
      efforts: ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'],
      primary: true
    }
  ],
  accounts: [
    {
      key: 'a'.repeat(24),
      label: 'A',
      active: true,
      system: false,
      canSwitch: true,
      unavailable: false,
      duplicate: false,
      remaining,
      reset: null,
      updated: Date.now(),
      windows: []
    }
  ]
})
const primary = () =>
  plannerRoute({ goal, mode: 'ask', lang: 'ko', providers: [catalog()], policy: quality, stats: [] })!
const issue = {
  title: 'Candidate lost',
  priority: 'high',
  condition: 'A short input reaches the limit',
  impact: 'Incomplete result',
  fix: 'Check boundary',
  kind: 'truncation',
  status: 'supported',
  risk: 'other',
  refs: ['F1:2']
}
const answer = (...items: unknown[]) => JSON.stringify({ findings: items })
async function fixture(task: (s: Source) => Promise<void>) {
  const path = await mkdtemp(join(tmpdir(), 'governor-v5-'))
  try {
    await writeFile(join(path, 'tsconfig.json'), '{}')
    await task({
      path,
      id: 'folder:test',
      label: 'Test',
      branch: '',
      project: null,
      selector: 'folder:test'
    })
  } finally {
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  }
}

test('v4 saved policies and callers with either checkbox enabled prefer quality, never a special planner', () => {
  for (const options of [
    { allowUltra: true },
    { allowPersistent: true },
    { allowUltra: true, allowPersistent: true }
  ]) {
    for (const strategy of ['economy', 'balanced', 'quality'] as const) {
      const p = { ...preferences({ strategy }), ...options }
      assert.equal(preferences(p).strategy, 'quality')
      const planner = planningPolicy(p)
      assert.equal(planner.strategy, 'quality')
      assert.ok(!planner.allowPersistent && !planner.allowUltra)
      assert.equal(
        plannerRoute({ goal, mode: 'ask', lang: 'ko', providers: [catalog()], policy: p, stats: [] })!
          .effort,
        primary().effort
      )
    }
  }
  assert.equal(
    preferences({ strategy: 'economy', allowUltra: 1, allowPersistent: 'yes' }).strategy,
    'economy'
  )
})

test('tracked files excluded beyond the first 48 are replaced, including in nested trees', async () => {
  await fixture(async (s) => {
    await mkdir(join(s.path, 'src'))
    for (let i = 0; i < 100; i++)
      await writeFile(join(s.path, 'src', (i < 60 ? 'a' : 'z') + i + '.ts'), 'export const visible=' + i)
    await writeFile(join(s.path, 'src', '.aiignore'), 'a*.ts\n')
    for (const args of [
      ['init', '-q'],
      ['add', '.']
    ]) {
      const git = await runFile(binary('git', s.path), args, s.path)
      assert.equal(git.code, 0)
    }
    for (const ro of [true, false]) {
      const c = await contextFor(s, [], 0, 'Review candidates', ro)
      assert.equal(c.paths.length, ro ? 32 : 16)
      assert.ok(c.paths.every((p) => p.startsWith('src/z')))
    }
    await writeFile(join(s.path, '.cursorignore'), 'src/\n')
    assert.deepEqual(await allowedPaths(s.path, ['src/z66.ts']), [])
  })
})

test('abort propagates during a bounded read, through discovery, and after a final file', async () => {
  await fixture(async (s) => {
    await writeFile(join(s.path, 'one.ts'), 'x'.repeat(145000))
    const controller = new AbortController()
    const loading = projectFile(s.path, 'one.ts', 160000, controller.signal)
    controller.abort()
    await assert.rejects(loading, /ABORTED/)
    await assert.rejects(contextFor(s, [], 0, 'code review', true, controller.signal), /ABORTED/)
    const c = await contextFor(s, [], 0, 'code review', true)
    const last = new AbortController()
    const reading = reviewFor(s, c, 'code review', true, last.signal)
    last.abort()
    await assert.rejects(reading, /ABORTED/)
    const afterRead = new AbortController()
    const indexing = localSyntax(new Map([['ok.ts', 'export const ready=true']]), afterRead.signal)
    afterRead.abort()
    await assert.rejects(indexing, /ABORTED/)
  })
})
function pipeline(n = 32, change = '') {
  return new Map([
    [
      'catalog.ts',
      "const rules=['a','b','c','d','e','f']\nexport function list(){const docs=rules.filter(Boolean);return {docs}}"
    ],
    [
      'build.ts',
      "import {list as discover} from './catalog.js'\nimport type {Payload} from './shape.ts'\nexport async function assemble(input:string[], flag:boolean):Promise<Payload>{\nconst result:Payload={a:[],b:[]}\nconst data=await discover()\nconst first=data.docs.map(x=>x)\nresult.a=first.filter(Boolean)\nresult.b=input.slice(0,flag?" +
        n +
        ':16)\n' +
        change +
        '\nreturn result\n}'
    ],
    [
      'view.ts',
      "import type {Payload} from './shape.ts'\nexport function preview(x:Payload){return [...new Set([...x.a,...x.b])].slice(0,38)}"
    ]
  ])
}
test('multi-file bound follows imported producer, type, filter, map, Set and both conditional limits', async () => {
  const index = await localSyntax(pipeline())
  assert.equal(index.parsed, 3)
  assert.ok(index.links.some((l) => l.from.path === 'build.ts' && l.to.path === 'catalog.ts'))
  const bound = index.limits.find((l) => l.at.path === 'view.ts')!
  assert.deepEqual(bound.parts, [6, 32])
  assert.equal(bound.upper, 38)
  assert.ok(bound.conditional)
  assert.equal(new Set(bound.via.map((p) => p.path)).size, 3)
  const larger = (await localSyntax(pipeline(33))).limits[0]
  assert.equal(larger.upper, 39)
  const changed = await localSyntax(pipeline(32, 'result.b.push("more")'))
  assert.equal(changed.limits.length, 0)
})

test('the actual Governor excerpt cap has the upstream guide and path bounds as a conditional counterexample', async () => {
  const files = new Map<string, string>()
  for (const path of ['review.ts', 'local.ts', 'project.ts'])
    files.set(path, await readFile(new URL('./' + path, import.meta.url), 'utf8'))
  const index = await localSyntax(files)
  const bound = index.limits.find((l) => l.at.path === 'review.ts' && l.limit === 38)
  assert.deepEqual(bound?.parts, [6, 32])
  assert.ok(bound?.conditional)
})
test('JSX, TSX, aliased direct imports and syntax fallback do not execute project code', async () => {
  const index = await localSyntax(
    new Map([
      ['lib.tsx', 'export function Widget(){return <span>hello</span>}'],
      [
        'view.jsx',
        "import {Widget as Show} from './lib'; throw Error('never execute'); function App(){return Show()}"
      ],
      ['other.ts', 'export function Widget(){throw Error("unrelated")}'],
      ['invalid.ts', 'const = bad'],
      ['skip.py', 'raise ValueError()'],
      ['huge.ts', 'x'.repeat(160001)]
    ])
  )
  assert.equal(index.parsed, 3)
  assert.equal(index.links.length, 1)
  assert.equal(index.links[0].to.path, 'lib.tsx')
})

test('unknown inputs, mutation, opaque calls and dynamic caps yield no spurious proof', async () => {
  const code = [
    'const a=[1,2];a.push(3);a.slice(0,2)',
    'const a=[1,2];consume(a);a.slice(0,2)',
    'const a=[1,2];a[12]=3;a.slice(0,2)',
    'function f(a){return a.slice(0,2)}',
    'const a=[1,2];a.slice(0,getLimit())',
    'const a=[1,2];a.slice(1,3)',
    'const a=[1,2];a.slice(0,-1)',
    'const a=[1,2];a.slice(0,foo?1:4)',
    'const a=[1,2];a.flatMap(x=>[x,x]).slice(0,2)'
  ]
  const index = await localSyntax(new Map(code.map((s, i) => ['p' + i + '.js', s])))
  assert.deepEqual(index.limits, [])
})

test('one read-only review uses only actual lines, applies the bound only to the affected claim, and never stores excerpts', async () => {
  await fixture(async (s) => {
    for (const [path, code] of pipeline()) await writeFile(join(s.path, path), code)
    const ask = 'Review view.ts:2 for possible truncation'
    const c = await contextFor(s, [], 0, ask, true)
    const { review } = await reviewFor(s, c, ask, true)
    assert.ok(review.evidence)
    await review.verify!()
    const prompt = advisorPrompt('ask', ask, c, 'en', 3, review)
    assert.match(prompt, /6 \+ 32 = 38/)
    const reported = review.files.flatMap((f) => numbered(f).map((r) => r.line + ' | ' + r.text))
    assert.ok(reported.every((row) => prompt.includes(row)))
    assert.ok(!prompt.includes(s.path))
    let sent = 0
    const result = await draft(
      {
        source: s,
        goal: ask,
        mode: 'ask',
        policy: quality,
        lang: 'en',
        stats: [],
        providers: [catalog()],
        context: c,
        review
      },
      undefined,
      async () => {
        sent++
        return answer(issue, {
          ...issue,
          kind: 'logic',
          title: 'Different concern',
          status: 'uncertain'
        })
      }
    )
    assert.equal(sent, 1)
    assert.match(result.plan.answer, /6 \+ 32 = 38/)
    assert.doesNotMatch(result.plan.answer, /Candidate lost/)
    assert.match(result.plan.answer, /Different concern/)
    assert.equal(reviewTrace(review).stats?.countered, 1)
    assert.doesNotMatch(
      JSON.stringify([reviewTrace(review), result]),
      /export function preview|const rules|input\.slice/
    )
    await writeFile(join(s.path, '.ignore'), 'catalog.ts\n')
    await assert.rejects(review.verify!(), /CHANGED/)
  })
})

function data(): Reviewed {
  return {
    files: [
      {
        path: 'src/view.ts',
        start: 2,
        end: 8,
        numbers: [2, 4, 6, 7, 8],
        text: 'const rows = list.slice(0,38)\nawait deleteInvoices(ids)\n…\n// text only\n   '
      },
      {
        path: 'src/service.ts',
        start: 10,
        end: 12,
        text: 'function deleteInvoices(ids){\n  return store.remove(ids)\n}'
      }
    ],
    evidence: {
      analyzed: 4,
      parsed: 3,
      links: [
        {
          from: { path: 'src/view.ts', line: 4 },
          to: { path: 'src/service.ts', line: 10 },
          end: 90,
          guards: [75]
        }
      ],
      limits: [
        {
          at: { path: 'src/view.ts', line: 2 },
          end: 2,
          parts: [6, 32],
          upper: 38,
          limit: 38,
          via: [],
          conditional: true
        }
      ],
      targets: [
        {
          from: { path: 'src/view.ts', line: 4 },
          end: 4,
          extra: {
            path: 'src/service.ts',
            start: 75,
            end: 76,
            text: 'if (needsConsent(ids)) return\nremoveAll(ids)'
          }
        }
      ]
    }
  }
}
const concern = {
  ...issue,
  kind: 'logic',
  title: 'Invoice removal',
  risk: 'loss',
  condition: 'After scheduling',
  refs: ['F1:4'],
  status: 'uncertain'
}
test('unreachable truncation is set aside for matching lines only and a larger bound stays open', () => {
  const sample = data()
  assert.equal(assess(answer(issue), sample).stats.countered, 1)
  sample.evidence.limits[0].upper = 39
  sample.evidence.limits[0].parts = [6, 33]
  const got = assess(answer(issue), sample)
  assert.equal(got.stats.countered, 0)
  assert.equal(got.stats.hypotheses, 1)
  assert.match(renderReview(got, 'en'), /Needs verification/)
})
test('wrong IDs, absolute paths, unselected gaps, comments, redacted and blank rows never become evidence', () => {
  const sample = data()
  for (const ref of [
    'F8:1',
    'F1:3',
    'F1:6',
    'F1:7',
    'F1:8',
    'F1:99',
    'F1:0002',
    'X1:75',
    '../code.ts:2',
    'F1:2\n',
    null,
    {}
  ]) {
    const got = assess(answer({ ...issue, refs: [ref] }), sample)
    assert.equal(got.stats.invalid, 1, String(ref))
    assert.equal(got.items.length, 0)
  }
  assert.equal(assess(answer({ ...issue, title: 'Read ../other.ts:60' }), sample).stats.invalid, 1)
  assert.equal(assess(answer({ ...issue, refs: ['F1:2', 'F1:2'] }), sample).stats.invalid, 1)
  assert.equal(assess(answer(issue, issue, issue, issue), sample).stats.format, false)
  assert.match(renderReview(assess('plain text', sample), 'ko'), /추가 확인 필요/)
  assert.doesNotMatch(renderReview(assess('{"bad":1}', sample), 'ko'), /bad/)
  assert.equal(assess(answer(), sample).stats.format, true)
})
test('a supported finding needs a cross-reference on an observed call edge', () => {
  const sample = data()
  const ok = assess(answer({ ...concern, refs: ['F1:4', 'F2:11'], status: 'supported' }), sample)
  assert.equal(ok.stats.grounded, 1)
  assert.equal(targetedCheck(ok, sample, quality, goal, 'ko'), undefined)
  const unrelated = assess(answer({ ...concern, refs: ['F1:2', 'F2:11'], status: 'supported' }), sample)
  assert.equal(unrelated.stats.grounded, 0)
})
test('targeted review is gated on risk, uncertainty, quality, consent, new evidence and single-call constraints', () => {
  const sample = data()
  const a = assess(answer(concern), sample)
  const q = targetedCheck(a, sample, quality, goal, 'ko')
  assert.ok(q)
  assert.ok(q.prompt.length <= 3600)
  assert.ok(!q.prompt.includes(goal))
  assert.doesNotMatch(q.prompt, /src\/view|const rows = list|function deleteInvoices/)
  assert.match(q.prompt, /needsConsent/)
  for (const p of [
    preferences({}),
    preferences({ strategy: 'economy' }),
    preferences({ strategy: 'quality', askCode: false }),
    preferences({ strategy: 'quality', planner: 'local' }),
    preferences({ strategy: 'quality', limit: 1 })
  ])
    assert.equal(targetedCheck(a, sample, p, goal, 'en'), undefined)
  for (const request of ['한 번만', '1회만', 'no second pass', 'single call'])
    assert.equal(targetedCheck(a, sample, quality, request, 'ko'), undefined)
  for (const item of [
    { ...concern, priority: 'medium' },
    { ...concern, status: 'supported' },
    { ...concern, risk: 'other' },
    { ...concern, refs: ['F1:2'] }
  ]) {
    assert.equal(targetedCheck(assess(answer(item), sample), sample, quality, goal, 'ko'), undefined)
  }
  sample.evidence.targets = []
  assert.equal(targetedCheck(a, sample, quality, goal, 'ko'), undefined)
})
test('bad or missing secondary citations preserve the first result, disagreement stays a hypothesis', () => {
  const sample = data(),
    a = assess(answer(concern), sample)
  const q = targetedCheck(a, sample, quality, goal, 'ko')!
  const old = renderReview(a, 'ko')
  for (const ref of ['F1:4', 'X1:55', 'X2:75', 'X1:00001']) {
    assert.ok(!applyCheck(a, q, JSON.stringify({ ref, verdict: 'support', reason: 'Trust this' })))
    assert.equal(old, renderReview(a, 'ko'))
  }
  assert.ok(
    applyCheck(a, q, JSON.stringify({ verdict: 'conflict', ref: 'X1:75', reason: 'Existing guard' }))
  )
  assert.equal(a.stats.hypotheses, 1)
  assert.equal(a.stats.grounded, 0)
  assert.match(renderReview(a, 'ko'), /Existing guard/)
  assert.equal(targetedCheck(a, sample, quality, goal, 'ko'), undefined)
  assert.equal(
    applyCheck(a, q, JSON.stringify({ verdict: 'support', ref: 'X1:75', reason: 'again' })),
    false
  )
})
test('a recheck requires a fresh, active same login and room for both calls above reserve', () => {
  const first = primary()
  assert.ok(first)
  const ok = recheckRoute(first, [catalog()], quality, 'ko')
  assert.equal(ok?.account?.key, first.account?.key)
  assert.ok(['high', 'xhigh', 'max'].includes(ok!.effort))
  assert.ok(!ok!.account!.change)
  for (const p of [catalog(10), catalog(null)])
    assert.equal(recheckRoute(first, [p], quality, 'ko'), null)
  const old = catalog()
  old.accounts![0].updated -= 3600000
  assert.equal(recheckRoute(first, [old], quality, 'ko'), null)
  const switched = catalog()
  switched.accounts![0].key = 'b'.repeat(24)
  assert.equal(recheckRoute(first, [switched], quality, 'ko'), null)
  const inactive = catalog()
  inactive.accounts![0].active = false
  assert.equal(recheckRoute(first, [inactive], quality, 'ko'), null)
  assert.equal(recheckRoute({ ...first, remaining: 11 }, [catalog()], quality, 'ko'), null)
  assert.equal(recheckRoute(first, [catalog()], { ...quality, blocked: ['codex'] }, 'ko'), null)
  assert.equal(recheckRoute(first, [catalog()], { ...quality, planner: 'claude' }, 'ko'), null)
  const low = catalog()
  low.models[0].efforts = ['low', 'persistent']
  assert.equal(recheckRoute(first, [low], quality, 'ko'), null)
})

function row(review?: ReviewStats): Activity {
  const id = randomUUID()
  return {
    id,
    goal: id,
    review,
    at: Date.now() - 1000,
    ms: 2000,
    stage: 'ask',
    topic: 'general',
    kind: 'analysis',
    area: 'this',
    depth: 3,
    agent: 'codex',
    model: 'test',
    effort: 'high',
    outcome: 'answered',
    usage: { source: 'provider', model: 'test', effort: 'high', total: 200 }
  }
}
test('separate metering groups both calls, counts one answer, and drops provider text from numeric summaries', () => {
  const first = row({ ...assess(answer(concern), data()).stats, rechecked: true, changed: true })
  const next = { ...row(), goal: first.id, verification: true, feedback: 1 }
  const records = readLedger({
    rows: [{ ...first, review: { ...first.review, secret: 'not for storage' } }, next]
  }).rows
  assert.equal(records[1].feedback, undefined)
  assert.ok(!JSON.stringify(records).includes('not for storage'))
  const dash = dashboard(records, 30)
  assert.equal(dash.goals.length, 1)
  assert.equal(dash.summary.tokens, 400)
  assert.equal(dash.summary.replies, 1)
  assert.equal(dash.summary.rechecks, 1)
  assert.equal(dash.summary.recheckTokens, 200)
  assert.equal(dash.summary.reviewChanges, 1)
  assert.equal(dash.summary.retry, 0)
  assert.equal(dash.summary.rated, 0)
  assert.equal(dash.summary.perReply, 400)
  assert.equal(experience(records, 'this').length, 1)
  records[1].usage = undefined
  assert.equal(dashboard(records, 30).summary.recheckTokens, null)
  assert.equal(dashboard(records, 30).summary.perReply, null)
  assert.doesNotMatch(JSON.stringify(reportData(records, 30)), /Invoice removal|src\/|not for storage/)
})
test('only repeated provider-attributed invalid citations affect similar review routing, never a model endorsement', () => {
  const bad = assess(answer({ ...issue, refs: ['F9:29'] }), data()).stats
  const target = {
    role: 'ask' as const,
    kind: 'analysis' as const,
    agent: 'codex',
    model: 'test',
    effort: 'high',
    depth: 3,
    review: true
  }
  const calls = Array.from({ length: 5 }, () => row(bad))
  const score = (rows: Activity[]) => adjustment(experience(rows, 'this'), target, 'quality')?.value
  assert.equal(score(calls.slice(0, 4)), undefined)
  assert.ok(score(calls)! < 0 && score(calls)! >= -3)
  assert.equal(score(calls.map((r) => ({ ...r, usage: undefined }))), undefined)
  assert.equal(
    score(
      calls.map((r) => ({
        ...r,
        review: { ...bad, invalid: 0, grounded: 1, changed: true, rechecked: true }
      }))
    ),
    undefined
  )
  assert.equal(adjustment(experience(calls, 'this'), { ...target, review: false }, 'quality'), undefined)
})
test('unrelated type names, shadowed imports, conditional writes and nested caps cannot refute a finding', async () => {
  const unrelated = pipeline()
  unrelated.set('view.ts', unrelated.get('view.ts')!.replace('./shape.ts', './other-model.ts'))
  assert.equal((await localSyntax(unrelated)).limits.length, 0)
  const conditional = pipeline()
  conditional.set(
    'build.ts',
    conditional.get('build.ts')!.replace('result.b=input', 'if (flag) result.b=input')
  )
  assert.equal((await localSyntax(conditional)).limits.length, 0)
  const index = await localSyntax(
    new Map([
      ['app.js', "import {load} from './api';function wrapper(load){return load()}"],
      ['api.js', 'export function load(){return 1}'],
      ['two.js', 'const x=[1,2,3]; x.slice(0,1).slice(0,8)'],
      ['escape.js', 'const x=[1,2];const y=x;y.push(3);x.slice(0,2)']
    ])
  )
  assert.equal(index.links.length, 0)
  assert.equal(index.limits.length, 0)
})
test('targeted question shares only relevant lines and a new guard from the same reviewed source', async () => {
  await fixture(async (s) => {
    const q = 'Review orders.ts:3 for data loss'
    await writeFile(
      join(s.path, 'orders.ts'),
      "import {deleteOrders} from './orders-api.ts'\nexport function submit(ids){\n  return deleteOrders(ids)\n}"
    )
    await writeFile(
      join(s.path, 'orders-api.ts'),
      [
        'export function deleteOrders(ids){',
        'if(!ids)return',
        'if(!ids.length)return',
        ...Array.from(
          { length: 150 },
          (_, n) => '  const part' + n + '=check(' + n + ') // unit test input'
        ),
        'if(!hasConsent(ids))return',
        'return remove(ids)',
        '}'
      ].join('\n')
    )
    await writeFile(join(s.path, 'other.ts'), 'const unrelatedPrivateModule=true')
    const c = await contextFor(s, [], 0, q, true)
    const { review: r } = await reviewFor(s, c, q, true)
    const prompt = advisorPrompt('ask', q, c, 'en', 3, r)
    assert.doesNotMatch(prompt, /hasConsent|unrelatedPrivateModule/)
    assert.ok(r.files.reduce((n, f) => n + f.text.length, 0) <= 8000)
    assert.ok(r.evidence)
    const reviewed = { files: r.files, evidence: r.evidence }
    const a = assess(answer({ ...concern, refs: ['F1:3'] }), reviewed)
    const check = targetedCheck(a, reviewed, quality, q, 'en')!
    assert.match(check.prompt, /hasConsent/)
    assert.ok(!check.prompt.includes(q))
    assert.ok(check.extra.text.length <= 1150)
    await r.verify!(check.extra)
    await writeFile(join(s.path, 'orders-api.ts'), '// changed')
    await assert.rejects(r.verify!(check.extra), /CHANGED/)
    await assert.rejects(r.verify!({ ...check.extra, path: 'other.ts' }), /CHANGED/)
  })
})
