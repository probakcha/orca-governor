import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { draft } from '../src/planning.ts'
import { initialBook, preferences } from '../src/types.ts'
import { providersFrom } from '../src/router.ts'
import { fileURLToPath } from 'node:url'
import { normalizeGroups, selection } from '../src/accounts.ts'
const folder = fileURLToPath(new URL('../panel/', import.meta.url))
const html = readFileSync(folder + 'index.html', 'utf8')
const src = readFileSync(folder + 'app.js', 'utf8')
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
  [{ agent: 'codex', models: [{ id: 'gpt-example', efforts: ['low', 'medium', 'high', 'xhigh'] }] }],
  { rateLimits: { codex: { session: { usedPercent: 22 } } } }
)
const source = { id: 'abc', label: 'Sandbox', branch: 'main', path: 'none' }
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
  listener = () => {},
  planning = () => {},
  last = {}
const store = new Map()
const outbound = []
const request = async (name, data, options) => {
  JSON.parse(JSON.stringify(data))
  outbound.push(name)
  switch (name) {
    case 'overview':
      return {
        ok: true,
        data: { book, workspace: source, context, providers, groups }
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
      const { lang, mode, goal } = data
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
      if (['auto', 'plan'].includes(mode)) book.preview = p
      const reply = {
        ok: true,
        data: { preview: p, trace, refreshUsage: mode === 'ask' || mode === 'enhance' }
      }
      if (last.waits) {
        last.reviewSignal = options.signal
        last.finalReply = reply
        return { ok: true, data: { pending: 'one-review' } }
      }
      return reply
    }
    case 'start':
      assert.equal(data.key, book.preview.key)
      assert.equal(book.preview.blocks.length, 0)
      assert.ok(!book.preview.plan.question)
      book.preview = null
      return { ok: true, data: book }
    case 'clear':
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
  on: () => {},
  files: {
    saveAs: async (opts) => {
      assert.ok(opts.data.includes('Governor'))
      last.report = opts.data
    }
  }
}
const dom = new JSDOM(html, { runScripts: 'outside-only' })
dom.window.orca = mock
dom.window.eval(src)
const $ = (s) => dom.window.document.querySelector(s)
const wait = () => new Promise((r) => setTimeout(r, 8))
const click = async (s) => {
  assert.ok($(s), s)
  $(s).click()
  await wait()
  assert.ok($('#error').hidden, $('#error').textContent)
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
last.waits = 7
const requestsBefore = outbound.length
await click('#submit')
assert.deepEqual(outbound.slice(requestsBefore), ['draft', ...Array(7).fill('draftWait'), 'catalog'])
assert.ok($('#transient').textContent.includes('<img') && !$('#transient img'))
assert.match($('#transient').textContent, /참고한 파일 2개 · Codex/)
assert.match($('#transient').textContent, /gpt-example/)
assert.match($('#transient').textContent, /#1234/)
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
last.fail = false
last.cancelWait = true
last.waits = 1
await click('#submit')
assert.equal($('#cancel').hidden, false)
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
type('#goal', 'Add a deterministic sort order.')
await click('[data-mode="plan"]')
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
await click('[data-action="recover"]')
assert.equal(last.recover.run, 'run-123')
await click('[data-action="report"]')
assert.match(last.report, /abc123/)
dom.window.close()
console.log(
  'OK · review scope, excerpts, project choice, privacy, XSS, planning, accounts, handoff, history and locales'
)
