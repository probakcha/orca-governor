import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { dashboard } from '../src/insights.ts'
import { draft } from '../src/planning.ts'
import { initialBook, preferences } from '../src/types.ts'
import { providersFrom } from '../src/router.ts'
import { fileURLToPath } from 'node:url'
import { normalizeGroups, selection } from '../src/accounts.ts'
import { TaskShelves } from '../src/tasks.ts'
const folder = fileURLToPath(new URL('../panel/', import.meta.url))
const html = readFileSync(folder + 'index.html', 'utf8')
const src =
  readFileSync(folder + 'insights.js', 'utf8') +
  '\n;\n' +
  readFileSync(folder + 'next.js', 'utf8') +
  '\n;\n' +
  readFileSync(folder + 'tasks.js', 'utf8') +
  '\n;\n' +
  readFileSync(folder + 'app.js', 'utf8')
const context = {
  stack: ['Node.js'],
  git: true,
  revision: '123',
  dirty: [],
  overlap: [],
  concurrent: 0,
  incomplete: false,
  checks: ['diff', 'node'],
  paths: ['src/Orders.ts'],
  hints: ['AGENTS.md']
}
const providers = providersFrom(
  { agents: [{ id: 'codex', name: 'Codex' }] },
  [
    {
      agent: 'codex',
      models: [{ id: 'gpt-example', efforts: ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent'] }]
    }
  ],
  { rateLimits: { codex: { session: { usedPercent: 22 } } } }
)
const source = { id: 'abc', label: 'Sandbox', branch: 'main', path: 'none' }
const other = { ...source, id: 'other', label: 'Elsewhere' }
let focus = source,
  workspaceEvent
const book = initialBook()
const active = 'a'.repeat(24),
  second = 'b'.repeat(24)
providers[0].accounts = [active, second].map((key, i) => ({
  key,
  label: i ? 'sa•• #5678' : 'ex•• #1234',
  active: i === 0,
  canSwitch: true,
  remaining: i ? 92 : 78,
  windows: [{ name: 'session', left: i ? 92 : 78, reset: Date.now() + 100000 }]
}))
let groups = normalizeGroups(null),
  activity = () => {},
  listener = () => {},
  planning = () => {},
  last = {}
const store = new Map()
const disk = {
  get: async (key) => structuredClone(store.get(key) ?? null),
  set: async (key, value) => store.set(key, structuredClone(value)),
  delete: async (key) => store.delete(key),
  keys: async () => [...store.keys()]
}
let shelves = new TaskShelves(disk)
const traceId = 'eae50adc-7754-47d9-8182-a24f4ba94a17'
const sample = {
  id: traceId,
  goal: traceId,
  at: Date.now() - 200,
  area: 'scope',
  topic: 'review',
  agent: 'codex',
  model: 'gpt-example',
  effort: 'medium',
  stage: 'ask',
  kind: 'analysis',
  depth: 2,
  ms: 3500,
  outcome: 'answered',
  rerouted: 'health',
  prior: 'agent · <img src=x>',
  usage: {
    source: 'provider',
    effort: 'medium',
    model: 'gpt-example',
    total: 3320,
    input: 3200,
    output: 120,
    read: 2200,
    usd: 0.012
  }
}
const records = [
  sample,
  {
    ...sample,
    id: '89458fcc-313d-42d9-8365-97026591a96a',
    goal: '89458fcc-313d-42d9-8365-97026591a96a',
    agent: 'claude',
    model: 'sample',
    usage: undefined,
    at: Date.now() - 300
  }
]
const outbound = []
const request = async (name, data, options) => {
  JSON.parse(JSON.stringify(data))
  if (name === 'taskOpen' || name === 'taskSave') {
    try {
      if (name === 'taskOpen') {
        assert.equal(data.workspace, focus.id)
        assert.equal(data.branch, focus.branch)
      }
      return {
        ok: true,
        data: structuredClone(
          await (name === 'taskOpen'
            ? shelves.open(data.workspace, data.branch)
            : shelves.save(data.workspace, data.branch, data))
        )
      }
    } catch (e) {
      return { ok: false, code: e.message }
    }
  }
  outbound.push(name)
  switch (name) {
    case 'canContinue':
      if (last.holdContinuation) await last.holdContinuation
      return {
        ok: true,
        data:
          focus === source &&
          data.workspace === focus.id &&
          data.token === last.offer?.token &&
          !last.expired &&
          (data.details ? last.offer : true)
      }
    case 'workspaceActivity':
      assert.equal(data.workspace, focus.id)
      return { ok: true, data: { concurrent: context.concurrent } }
    case 'sessionDetails':
      assert.equal(data.workspace, 'abc')
      assert.equal(data.enabled, data.consent)
      last.sessionDetails = data.enabled
      return { ok: true, data: { enabled: data.enabled } }
    case 'insights': {
      last.insights = data
      if (data.scope === 'workspace') {
        if (last.holdSessions) await last.holdSessions
        if (last.simulateHistoryFailure)
          return {
            ok: true,
            data: { scope: 'workspace', enabled: true, historyError: true, offset: 0 }
          }
        const parts = last.sessionDetails
          ? [
              { model: 'example-3', effort: 'low', tokens: 5124 },
              { model: 'example-3', effort: 'high', tokens: 15000 }
            ]
          : []
        return {
          ok: true,
          data: {
            scope: 'workspace',
            enabled: !!last.sessionDetails,
            identified: last.sessionDetails ? 1 : 0,
            models: parts,
            sessions: [
              {
                agent: 'codex',
                at: Date.now(),
                tokens: 20124,
                messages: 2,
                running: false,
                parts,
                ...(last.sessionDetails
                  ? {
                      governor: true,
                      source: 'provider',
                      model: 'example-3',
                      effort: 'high',
                      changes: 1,
                      assigned: { model: '<img src=x onerror=oops()>', effort: 'medium' }
                    }
                  : { governor: false, source: 'unknown' })
              }
            ],
            providers: [{ agent: 'codex', sessions: 1, known: 1, tokens: 20124 }],
            total: 1,
            known: 1,
            tokens: 20124,
            offset: 0,
            truncated: true
          }
        }
      }
      const d = dashboard(records, data.days, data.kind, data.role)
      return { ok: true, data: { ...d, offset: 0, totalGoals: d.goals.length, scope: 'governor' } }
    }
    case 'annotate': {
      const r = records.find((r) => r.id === data.id)
      if (typeof data.alias === 'string') r.alias = data.alias
      else r.feedback = data.vote || undefined
      return { ok: true, data: true }
    }
    case 'overview':
      return {
        ok: true,
        data: {
          book: focus === source ? book : initialBook(),
          workspace: { ...focus, contextId: 'identity:' + focus.id },
          context,
          providers,
          groups
        }
      }
    case 'setGroups': {
      const g = normalizeGroups(data.groups)
      if (selection(g)?.switching) assert.equal(data.consent, true)
      groups = { ...g, revision: 'new' }
      return { ok: true, data: groups }
    }
    case 'recover':
      last.recover = data
      return { ok: true, data: book }
    case 'usage':
    case 'catalog':
      if (data.fresh && last.delayUsage) await last.delayUsage
      return { ok: true, data: providers }
    case 'book':
      return { ok: true, data: book }
    case 'draftWait': {
      assert.deepEqual(Object.keys(data).sort(), ['ticket', 'workspace'])
      assert.equal(data.ticket, 'one-review')
      assert.equal(data.workspace, 'abc')
      assert.equal(options.signal, last.reviewSignal)
      assert.match($('#busy').textContent, /Codex .* · \d+초/)
      if (last.waits > 1) {
        last.waits--
        return { ok: true, data: { pending: 'one-review' } }
      }
      if (last.cancelWait) {
        return new Promise((resolve) => {
          options.signal.addEventListener('abort', () => resolve({ ok: false, code: 'ABORTED' }), {
            once: true
          })
        })
      }
      last.waits = 0
      return last.finalReply
    }
    case 'draft': {
      if (data.analysis) {
        last.reportRequest = data
        if (last.analysisFail) return { ok: false, code: 'NO_ANALYST' }
        return {
          ok: true,
          data: { answer: '<img src=x onerror=oops()>', route: 'example', id: 'example' }
        }
      }
      const { lang, mode } = data
      const goal = data.next ? data.next.instruction + '\n' + data.goal : data.goal
      last.draft = data
      planning({ workspace: 'abc', name: 'Codex', model: 'gpt-example', effort: 'medium' })
      assert.match($('#busy').textContent, /Codex · gpt-example · medium/)
      const clarify = mode === 'ask' && goal === '이 프로젝트의 코드를 확인해줘'
      const trace =
        mode === 'ask'
          ? {
              origin: 'workspace',
              enabled: data.policy.askCode,
              files: data.policy.askCode ? ['src/Orders.ts:12–25', 'docs/guide.md:3–10'] : [],
              health: { version: '2.1.0', status: 'running', restarts: 0, consent: false }
            }
          : undefined
      const p = await draft(
        {
          goal,
          lang,
          mode,
          context: clarify ? { ...context, choices: ['store', 'orders'] } : context,
          review: trace && {
            ...trace,
            files: trace.files.map((file) => ({
              path: file.split(':')[0],
              start: 1,
              end: 1,
              text: 'const example = 1'
            }))
          },
          providers,
          source,
          stats: [],
          policy: {
            ...preferences(data.policy),
            pool: selection(groups),
            groupRevision: groups.revision
          }
        },
        null,
        async () =>
          last.fail
            ? Promise.reject(new Error('TIMEOUT'))
            : mode === 'ask'
              ? 'text <img src=x onerror="window.bug=1">'
              : JSON.stringify({
                  brief: goal + ' (improved)',
                  steps: [{ title: 'Build', kind: 'build', work: 'Implement' }],
                  acceptance: ['Check']
                })
      )
      if (data.next) {
        p.plan.followUp = {
          flow: traceId,
          readOnly: last.offer.readOnly,
          leads: data.next.selected.map((i) => ({
            ...last.offer.leads[i],
            refs: [{ path: 'src/file.ts', line: 42 }]
          }))
        }
        if (last.offer.readOnly) p.reviews.push('Read-only approval')
      }
      if (mode === 'ask') p.plan.traceId = traceId
      if (['auto', 'plan'].includes(mode)) book.preview = p
      const reply = {
        ok: true,
        data: {
          preview: p,
          next: mode === 'ask' && !last.fail ? last.offer : undefined,
          trace,
          refreshUsage: mode === 'ask' || mode === 'enhance',
          recovery: last.fail
            ? { token: 'once', name: 'Claude Code', model: 'fallback-1<img src=x>', effort: 'high' }
            : undefined
        }
      }
      if (last.waits) {
        last.reviewSignal = options.signal
        last.finalReply = reply
        return { ok: true, data: { pending: 'one-review' } }
      }
      return reply
    }
    case 'repairBook':
      assert.ok(book.damage.saved && data.confirmed && data.id === book.damage.id)
      delete book.damage
      return { ok: true, data: true }
    case 'start':
      last.started = data
      assert.equal(data.key, book.preview.key)
      assert.equal(book.preview.blocks.length, 0)
      assert.ok(!book.preview.plan.question)
      if (last.simulateRun) {
        const route = book.preview.tasks[0].route
        book.run = {
          id: 'run-demo',
          index: 0,
          phase: 'running',
          preview: book.preview,
          route,
          launches: 1,
          changed: 10,
          status: 'Checking export',
          events: [],
          results: [],
          session: 'orca_session_id:private'
        }
      }
      book.preview = null
      return { ok: true, data: book }
    case 'clear':
      if (data.history) {
        await shelves.erase(data.workspace)
        book.run = null
      }
      book.preview = null
      return { ok: true, data: book }
    default:
      throw Error(name)
  }
}
const mock = {
  locale: 'ko',
  storage: { get: async (n) => store.get(n) || null, set: async (k, v) => store.set(k, v) },
  plugin: {
    request,
    on: (name, cb) => {
      if (name === 'governor.planner') planning = cb
      else listener = cb
    }
  },
  on: (name, callback) => {
    if (name === 'agent.status.changed') activity = callback
    if (name === 'workspace.changed') workspaceEvent = callback
  },
  files: {
    saveAs: async (opts) => {
      assert.ok(opts.data.includes('Governor'))
      last.report = opts.data
    }
  }
}
let dom = new JSDOM(html, { runScripts: 'outside-only' })
dom.window.orca = mock
dom.window.eval(src)
const $ = (s) => dom.window.document.querySelector(s)
const wait = () => new Promise((r) => setTimeout(r, 8))
const switchTo = async (target) => {
  focus = target
  workspaceEvent({ context: { workspaceId: 'identity:' + target.id } })
  await wait()
  assert.ok($('#error').hidden, $('#error').textContent)
}
const click = async (s) => {
  assert.ok($(s), s)
  $(s).click()
  await wait()
  assert.ok($('#error').hidden, $('#error').textContent)
  assert.ok($('#taskWarning').hidden, $('#taskWarning').textContent)
}
const type = (s, v) => {
  $(s).value = v
  $(s).dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}
await wait()
assert.equal($('#heading').textContent, '무엇을 만들고 싶으세요?')
assert.ok($('#inventory').textContent.includes('78%'))
assert.match($('#privacy').textContent, /새 Orca 채팅 없이.*실제 구현/)
assert.match($('#cancel').title, /백그라운드 요청을 중지/)
type('#goal', '메모 추가')
let finishUsage
last.delayUsage = new Promise((done) => {
  finishUsage = done
})
await click('#enhance')
assert.equal(outbound.at(-1), 'catalog')
assert.ok($('#busy').hidden)
assert.ok($('#goal').value.includes('improved'))
finishUsage()
await wait()
delete last.delayUsage
assert.match($('#transient').textContent, /계획 도우미 · Codex · gpt-example · medium/)
assert.match($('#transient').textContent, /백그라운드/)
await click('#undo')
assert.equal($('#goal').value, '메모 추가')
await click('[data-mode="ask"]')
assert.match($('#hint').textContent, /Orca 자동 선택.*백그라운드.*읽기 전용/)
assert.equal($('#goal').value, '')
assert.ok($('[data-mode="auto"].has-draft'))
type('#goal', '프로젝트 검토 요청')
last.waits = 7
const requestsBefore = outbound.length
await click('#submit')
assert.deepEqual(outbound.slice(requestsBefore), ['draft', ...Array(7).fill('draftWait'), 'catalog'])
assert.ok($('#transient').textContent.includes('<img') && !$('#transient img'))
assert.match($('#transient').textContent, /참고한 파일 2개 · Codex/)
assert.match($('#transient').textContent, /gpt-example/)
assert.match($('#transient').textContent, /#1234/)

assert.ok(!outbound.includes('insights'), 'collapsed insights must not read history')
assert.equal($('#insights').open, false)
const field = async (name, value) => {
  const el = $('[data-ig-field="' + name + '"]')
  assert.ok(el)
  el.value = value
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  await wait()
}
const answerBefore = $('#transient').textContent
const goalBefore = $('#goal').value
await click('[data-usage]')
assert.ok($('#insights').open)
assert.equal(last.insights.scope, 'governor')
assert.equal(last.insights.find, traceId)
assert.ok($('.ig-goal').open)
assert.match($('.ig-goal').textContent, /3,320/)
assert.match($('.ig-goal').textContent, /2,200/)
assert.match($('.ig-goal').textContent, /공급자 확인/)
assert.match($('.ig-goal').textContent, /전송 전 도우미 변경/)
assert.equal($('.ig-goal img'), null)
assert.match($('.ig-goal').textContent, /0.0120/)
await click('[data-ig="vote"][data-value="1"]')
assert.equal(sample.feedback, 1)
await click('[data-ig="vote"][data-value="1"]')
assert.equal(sample.feedback, undefined)
type('.ig-alias input', '<img src=x onerror=oops()>')
await click('[data-ig="alias"]')
assert.match($('.ig-goal').textContent, /<img/)
assert.ok(!$('#insightBody img'))
await click('[data-ig="tab"][data-value="models"]')
assert.match($('.ig-metrics').textContent, /확인 1 \/ 2/)
assert.match($('.ig-metrics').textContent, /3,320/)
await click('[data-ig="scope"][data-value="workspace"]')
assert.match($('#insightBody').textContent, /20,124/)
assert.match($('.ig-session').textContent, /모델 미확인/)
assert.equal($('.ig-permission').open, false)
const beforeDetails = outbound.length
await click('.ig-permission > summary')
assert.match($('.ig-permission').textContent, /본문은 저장하거나 전송하지 않습니다/)
assert.equal(outbound.length, beforeDetails)
await click('[data-ig="session-details"][data-value="on"]')
assert.equal(last.sessionDetails, true)
assert.match($('.ig-permission > summary').textContent, /로컬 모델 정보 사용 중/)
assert.match($('.ig-session > summary').textContent, /example-3.*high.*변경 1회.*기록 확인/)
await click('.ig-session > summary')
assert.match($('.ig-session').textContent, /Governor 배정.*<img.*medium/)
assert.match($('.ig-session').textContent, /설정별 사용량.*low.*5,124.*high.*15,000/)
assert.ok(!$('#insightBody img'))
assert.match($('#insightBody').textContent, /모델별 토큰/)
last.simulateHistoryFailure = true
await click('[data-ig="refresh"]')
assert.match($('#insightBody').textContent, /세션 기록을 제공하지/)
assert.doesNotMatch($('#insightBody').textContent, /example-3/)
delete last.simulateHistoryFailure
await click('.ig-permission > summary')
await click('[data-ig="session-details"][data-value="off"]')
assert.equal(last.sessionDetails, false)
assert.doesNotMatch($('#insightBody').textContent, /example-3|모델별 토큰|15,000|<img/)
assert.deepEqual(outbound.slice(beforeDetails), [
  'sessionDetails',
  'insights',
  'insights',
  'sessionDetails',
  'insights'
])
assert.doesNotMatch($('#insightBody').textContent, /3,320/)
assert.ok(!$('.ig-tabs') && !$('.ig-vote') && !$('[data-ig="analyze"]'))
await field('days', '7')
assert.equal(last.insights.days, 7)
await click('#insights > summary')
await click('#insights > summary')
assert.equal(last.insights.scope, 'governor')
assert.doesNotMatch($('#insightBody').textContent, /20,124/)
await field('role', 'execute')
assert.match($('#insightBody').textContent, /필터에 맞는 기록이 없습니다/)
await field('role', 'ask')
await field('kind', 'analysis')
const drafts = outbound.filter((n) => n === 'draft').length
await click('[data-ig="tab"][data-value="analysis"]')
assert.equal(outbound.filter((n) => n === 'draft').length, drafts)
await click('[data-ig="analyze"]')
assert.equal(outbound.filter((n) => n === 'draft').length, drafts + 1)
assert.equal(last.reportRequest.goal, undefined)
assert.equal(last.reportRequest.kind, 'analysis')
assert.equal(last.reportRequest.role, 'ask')
assert.equal(last.reportRequest.days, 7)
assert.equal($('#transient').textContent, answerBefore)
assert.equal($('#goal').value, goalBefore)
assert.match($('.ig-report').textContent, /<img/)
assert.ok(!$('.ig-report img'))
assert.ok($('#busy').hidden)
last.analysisFail = true
await click('[data-ig="analyze"]')
assert.match($('.ig-error').textContent, /계획 도우미/)
assert.equal($('[data-ig="analyze"]').disabled, false)
assert.doesNotMatch($('[data-ig="analyze"]').textContent, /분석 중/)
delete last.analysisFail
let resolveSessions
last.holdSessions = new Promise((done) => {
  resolveSessions = done
})
await click('[data-ig="scope"][data-value="workspace"]')
await click('[data-ig="scope"][data-value="governor"]')
resolveSessions()
await wait()
assert.doesNotMatch($('#insightBody').textContent, /20,124/)
delete last.holdSessions
await click('#insights > summary')

assert.match($('#transient details').textContent, /백그라운드/)
assert.match($('#transient').textContent, /src\/Orders.ts:12–25/)
assert.match($('#transient').textContent, /실행하지 않음/)
assert.equal($('#transient details').open, false)
assert.equal(last.draft.policy.askCode, true)
last.fail = true
await click('#submit')
assert.match($('#transient').textContent, /답변 미완료.*Codex.*gpt-example.*시간이 초과/)
assert.match($('#transient details').textContent, /검토용으로 준비한 파일 2개/)
assert.doesNotMatch($('#transient').textContent, /참고한 파일/)
assert.doesNotMatch($('#transient p').textContent, /발견한 검사|2\.1\.0/)
assert.match($('.retry-offer').textContent, /Claude Code.*fallback-1.*토큰/)
assert.ok(!$('.retry-offer img'))
assert.equal(last.draft.retry, undefined)
const submitted = outbound.filter((n) => n === 'draft').length
last.fail = false
await click('[data-action="retry"]')
assert.equal(last.draft.retry, 'once')
assert.equal(outbound.filter((n) => n === 'draft').length, submitted + 1)
assert.ok(!$('.retry-offer'))
last.fail = true
await click('#submit')
assert.ok($('.retry-offer'))
type('#goal', last.draft.goal + '?')
assert.ok(!$('.retry-offer'))
last.fail = false
last.cancelWait = true
last.waits = 1
await click('#submit')
assert.equal($('#cancel').hidden, false)
for (const [phase, expected] of [
  ['preflight', /계정/],
  ['waiting', /첫 응답/],
  ['receiving', /수신 중/],
  ['extended', /대기 연장/],
  ['validating', /검증 중/]
]) {
  planning({
    workspace: 'abc',
    phase,
    name: 'Codex',
    model: 'gpt-example',
    effort: 'high',
    text: 'private'
  })
  assert.match($('#busy').textContent, expected)
  assert.doesNotMatch($('#busy').textContent, /private/)
}
$('#cancel').click()
await wait()
assert.ok(last.reviewSignal.aborted)
assert.match($('#error').textContent, /요청을 취소/)
assert.equal($('#transient').hidden, true)
assert.ok($('#busy').hidden)
last.waits = 0
last.cancelWait = false
await click('#submit')
assert.match($('#transient').textContent, /참고한 파일 2개 · Codex/)
await click('#options')
await click('[data-setting="askCode"]')
await click('[data-action="close"]')
await click('#submit')
assert.equal(store.get('prefs.abc').askCode, false)
assert.equal(last.draft.policy.askCode, false)
assert.doesNotMatch($('#transient').textContent, /src\/Orders.ts/)
assert.match($('#hint').textContent, /파일 내용은 제외/)
type('#goal', '이 프로젝트의 코드를 확인해줘')
await click('#submit')
assert.equal($('#transient').querySelectorAll('[data-project]').length, 2)
await click('[data-project="orders"]')
assert.match(last.draft.goal, /대상 폴더 · orders$/)
assert.equal(outbound.filter((n) => n === 'start').length, 0)
await click('[data-mode="plan"]')
type('#goal', '주문 목록 엑셀 다운로드')
await click('#submit')
assert.ok($('#answer'))
type('#answer', '검색 결과 전체')
await click('[data-action="revise"]')
assert.ok($('#work').textContent.includes('검색 결과 전체'))
await click('[data-action="export"]')
await click('[data-action="execute"]')
assert.equal(outbound.filter((n) => n === 'start').length, 1)
await click('[data-mode="auto"]')
type('#goal', 'Fix typo in logo')
await click('#submit')
assert.equal(outbound.filter((n) => n === 'start').length, 2)
type('#goal', '결제 인증 및 환불')
await click('#submit')
assert.equal(outbound.filter((n) => n === 'start').length, 2)
assert.ok($('#work').textContent.includes('검토'))
await click('#options')
assert.ok(!$('#settings').hidden)
const select = $('[data-setting="agent"]')
select.value = 'codex'
select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
await wait()
assert.equal(store.get('prefs.abc').agent, 'codex')
await click('#locale')
assert.equal($('#heading').textContent, 'What would you like to build?')
await click('[data-action="clear"]')
await click('[data-action="clear"]')
assert.equal($('#goal').value, '')
assert.equal($('#inventory details').open, false)
assert.equal($('#submit').disabled, true)
const update = async (s, val) => {
  const el = $(s)
  assert.ok(el, s)
  if (typeof val === 'boolean') el.checked = val
  else el.value = val
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  await wait()
}
const control = (k) => '[data-setting="' + k + '"]'
const setting = (k) => $(control(k))
const level = (k) => $('[data-setting="effort"] option[value="' + k + '"]')
for (const key of ['askCode', 'planCode', 'allowUltra', 'allowPersistent']) {
  const label = setting(key).closest('label')
  assert.match(label.querySelector('.token-badge').textContent, /Tokens ↑/)
}
assert.equal(setting('knownOnly').closest('label').querySelector('.token-badge'), null)
assert.equal(setting('allowUltra').checked, false)
assert.equal(setting('allowPersistent').checked, false)
assert.equal(setting('planCode').checked, false)
assert.ok(!level('ultra') && !level('persistent'))
await update(control('strategy'), 'economy')
await update(control('allowUltra'), true)
assert.equal(setting('strategy').value, 'quality')
assert.equal(setting('strategy').disabled, true)
assert.equal(store.get('prefs.abc').priorStrategy, 'economy')
assert.ok(level('ultra') && !level('persistent'))
await update(control('allowPersistent'), true)
assert.ok(level('ultra') && level('persistent'))
await update(control('effort'), 'persistent')
await update(control('allowUltra'), false)
assert.equal(setting('strategy').value, 'quality')
assert.equal(setting('strategy').disabled, true)
assert.ok(!level('ultra') && level('persistent'))
assert.equal(store.get('prefs.abc').effort, 'persistent')
const supported = providers[0].models[0].efforts
providers[0].models[0].efforts = ['medium']
await update(control('planCode'), true)
assert.equal(setting('effort').value, 'persistent')
assert.equal(store.get('prefs.abc').planCode, true)
assert.match($('#settings').textContent, /Pinned effort unavailable/)
assert.equal(setting('allowUltra').disabled, true)
assert.equal(setting('allowPersistent').disabled, false)
await update(control('allowPersistent'), false)
assert.equal(setting('strategy').value, 'economy')
assert.equal(setting('strategy').disabled, false)
assert.equal(store.get('prefs.abc').priorStrategy, undefined)
await update(control('strategy'), 'balanced')
assert.equal(store.get('prefs.abc').effort, '')
providers[0].models[0].efforts = supported
await update(control('planCode'), false)
assert.equal(setting('askCode').checked, false)
await update(control('model'), 'gpt-example')
assert.ok(level('medium') && !level('persistent') && !level('ultra'))
await update(control('model'), '')
await click('[data-action="groups"]')
assert.equal($('#composer').hidden, true)
await click('[data-action="group-add"]')
await update('[data-group="name"]', 'Work <input>')
await update('[data-member="' + active + '"]', true)
await update('[data-member="' + second + '"]', true)
await update('[data-group="switching"]', true)
assert.match($('#groups').textContent, /Other chats/)
assert.match($('#groups').textContent, /Ask, planning and execution use only group members/)
await update('[data-group="strategy"]', 'custom')
await update('[data-rule="0"]', 'active')
await update('[data-floor="' + active + '"]', '80')
await click('[data-action="move-1"]')
await click('[data-action="group-save"]')
assert.equal(selection(groups).members[0], second)
assert.equal(selection(groups).rules[0], 'active')
assert.equal(selection(groups).floors[active], 80)
assert.ok(!$('#settings .clip input'))
assert.equal($('#composer').hidden, false)
assert.ok($('[data-mode="ask"]'))
assert.ok($('[data-setting="planner"] option[value="codex"]'))
assert.ok($('[data-setting="askCode"]'))
await click('[data-mode="ask"]')
type('#goal', 'Review the API')
await click('#submit')
assert.equal(last.draft.groupRevision, 'new')
assert.match($('#transient').textContent, /#5678/)
assert.equal(outbound.filter((n) => n === 'start').length, 2)
await click('[data-mode="plan"]')
type('#goal', 'Add a deterministic sort order.')
await click('#submit')
assert.match($('#work').textContent, /5678/)
assert.ok($('#work').textContent.includes('Complexity estimate'))
await click('[data-action="export"]')
assert.doesNotMatch(last.report, /a{24}|b{24}/)
assert.match(last.report, /Planner · Codex · gpt-example · medium/)
await click('[data-action="execute"]')
await click('#options')
await update('[data-setting="autoCheck"]', true)
assert.equal(store.get('prefs.abc').autoCheck, true)
await click('[data-action="close"]')
await click('[data-mode="auto"]')
type('#goal', 'Add a pagination helper')
await click('#submit')
assert.equal(outbound.filter((n) => n === 'start').length, 4)
await click('#options')
await click('[data-action="groups"]')
await click('[data-action="group-remove"]')
await click('[data-action="group-cancel"]')
assert.equal(groups.pools.length, 1)
// A visible choice is never consent. Opening, narrowing or revisiting an
// answer is free and cannot dispatch work, including after a re-render.
const countRequests = (name) => outbound.filter((n) => n === name).length
const suggestion = {
  token: 'panel-test',
  instruction: 'Reproduce and fix only verified findings.',
  readOnly: false,
  cautious: false,
  leads: [
    { title: 'A scope <img src=x>', refs: ['src/file.ts:42'], grounded: true },
    { title: 'Needs confirmation', refs: ['src/other.ts:3'], grounded: false }
  ]
}
last.offer = suggestion
await click('[data-mode="ask"]')
type('#goal', 'Review the pagination helper')
await click('#submit')
assert.ok($('.next-step'))
assert.equal($('.next-step details').open, false)
assert.ok(!$('.next-step img'))
assert.match($('.next-step').textContent, /A scope <img/)
const choices = ['[data-action="next-plan"]', '[data-action="next-auto"]']
const agentEvent = async (n) => {
  context.concurrent = n
  activity({ workspaceId: null, state: n ? 'working' : 'done' })
  await wait()
}
assert.ok($(choices[0]).classList.contains('primary'))
assert.ok(!$(choices[1]).classList.contains('primary'))
const prior = countRequests('draft')
const starts = countRequests('start')
await click('.next-step summary')
await click('[data-lead="1"]')
assert.equal($('#nextCount').textContent, '1 selected')
assert.ok($(choices[1]).classList.contains('primary'))
await agentEvent(2)
assert.match($('#nextNote').textContent, /still create a plan/)
assert.ok(!$(choices[0]).disabled && !$(choices[1]).disabled)
assert.ok($(choices[0]).classList.contains('primary'))
await click(choices[1])
assert.equal($('#goal').value, suggestion.instruction)
assert.ok($('#submit').disabled)
assert.ok(!$('#autoHold').hidden)
await click('[data-mode="ask"]')
assert.equal(countRequests('draft'), prior)
assert.equal(countRequests('start'), starts)
await agentEvent(1)
assert.ok(!$(choices[1]).disabled)
await click('[data-lead="0"]')
assert.ok(choices.every((s) => $(s).disabled))
await click('[data-lead="0"]')
type('#nextPrompt', '')
assert.ok(choices.every((s) => $(s).disabled))
type('#nextPrompt', 'Keep existing behavior')
await switchTo(other)
assert.equal($('#goal').value, '')
assert.ok(!$('.next-step') && !$('#transient').textContent.includes('Keep existing behavior'))
type('#goal', 'Unsent in another project')
let finishRestore
last.holdContinuation = new Promise((done) => {
  finishRestore = done
})
await switchTo(source)
assert.ok(!$('.next-step'))
await switchTo(other)
finishRestore()
delete last.holdContinuation
await wait()
assert.equal($('#goal').value, 'Unsent in another project')
assert.ok(!$('.next-step'))
await switchTo(source)
assert.equal($('#goal').value, 'Review the pagination helper')
assert.ok($('.next-step details').open)
assert.equal($('#nextPrompt').value, 'Keep existing behavior')
assert.equal($('[data-lead="1"]').checked, false)
assert.ok(!$('.next-step img'))
assert.equal($(choices[1]).disabled, false)
assert.equal(countRequests('start'), starts)
assert.doesNotMatch(
  JSON.stringify([...store]),
  /Keep existing behavior|Unsent in another project|panel-test/
)
assert.ok($(choices[0]).classList.contains('primary'))
assert.equal(countRequests('draft'), prior)
await click(choices[0])
assert.equal(countRequests('draft'), prior)
assert.equal(countRequests('start'), starts)
assert.equal($('#goal').value, 'Keep existing behavior')
assert.match($('#connection').textContent, /From Ask/)
assert.match($('#connection').textContent, /A scope/)
assert.doesNotMatch($('#connection').textContent, /Needs confirmation/)
assert.equal($('#work').textContent, '')
assert.ok(!$('#connection img'))
await click('#submit')
assert.equal(last.draft.next.token, 'panel-test')
assert.equal(last.draft.next.instruction, 'Keep existing behavior')
assert.equal(JSON.stringify(last.draft.next.selected), '[0]')
assert.equal(last.draft.mode, 'plan')
assert.equal(countRequests('start'), starts)
assert.match($('#work').textContent, /Run this plan/)
assert.equal($('[data-action="execute"]').disabled, true)
assert.equal($('[data-activity-note]').hidden, false)
assert.match($('[data-activity-note]').textContent, /Another agent/)
await click('[data-action="execute"]')
assert.equal(countRequests('start'), starts)
await agentEvent(0)
assert.equal($('[data-action="execute"]').disabled, false)
assert.equal($('[data-activity-note]').hidden, true)
assert.equal(countRequests('start'), starts)
assert.equal(countRequests('draft'), prior + 1)
assert.equal($('#composer').hidden, false)
await click('[data-action="export"]')
assert.match(last.report, /Selected scope/)
assert.doesNotMatch(last.report, /Needs confirmation/)
assert.ok(!$('#work img'))
assert.ok($('#work [data-usage="' + traceId + '"]'))
await switchTo(other)
assert.equal($('#goal').value, 'Unsent in another project')
assert.ok(!$('[data-action="back-answer"]'))
await switchTo(source)
assert.equal(countRequests('draft'), prior + 1)
assert.equal(countRequests('start'), starts)
assert.ok(!$('[data-action="back-answer"]'))
await click('[data-mode="ask"]')
assert.equal($('#work').textContent, '')
assert.equal($('#goal').value, 'Review the pagination helper')
assert.equal($('#composer').hidden, false)
assert.equal($('#nextPrompt').value, 'Keep existing behavior')
assert.equal($('[data-lead="1"]').checked, false)
assert.equal(countRequests('draft'), prior + 1)
await click(choices[0])
assert.equal(countRequests('draft'), prior + 1)
await click('[data-action="execute"]')
assert.equal(countRequests('draft'), prior + 1)
assert.equal(countRequests('start'), starts + 1)
await click('[data-mode="ask"]')
assert.equal($('#goal').value, 'Review the pagination helper')
last.offer = { ...suggestion, leads: suggestion.leads.slice(0, 1) }
await click('[data-mode="ask"]')
type('#goal', 'Fix just this typo')
await click('#submit')
assert.ok($(choices[1]).classList.contains('primary'))
$(choices[1]).click()
$(choices[1])?.click()
await wait()
assert.equal(countRequests('start'), starts + 1)
assert.equal($('#goal').value, suggestion.instruction)
assert.ok(!$('#submit').disabled)
await click('#submit')
assert.equal(last.draft.mode, 'auto')
assert.equal(countRequests('start'), starts + 2)
assert.equal(last.started.reviewed, false)
assert.equal(last.started.scopeApproved, undefined)
last.offer = { ...last.offer, readOnly: true, cautious: true }
await click('[data-mode="ask"]')
type('#goal', 'Review only')
await click('#submit')
await click(choices[1])
assert.equal(countRequests('start'), starts + 2)
await click('#submit')
assert.match($('#work').textContent, /Allow edits and run/)
assert.equal(countRequests('start'), starts + 2)
await click('[data-action="execute"]')
assert.equal(last.started.scopeApproved, true)
assert.equal(countRequests('start'), starts + 3)
await click('[data-mode="ask"]')
await click('#submit')
type('#goal', 'Different question')
assert.equal($('.next-step'), null)
await click('#submit')
last.expired = true
const afterAsk = countRequests('draft')
await switchTo(other)
await switchTo(source)
assert.match($('#transient').textContent, /Previous answer/)
assert.ok(!$('.next-step'))
assert.equal(countRequests('draft'), afterAsk)
assert.equal(countRequests('start'), starts + 3)
delete last.offer
type('#goal', 'Plain question')
await click('#submit')
await switchTo(other)
await switchTo(source)
assert.equal($('#goal').value, 'Plain question')
assert.match($('#transient').textContent, /text <img/)
assert.ok(!$('#transient img') && !$('.next-step'))
assert.doesNotMatch($('#transient').textContent, /Previous answer/)
assert.equal(countRequests('draft'), afterAsk + 1)
assert.equal(countRequests('start'), starts + 3)
const preview = await draft({
  goal: 'Use this',
  lang: 'en',
  mode: 'plan',
  context,
  providers,
  source,
  stats: [],
  policy: preferences({ planner: 'local' })
})
book.run = {
  id: 'run-123',
  revisions: [
    {
      step: 1,
      after: 1,
      kind: 'repair',
      reason: 'Local check failed',
      focus: ['src/adjust.ts'],
      checks: ['node --test'],
      guidance: 'Verify <img src=x> safely'
    }
  ],
  preview,
  route: preview.tasks[0].route,
  index: 0,
  phase: 'paused',
  launches: 1,
  status: 'Provider busy',
  session: 'orca_session_id:123456',
  results: [],
  events: [],
  recovery: 'checkpoint',
  checkpoint: { next: 0, at: Date.now(), dirty: ['src/a.ts'], branch: 'main', revision: 'abc123' }
}
listener({ workspace: source.id })
await new Promise((r) => setTimeout(r, 240))
assert.ok($('#work').textContent.includes('src/a.ts'))
assert.match($('#work').textContent, /Plan adjustments/)
assert.equal($('#work img'), null)
await click('[data-action="recover"]')
assert.equal(last.recover.run, 'run-123')
await click('[data-action="report"]')
assert.match(last.report, /abc123/)
assert.match(last.report, /Local check failed/)
// A free local plan must not mask a real implementation call.
preview.plan.localCheck = true
preview.plan.followUp = {
  flow: traceId,
  from: 'ask',
  localOrigin: true,
  readOnly: false,
  leads: []
}
await click('#reload')
assert.equal(dom.window.document.querySelectorAll('#work [data-usage="' + traceId + '"]').length, 1)
assert.match($('#work').textContent, /Usage by stage/)
assert.doesNotMatch($('#work').textContent, /0 model calls/)
delete preview.plan.localCheck
delete preview.plan.followUp
book.run.phase = 'failed'
delete book.run.recovery
book.remainingChecks = ['node --test']
await click('#reload')
assert.ok($('[data-action="fix-remaining"]'))
await click('[data-action="fix-remaining"]')
assert.equal(last.draft.repair, 'run-123')
assert.equal(last.draft.mode, 'plan')
assert.equal(countRequests('start'), starts + 3)
book.preview = null
book.run = null
book.damage = { saved: false, id: 'broken' }
await click('#reload')
assert.ok($('#composer').hidden && $('#submit').disabled)
assert.match($('#work').textContent, /Backup failed/)
assert.ok(!$('[data-action="repair-book"]'))
book.damage.saved = true
await click('#reload')
assert.ok($('.damage'))
assert.equal(countRequests('repairBook'), 0)
await click('[data-action="repair-book"]')
assert.equal(countRequests('repairBook'), 1)
assert.ok(!$('#composer').hidden)
assert.ok(!$('.damage'))
// Opening Settings in Orca can destroy the sidebar, including all DOM state.
// Recreate the panel on the same worker and then on a brand new worker.
const remount = async (restart = false) => {
  dom.window.close()
  if (restart) {
    shelves.close()
    shelves = new TaskShelves(disk)
  }
  dom = new JSDOM(html, { runScripts: 'outside-only' })
  dom.window.orca = mock
  dom.window.eval(src)
  await wait()
  assert.ok($('#error').hidden, $('#error').textContent)
  assert.ok($('#taskWarning').hidden, $('#taskWarning').textContent)
}
const noSpend = () => [countRequests('draft'), countRequests('start')]
const localStart = noSpend()
await click('[data-mode="plan"]')
await click('#newTask')
type('#goal', 'Separate plan')
await click('[data-mode="ask"]')
await click('#newTask')
type('#goal', 'Unrelated question')
await click('[data-mode="auto"]')
await click('#newTask')
type('#goal', 'Separate auto')
assert.equal(dom.window.document.querySelectorAll('.has-draft').length, 2)
await remount()
assert.equal($('#goal').value, 'Separate auto')
await click('[data-mode="plan"]')
assert.equal($('#goal').value, 'Separate plan')
await click('[data-mode="ask"]')
assert.equal($('#goal').value, 'Unrelated question')
assert.deepEqual(noSpend(), localStart)
assert.equal([...store.keys()].filter((k) => k.startsWith('tasks.')).length, 0)
delete last.expired
last.offer = { ...suggestion, token: 'secret-receipt' }
await click('#submit')
const answerRequests = noSpend()
await click('[data-action="task-fold"]')
assert.ok($('#transient').hidden && !$('#folded').hidden)
await click('#folded button')
assert.ok(!$('#transient').hidden && $('#folded').hidden)
await click(choices[0])
assert.equal($('#goal').value, suggestion.instruction)
assert.match($('#connection').textContent, /Undo/)
type('#goal', 'Edit the suggested instruction')
await remount()
assert.equal($('#goal').value, 'Edit the suggested instruction')
assert.ok($('#submit').disabled === false)
await click('[data-action="task-undo"]')
assert.equal($('#goal').value, 'Separate plan')
await click('[data-mode="ask"]')
await click(choices[0])
assert.equal($('#goal').value, 'Edit the suggested instruction')
assert.deepEqual(noSpend(), answerRequests)
await click('#submit')
assert.equal(last.draft.next.instruction, 'Edit the suggested instruction')
assert.equal(countRequests('start'), localStart[1])
assert.match($('#work').textContent, /Run this plan/)
type('#revision', 'Keep all buttons')
await click('[data-mode="ask"]')
assert.equal($('#work').textContent, '')
assert.ok(!$('#transient').hidden)
await click('#newTask')
type('#goal', 'What is unrelated?')
delete last.offer
await click('#submit')
assert.equal($('#work').textContent, '')
assert.ok(!$('#transient').hidden)
await click('[data-mode="plan"]')
assert.ok($('#transient').hidden)
assert.equal($('#revision').value, 'Keep all buttons')
assert.match($('#work').textContent, /Run this plan/)
await click('#taskHistory')
assert.ok($('#composer').hidden && !$('#taskList').hidden)
assert.ok(!$('#taskList img'))
const journal = () => [...dom.window.document.querySelectorAll('.journal-group')]
const grouped = (title) => journal().find((el) => el.querySelector('h3').textContent.includes(title))
assert.equal(grouped('Unrelated question').querySelectorAll('[data-entry]').length, 2)
assert.equal(grouped('What is unrelated?').querySelectorAll('[data-entry]').length, 1)
assert.ok(grouped('Separate plan') && grouped('Separate auto'))
const activePlan = grouped('Unrelated question').querySelectorAll('[data-entry]')[1].dataset.entry
const original = grouped('Unrelated question').querySelector('[data-entry]').dataset.entry
const beforeHistory = noSpend()
await click('[data-entry="' + original + '"]')
assert.equal($('#goal').value, 'Unrelated question')
assert.equal($('#work').textContent, '')
assert.ok(!$('#transient img'))
await click('#taskHistory')
await click('#keepTasks')
assert.ok($('#keepTasks').checked)
const storedTasks = () => [...store].filter(([k]) => k.startsWith('tasks.'))
assert.equal(storedTasks().length, 1)
assert.match(JSON.stringify(storedTasks()), /Separate auto/)
assert.doesNotMatch(
  JSON.stringify(storedTasks()),
  /secret-receipt|orca_session_id|panel-test|private-session/
)
await remount(true)
assert.equal($('#goal').value, 'Unrelated question')
assert.match($('#transient').textContent, /Previous answer/)
assert.ok(!$('.next-step'))
assert.ok(!$('#transient img'))
await click('#taskHistory')
await click('[data-entry="' + activePlan + '"]')
assert.equal($('#revision').value, 'Keep all buttons')
assert.ok($('[data-action="execute"]'))
await click('#taskHistory')
await click('#keepTasks')
assert.equal(storedTasks().length, 0)
assert.deepEqual(noSpend(), beforeHistory)
await click('#taskHistory')
await click('[data-mode="auto"]')
assert.equal($('#goal').value, 'Separate auto')
type('#goal', 'Unrelated new plan, review first')
await click('[data-mode="plan"]')
type('#goal', 'Revised independently')
assert.equal($('#work').textContent, '')
assert.ok($('#submit').disabled)
await click('[data-action="task-detach"]')
assert.equal($('#goal').value, 'Revised independently')
assert.ok(!$('#submit').disabled)
await click('#submit')
assert.equal(last.draft.next, undefined)
assert.equal(last.draft.reviseFrom, undefined)
const afterReplan = noSpend()
await click('#taskHistory')
await click('[data-entry="' + activePlan + '"]')
assert.match($('#work').textContent, /Archived plan/)
assert.ok(!$('[data-action="execute"]'))
await click('#taskHistory')
const groupId = grouped('Unrelated question').querySelector('[data-erase]').dataset.erase
await click('[data-erase="' + groupId + '"]')
await click('[data-action="task-keep"]')
assert.ok(grouped('Unrelated question'))
await click('[data-erase="' + groupId + '"]')
await click('[data-action="task-confirm"]')
assert.ok(!grouped('Unrelated question'))
assert.ok(grouped('Separate plan'))
await remount()
await click('#taskHistory')
assert.ok(!grouped('Unrelated question'))
assert.deepEqual(noSpend(), afterReplan)
await remount(true)
assert.ok(!$('#taskList').textContent)
await click('#taskHistory')
assert.ok(!grouped('Separate plan'))
assert.deepEqual(noSpend(), afterReplan)
// A plan approved while Auto has an unrelated draft must produce a
// grouped run and offer the independent draft back without resubmission.
await click('#taskHistory')
await click('[data-mode="auto"]')
type('#goal', 'Unrelated work in Auto')
await click('[data-mode="ask"]')
last.offer = { ...suggestion, token: 'receipt-live' }
type('#goal', 'Export linked example')
await click('#submit')
await click(choices[0])
await click('#submit')
const readyToExecute = noSpend()
await click('#submit')
assert.deepEqual(noSpend(), readyToExecute)
last.simulateRun = true
await click('[data-action="execute"]')
assert.ok($('#composer').hidden)
assert.match($('#work').textContent, /Checking export/)
assert.ok($('#taskHistory').disabled)
assert.deepEqual(noSpend(), [readyToExecute[0], readyToExecute[1] + 1])
book.run.phase = 'passed'
book.run.changed++
book.run.status = 'Export checks passed'
book.run.results = [
  {
    number: 1,
    outcome: 'done',
    route: book.run.route,
    summary: 'Export summary <img>',
    claims: ['ok'],
    evidence: [{ name: 'node --test', ok: true, info: 'ok' }]
  }
]
await click('#reload')
assert.ok(!$('#composer').hidden)
assert.ok($('[data-action="task-undo"]'))
assert.match($('#work').textContent, /Export summary <img>/)
await click('[data-action="task-undo"]')
assert.equal($('#goal').value, 'Unrelated work in Auto')
assert.equal($('#work').textContent, '')
await click('#taskHistory')
assert.equal(grouped('Export linked example').querySelectorAll('[data-entry]').length, 3)
await click('#keepTasks')
assert.match(JSON.stringify(storedTasks()), /Export summary/)
assert.doesNotMatch(JSON.stringify(storedTasks()), /orca_session_id|receipt-live/)
await click('#taskHistory')
await click('[data-mode="plan"]')
assert.match($('#work').textContent, /Archived plan/)
assert.ok(!$('[data-action="execute"]'))
await click('[data-mode="ask"]')
assert.equal($('#goal').value, 'Export linked example')
assert.equal($('#work').textContent, '')
await click('#options')
await click('[data-action="clear"]')
await click('[data-action="clear"]')
assert.equal(storedTasks().length, 0)
assert.equal($('#goal').value, '')
await click('#taskHistory')
assert.equal(journal().length, 0)
await click('#taskHistory')
assert.deepEqual(noSpend(), [readyToExecute[0], readyToExecute[1] + 1])
// Bound history as whole groups even when inputs are multi-byte.
type('#goal', 'Always keep this Auto draft')
await click('[data-mode="plan"]')
for (let i = 0; i < 45; i++) {
  $('#newTask').click()
  type('#goal', '계획 ' + i + ' ' + '가'.repeat(2250))
}
await wait()
await remount()
assert.match($('#goal').value, /^계획 44 /)
await click('[data-mode="auto"]')
assert.equal($('#goal').value, 'Always keep this Auto draft')
await click('#taskHistory')
assert.ok(journal().length <= 36)
assert.ok(!grouped('계획 0 '))
assert.ok(grouped('계획 44 '))
assert.match($('#taskList').textContent, /shortened/)
assert.deepEqual(noSpend(), [readyToExecute[0], readyToExecute[1] + 1])
shelves.close()
dom.window.close()
console.log(
  'OK · Ask to Plan and Auto, scoped prompts, approval, draft transfer/undo, independent mode inputs and outputs, memory remount, opt-in disk restore, expiry, grouping, deletion, workspace switching, stale replies, recovery, independent Ultra and Persistent controls, adjustment history, review scope, excerpts, project choice, privacy, XSS, planning, accounts, handoff, history, model insights, workspace scope, AI analysis and locales'
)
