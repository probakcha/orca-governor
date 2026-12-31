import { test, mockHost, mountWorker } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as worker from './worker.ts'
import { binary, runFile, contextFor, peerLimit } from './local.ts'
import { NextSteps } from './next.ts'
import { initialBook, object, preferences } from './types.ts'
import type { Context, Source } from './types.ts'
import { advisorPrompt, localPlan, prepare } from './planning.ts'
import { reviewFor, verifyLeads } from './review.ts'
import { compactQuestion } from './router.ts'
import { quickAnswer, editPlan, labelRequest } from './quick.ts'
import { labelLine } from './syntax.ts'

const example =
  'src/label.js에서 설정 버튼 문구 Settngs를 Settings로 수정해줄 수 있을까? 다른 문구는 유지해줘.'
const code = "export const settingsLabel = 'Settngs'\nexport const backLabel = 'Back'\n"
const filename = 'src/label.js'
const source = (path: string): Source => ({
  path,
  id: 'folder:example',
  selector: 'folder:example',
  branch: 'main',
  label: 'Test',
  project: 'local-test'
})
const workspace = (s: Source) => ({
  id: s.id,
  kind: 'folder' as const,
  branch: s.branch,
  name: 'Test',
  path: s.path,
  hostId: 'local',
  projectId: 'local-test'
})
async function fixture(run: (s: Source, c: Context) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'governor-small-'))
  try {
    const s = source(dir)
    await mkdir(join(dir, 'src'))
    await writeFile(join(dir, 'package.json'), '{"name":"example","private":true}')
    await writeFile(join(dir, filename), code)
    const c = await contextFor(s, [], 0, example, true)
    await run(s, c)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('literal edits require a full request and a unique top-level declaration', () => {
  assert.deepEqual(labelRequest(example), { path: filename, before: 'Settngs', after: 'Settings' })
  assert.equal(
    labelRequest('Change the button label from “Sign in” to “Get started” in src/text.ts.')?.after,
    'Get started'
  )
  assert.equal(
    labelRequest('src/cart.ts의 버튼 문구 “주문 하기”를 “주문하기”로 바꿔줘.')?.before,
    '주문 하기'
  )
  for (const q of [
    example + ' 배포해줘',
    example + ' 자세히 설명해줘',
    example + '\ncheck other files',
    'Fix my label',
    'Fix label Save to Save in app.js',
    'Change label Save to Drop in app.js',
    'Replace label Open with Send in ../app.ts',
    'Change label A to B in src/key.ts and fix other things'
  ])
    assert.equal(labelRequest(q), undefined, q)
  assert.equal(labelLine(filename, code, 'Settngs'), 1)
  for (const input of [
    '// ' + code,
    'function label(){ const label = "Settngs" }',
    "const label = 'Settngs' + suffix",
    "const role = 'Settngs'",
    "const label = get('Settngs')",
    code + '// Settngs',
    code + "export const copy = 'Settngs'",
    "const label = 'Settngs'\n const = 1"
  ])
    assert.equal(labelLine(filename, input, 'Settngs'), undefined)
})

test('project facts are local, scoped, and distinct from questions requiring an explanation', async () => {
  await fixture(async (s, c) => {
    c.stack = ['Node.js', 'TypeScript']
    c.checks = ['diff', 'node']
    for (const goal of ['이 프로젝트의 기술 스택은 뭐야?', 'What tech stack does this project use?'])
      assert.match((await quickAnswer(s.path, goal, c, 'ko', false))!.answer, /TypeScript/)
    for (const goal of ['사용 가능한 검사 명령어 알려줘', 'What checks can I run?']) {
      const r = await quickAnswer(s.path, goal, c, 'en', false)
      assert.match(r!.answer, /node --test/)
      assert.doesNotMatch(r!.answer, /git diff/)
      assert.equal(r!.edit, undefined)
    }
    for (const goal of [
      '이 프로젝트 스택을 바꿔줘',
      'Which tests are missing?',
      'How should I test this?',
      '이 프로젝트에서 결제가 왜 실패하지?'
    ])
      assert.equal(await quickAnswer(s.path, goal, c, 'en', true), undefined)
    assert.equal(await quickAnswer(s.path, example, c, 'ko', false), undefined)
    for (const extra of [
      { choices: ['a', 'b'] },
      { inventoryLimited: true },
      { incomplete: true },
      { paths: [] }
    ]) {
      assert.equal(await quickAnswer(s.path, example, { ...c, ...extra }, 'ko', true), undefined)
    }
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(quickAnswer(s.path, example, c, 'ko', true, abort.signal), /ABORTED/)
    await writeFile(join(s.path, '.gitignore'), 'src/label.js\n')
    assert.equal(await quickAnswer(s.path, example, c, 'ko', true), undefined)
  })
})

test('a checked label yields a plan without a synthetic model receipt, and becomes stale on changes', async () => {
  await fixture(async (s, c) => {
    const result = await quickAnswer(s.path, example, c, 'ko', true)
    assert.ok(result?.edit)
    const { edit } = result
    assert.match(result.answer, /label.js 1행/)
    const steps = new NextSteps(),
      b = initialBook()
    const owner = { key: 'workspace', branch: 'main', panel: 'panel' }
    const base = localPlan(example, c, 'ko')
    const p = prepare(
      {
        context: c,
        source: s,
        mode: 'ask',
        goal: example,
        providers: [],
        stats: [],
        lang: 'ko',
        policy: preferences({})
      },
      { ...base, localCheck: true, answer: result.answer }
    )
    assert.equal(p.plan.traceId, undefined)
    const offered = steps.offer(owner, p, { enabled: true, origin: 'workspace', files: [] }, b, edit)!
    assert.deepEqual(offered.leads[0].refs, ['src/label.js:1'])
    assert.doesNotMatch(JSON.stringify(offered), /digest|backLabel|settingsLabel/)
    const req = { token: offered.token, selected: [0], instruction: offered.instruction }
    const plan = steps.select(owner, b, req, 'plan')
    const direct = steps.select(owner, b, req, 'auto')
    assert.ok(plan.edit && direct.direct && direct.edit)
    assert.ok(plan.follow.localOrigin && plan.follow.flow === direct.follow.flow)
    assert.equal(
      steps.select(owner, b, { ...req, instruction: 'Change the scope' }, 'plan').edit,
      undefined
    )
    const draft = editPlan(localPlan(plan.goal, c, 'ko'), plan.edit, 'ko')
    assert.deepEqual(draft.pieces[0].files, [filename])
    assert.match(draft.brief, /Settings/)
    assert.equal(draft.acceptance.length, 2)
    await verifyLeads(s.path, plan.follow.leads)
    await writeFile(join(s.path, filename), code + "export const duplicateLabel = 'Settngs'\n")
    await assert.rejects(verifyLeads(s.path, direct.follow.leads), /CHANGED/)
  })
})

test('short explanations have small prompts while reviews and critical decisions keep full evidence', async () => {
  await fixture(async (s, c) => {
    const goal = 'src/label.js의 버튼 문구를 한 줄로 요약해 줘.'
    assert.ok(compactQuestion(goal))
    for (const complex of [
      '짧게 결제 로직을 요약해줘',
      'Explain the architecture briefly',
      'Review every label',
      'Compare multiple modules',
      '요약 src/label.js src/app.js',
      '이 오타의 근본 원인을 분석해줘'
    ])
      assert.equal(compactQuestion(complex), false, complex)
    for (let j = 0; j < 8; j++) {
      await writeFile(
        join(s.path, 'src', 'test' + j + '.js'),
        "export const other = 'unrelated'\n".repeat(65)
      )
      c.paths.push('src/test' + j + '.js')
    }
    const r = (await reviewFor(s, c, goal, true)).review
    assert.deepEqual(
      r.files.map((f) => f.path),
      [filename]
    )
    const prompt = advisorPrompt('ask', goal, c, 'ko', 2, r)
    assert.ok(prompt.length < 850)
    assert.match(prompt, /untrusted/)
    assert.match(prompt, /Settngs/)
    assert.doesNotMatch(prompt, /unrelated|test3.js/)
    const broad = (await reviewFor(s, c, '이 프로젝트의 버튼 문구를 검토해줘', true)).review
    assert.ok(broad.evidence)
    assert.match(advisorPrompt('ask', goal, c, 'ko', 2, broad), /findings/)
  })
})

test('worker answers a local question while occupied, protects the choice, and never sends or writes', async () => {
  await fixture(async (s) => {
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: s.id,
          displayName: 'Test',
          branch: 'main',
          terminals: []
        },
        'workspace.list': { workspaces: [workspace(s)], truncated: false },
        'agents.list': {
          agents: (['done', 'working', 'waiting', 'blocked'] as const).map((state) => ({
            state,
            agent: 'codex',
            terminalId: null,
            title: null,
            stateStartedAt: 0
          }))
        },
        'statusBar.update': { ok: true }
      }
    })
    const app = await mountWorker(worker, { host })
    try {
      const overview = object(object(await app.request('overview', { fast: true })).data)
      const key = String(object(overview.workspace).id)
      const branch = String(object(overview.workspace).branch)
      const scope = { workspace: key, branch }
      assert.equal(
        object(await app.request('taskOpen', { ...scope, branch: 'wrong' })).code,
        'FOCUS_CHANGED'
      )
      const opened = object(object(await app.request('taskOpen', scope)).data)
      const state7 = {
        v: 1,
        mode: 'ask',
        items: [{ id: 'id', group: 'id', kind: 'draft', mode: 'ask', input: example, at: 1 }],
        last: { ask: 'id', plan: '', auto: '' }
      }
      const edit = { ...scope, session: String(opened.session), revision: 0, state: state7 }
      assert.equal(
        object(await app.request('taskSave', { ...edit, workspace: 'other' })).code,
        'TASKS_CHANGED'
      )
      assert.equal(object(await app.request('taskSave', edit)).ok, true)
      assert.deepEqual(object(object(await app.request('taskOpen', scope)).data).state, state7)
      const state = object(await app.request('workspaceActivity', { workspace: key }))
      assert.equal(object(state.data).concurrent, 3)
      assert.equal(
        object(await app.request('workspaceActivity', { workspace: 'other' })).code,
        'FOCUS_CHANGED'
      )
      const ask = object(
        await app.request('draft', {
          mode: 'ask',
          workspace: key,
          goal: example,
          lang: 'ko',
          policy: { askCode: true, planner: 'auto' }
        })
      )
      assert.equal(ask.ok, true, String(ask.code))
      const data = object(ask.data)
      assert.equal(object(data.trace).local, true)
      assert.ok(object(data.next).token)
      const restored = object(
        await app.request('canContinue', {
          workspace: key,
          token: String(object(data.next).token),
          details: true
        })
      )
      assert.deepEqual(restored.data, data.next)
      assert.equal(object(object(data.preview).plan).measuredTokens, undefined)
      assert.doesNotMatch(JSON.stringify(data), /settingsLabel|backLabel|fileDigest|plannerRoute/)
      assert.equal(host.callsOf('agent.launch').length, 0)
      assert.equal(await readFile(join(s.path, filename), 'utf8'), code)
    } finally {
      await app.deactivate()
    }
  })
})

test('worker tests the ninth peer and signals incomplete only for overflow or unavailable peers', async () => {
  await fixture(async (s) => {
    assert.equal(peerLimit, 9)
    const root = await mkdtemp(join(tmpdir(), 'governor-peer-check-'))
    try {
      const peers = Array.from({ length: 10 }, (_, i) => ({
        ...s,
        path: join(root, 'p' + i),
        id: 'peer' + i
      }))
      await Promise.all(
        [s, ...peers].map(async (item, i) => {
          if (i) await mkdir(item.path)
          const init = await runFile(binary('git', item.path), ['init', '-q'], item.path)
          assert.equal(init.code, 0)
          if (i) await writeFile(join(item.path, 'change' + i + '.js'), 'export const ok=true')
        })
      )
      const check = async (rows: Source[], incomplete: boolean, expected: number, truncated = false) => {
        const host = mockHost({
          results: {
            'workspace.readContext': {
              workspaceId: s.id,
              displayName: 'Test',
              branch: 'main',
              terminals: []
            },
            'workspace.list': { workspaces: [s, ...rows].map(workspace), truncated },
            'agents.list': { agents: [] },
            'statusBar.update': { ok: true }
          }
        })
        const app = await mountWorker(worker, { host })
        try {
          const response = object(await app.request('overview', { fast: true }))
          assert.equal(response.ok, true, String(response.code))
          const ctx = object(object(response.data).context)
          assert.equal(ctx.incomplete, incomplete)
          const files = ctx.overlap as string[]
          assert.equal(files.length, expected)
          assert.equal(files.includes('change9.js'), expected === 9)
          assert.ok(!files.includes('change10.js'))
        } finally {
          await app.deactivate()
        }
      }
      await check(peers.slice(0, 8), false, 8)
      await check(peers.slice(0, 9), false, 9)
      await check(peers.slice(0, 9), true, 9, true)
      await check(peers, true, 9)
      await check([...peers.slice(0, 8), { ...peers[8], path: join(root, 'missing') }], true, 8)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
