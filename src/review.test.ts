import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { binary, contextFor, runFile, verify } from './local.ts'
import { advisorPrompt, draft, taskPrompt } from './planning.ts'
import { findProject, projectFile, inventory, trackedSources } from './project.ts'
import { healthFrom, ownPackage, plainAnswer, reviewFor, reviewTrace } from './review.ts'
import { preferences } from './types.ts'
import type { Context, Provider, Run, Source } from './types.ts'

const goal = 'Governor 플러그인을 개선, 보완할만 한 부분이 있는지 확인좀 해줘.'
const plugin = JSON.stringify({
  id: 'governor',
  version: '2.1.0',
  name: 'Governor',
  main: 'src/worker.ts'
})
const state = async () => ({ version: '2.1.0', status: 'running', restarts: 0, consent: false })
const advisor: Provider = {
  id: 'codex',
  name: 'Codex',
  primary: true,
  unavailable: false,
  remaining: 80,
  reset: null,
  models: [{ id: 'test', label: 'Test', primary: true, efforts: ['high'] }],
  accounts: [
    {
      key: 'a'.repeat(24),
      label: '#AAAA',
      active: true,
      system: false,
      canSwitch: false,
      unavailable: false,
      duplicate: false,
      remaining: 80,
      updated: Date.now(),
      reset: null,
      windows: []
    }
  ]
}
async function fixture(
  run: (s: Source, put: (name: string, text: string) => Promise<void>) => Promise<void>
) {
  const path = await mkdtemp(join(tmpdir(), 'governor-review-'))
  const s = {
    path,
    id: 'folder:fixture',
    selector: 'folder:fixture',
    label: 'Test',
    project: null,
    branch: ''
  }
  const put = async (file: string, data: string) => {
    const name = join(path, file)
    await mkdir(dirname(name), { recursive: true })
    await writeFile(name, data)
  }
  try {
    await run(s, put)
  } finally {
    await rm(path, { recursive: true, force: true, maxRetries: 2 })
  }
}
const askInput = (s: Source, context: Context) => ({
  source: s,
  goal,
  context,
  providers: [advisor],
  policy: preferences({}),
  mode: 'ask' as const,
  lang: 'ko' as const,
  stats: []
})

test('the original Ask request finds the nested Governor checkout and uses real, ephemeral evidence', async () => {
  await fixture(async (s, put) => {
    await put('projects/orca-governor/orca-plugin.json', plugin)
    await put('projects/orca-governor/tsconfig.json', '{}')
    await put('projects/orca-governor/src/worker.ts', 'export const fixtureWorker = () => 317')
    await put('projects/orca-governor/README.ko.md', '사내 문서 예시')
    await put('projects/orca-governor/src/worker.test.ts', 'throw new Error("Never run this in Ask")')
    await put('projects/wrong/src/app.ts', 'const avoidSibling = true')
    await put('projects/wrong/package.json', '{}')
    const c = await contextFor(s, [], 0, goal, true)
    assert.equal(c.root, 'projects/orca-governor')
    assert.deepEqual(new Set(c.stack), new Set(['TypeScript', 'Orca']))
    assert.deepEqual(c.hints, ['projects/orca-governor/README.ko.md'])
    assert.equal(c.checks.includes('diff'), false)
    assert.equal(c.checks.includes('node'), false)
    if (binary('orca', s.path)) assert.ok(c.checks.includes('orca'))
    const r = await reviewFor(s, c, goal, true, undefined, async () => '', state)
    let received = ''
    const p = await draft({ ...askInput(s, c), ...r }, undefined, async (_s, _id, question) => {
      received = question
      return '실행 중입니다. \n확인한 파일 (possibleRelatedFiles)'
    })
    assert.match(received, /fixtureWorker = \(\) => 317/)
    assert.match(received, /사내 문서 예시/)
    assert.match(received, /2\.1\.0, running/)
    assert.doesNotMatch(
      received,
      /avoidSibling|git diff|projectGuides|availableChecks|possibleRelatedFiles/
    )
    assert.ok(!received.includes(s.path))
    assert.doesNotMatch(
      JSON.stringify([c, p, reviewTrace(r.review)]),
      /fixtureWorker|사내 문서 예시|possibleRelatedFiles/
    )
    assert.match(p.plan.answer, /^추가 확인 필요.*\n실행 중입니다\. \n확인한 파일$/)
    const normal = advisorPrompt('plan', goal, c, 'ko', 2, r.review)
    assert.doesNotMatch(normal, /fixtureWorker|사내 문서 예시/)
    const prompt = taskPrompt({ preview: p, index: 0, baseline: [], results: [] } as unknown as Run)
    assert.match(prompt, /only inside this workspace-relative folder: "projects\/orca-governor"/)
  })
})

test('ambiguous workspaces clarify locally and never blend unrelated projects', async () => {
  await fixture(async (s, put) => {
    await put('orders/package.json', '{}')
    await put('shop/package.json', '{}')
    await put('shop/src/core.ts', 'const hiddenShop = true')
    await put('orders/src/core.ts', 'const hiddenOrders = true')
    const c = await contextFor(s, [], 0, '문제점 점검해줘', true)
    assert.deepEqual(c.choices, ['orders', 'shop'])
    assert.equal(c.paths.length, 0)
    let sent = 0
    const p = await draft({ ...askInput(s, c), goal: '문제점 점검해줘' }, undefined, async () => {
      sent++
      return 'bad'
    })
    assert.equal(sent, 0)
    assert.match(p.plan.answer, /orders, shop/)
    assert.equal((await findProject(s.path, p.plan.answer + '\n대상 폴더 · shop')).root, 'shop')
    const self = await reviewFor(s, c, goal, true, undefined, async () => '', state)
    assert.equal(self.review.origin, 'unavailable')
    assert.equal(self.review.files.length, 0)
    const picked = await contextFor(s, [], 0, 'shop의 문제점 점검해줘', true)
    assert.equal(picked.root, 'shop')
    assert.deepEqual(picked.paths, ['shop/src/core.ts'])
    const normal = await draft(
      { ...askInput(s, c), mode: 'auto', goal: '문제점 수정해줘' },
      undefined,
      async () => {
        sent++
        return 'bad'
      }
    )
    assert.ok(normal.plan.question)
    assert.equal(sent, 0)
    const local = await draft({
      ...askInput(s, picked),
      mode: 'plan',
      goal: 'shop의 문제점 수정해줘',
      policy: preferences({ planner: 'local' })
    })
    assert.equal(local.blocks.length, 0)
  })
})

test('Ask excludes private paths, inline secrets, ignored data, binaries, oversized files and links', async () => {
  await fixture(async (s, put) => {
    await put(
      'package.json',
      JSON.stringify({
        scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'echo not-shared-value' }
      })
    )
    await put(
      'src/orders.ts',
      'export const getOrders = () => 48\nconst api_key = "do-not-copy-this";\nconst password = "example-private";\n'
    )
    await put(
      'src/review.ts',
      'const code = "before";\n-----BEGIN PRIVATE KEY-----\nprivate-text\n-----END PRIVATE KEY-----'
    )
    await put('src/binary.ts', 'safe\0unreadable')
    await put('src/large.ts', 'H'.repeat(160001))
    await put('node_modules/q/fixture.ts', 'not-shared-value')
    await put('src/credentials.json', 'not-shared-value')
    await put('src/private-key.ts', 'not-shared-value')
    await put('docs/team.md', 'not-shared-value')
    await put('.gitignore', 'docs/\n*.ignore.ts\n')
    await put('src/client.ignore.ts', 'not-shared-value')
    await put('.env', 'not-shared-value')
    await link(join(s.path, '.env'), join(s.path, 'src', 'copy.ts'))
    await symlink(
      join(s.path, 'docs'),
      join(s.path, 'src', 'links'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    assert.equal(await projectFile(s.path, '../aaa.ts'), '')
    assert.equal(await projectFile(s.path, 'src/links/team.md'), '')
    assert.equal(await projectFile(s.path, 'src/copy.ts'), '')
    const q = '주문 기능을 점검해줘'
    const c = await contextFor(s, [], 0, q, true)
    assert.deepEqual(c.checks, [])
    const { review } = await reviewFor(s, c, q, true)
    const prompt = advisorPrompt('ask', q, c, 'ko', 2, review)
    assert.match(prompt, /getOrders/)
    assert.doesNotMatch(
      prompt,
      /not-shared-value|do-not-copy|example-private|private-text|unreadable|HHHHH|copy\.ts|\.ignore\.ts|links\/|team\.md|node_modules/
    )
    const off = await reviewFor(s, c, q, false)
    assert.doesNotMatch(advisorPrompt('ask', q, c, 'ko', 2, off.review), /getOrders/)
    assert.equal((await reviewFor(s, c, '오늘 날씨 알려줘', true)).review.files.length, 0)
    const cancel = new AbortController()
    cancel.abort()
    await assert.rejects(reviewFor(s, c, q, true, cancel.signal), /ABORTED/)
  })
})

test('a question about Governor can use its own package without exposing the active unrelated project', async () => {
  await fixture(async (s, put) => {
    await put('package.json', '{}')
    await put('src/unrelated.ts', 'export const doNotShare = true')
    const c = await contextFor(s, [], 0, goal, true)
    const root = await ownPackage()
    assert.ok(root, 'The worker has a package on disk')
    const r = await reviewFor(s, c, goal, true, undefined, ownPackage, state)
    assert.equal(r.review.origin, 'plugin')
    assert.ok(r.review.files.some((f) => f.path.startsWith('src/')))
    assert.doesNotMatch(
      advisorPrompt('ask', goal, r.context, 'ko', 3, r.review),
      /unrelated\.ts|doNotShare/
    )
    const empty = await reviewFor(s, c, goal, true, undefined, async () => '', state)
    assert.equal(empty.review.origin, 'unavailable')
    assert.equal(empty.context.paths.length, 0)
    assert.ok(empty.review.health?.status === 'running')
    assert.doesNotMatch(
      advisorPrompt('ask', goal, empty.context, 'ko', 3, empty.review),
      /unrelated\.ts|doNotShare/
    )
    const failed = await draft({ ...askInput(s, r.context), ...r }, undefined, async () => {
      throw Error('TIMEOUT')
    })
    assert.equal(failed.plan.source, 'local')
    assert.match(failed.plan.answer, /2\.1\.0/)
    assert.doesNotMatch(failed.plan.answer, /로그인/)
  })
})

test('nested verification executes in the chosen folder and rejects repointed directories', async () => {
  await fixture(async (s, put) => {
    await put(
      'service/package.json',
      JSON.stringify({
        scripts: { test: 'node --test', typecheck: 'not-for-execution', build: 'false' }
      })
    )
    await put('service/flag.txt', 'here')
    await put(
      'service/runner.test.cjs',
      "require('node:assert').equal(require('node:fs').readFileSync('flag.txt','utf8'),'here')"
    )
    const c = await contextFor(s, [], 0, 'service의 테스트 확인')
    assert.equal(c.root, 'service')
    assert.ok(c.checks.includes('node'))
    if (c.checks.includes('npm')) assert.deepEqual(c.tools, ['npm run build', 'npm run typecheck'])
    assert.deepEqual(await verify(s, c, 'diff', 'ko'), [])
    assert.equal((await verify(s, c, 'node', 'ko'))[0]?.ok, true)
    await rename(join(s.path, 'service'), join(s.path, 'elsewhere'))
    await symlink(
      join(s.path, 'elsewhere'),
      join(s.path, 'service'),
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    await assert.rejects(verify(s, c, 'node', 'ko'), /CHANGED/)
    assert.equal((await findProject(s.path, '')).root, 'elsewhere')
    assert.equal(await readFile(join(s.path, 'elsewhere', 'flag.txt'), 'utf8'), 'here')
  })
})

test('Git discovery examines tracked files only, scopes paths to the project and prioritizes the requested function', async () => {
  await fixture(async (s, put) => {
    await put('client/tsconfig.json', '{}')
    await put(
      'client/src/features/order.ts',
      Array.from({ length: 150 }, (_, i) =>
        i === 117 ? 'function fetchOrders() { return 7 }' : '// nothing here'
      ).join('\n')
    )
    await put('client/src/index.ts', 'export const a=0')
    await put('client/.gitignore', 'secret-local.ts')
    for (const args of [
      ['init', '-q'],
      ['add', '.']
    ]) {
      const result = await runFile(binary('git', s.path), args, join(s.path, 'client'))
      assert.equal(result.code, 0)
    }
    await put('client/src/untracked.ts', 'not-shared')
    await put('client/secret-local.ts', 'not-shared')
    const q = 'fetchOrders 함수를 검토해줘'
    const c = await contextFor(s, [], 0, q)
    assert.equal(c.root, 'client')
    assert.ok(c.dirty.includes('client/src/index.ts'))
    assert.deepEqual(c.checks, ['diff'])
    assert.ok(c.paths.every((p) => p.startsWith('client/')))
    const { review } = await reviewFor(s, c, q, true)
    const input = advisorPrompt('ask', q, c, 'ko', 2, review)
    assert.match(input, /118 \| function fetchOrders/)
    assert.doesNotMatch(input, /not-shared|untracked\.ts|secret-local\.ts/)
    assert.equal(review.files[0].path, 'client/src/features/order.ts')
    assert.equal((await verify(s, c, 'diff', 'ko'))[0].ok, true)
  })
})

test('Ask reveals only allowlisted diagnostics', () => {
  assert.equal(healthFrom({ plugins: [{ pluginKey: 'bogus' }] }), undefined)
  const health = healthFrom({
    plugins: [
      {
        pluginKey: 'probakcha.governor',
        version: '2.1.0',
        status: 'running',
        restarts: 2,
        username: 'private'
      }
    ]
  })
  assert.deepEqual(health, { version: '2.1.0', status: 'running', restarts: 2, consent: false })
  assert.doesNotMatch(
    plainAnswer('기술 스택(stack), projectGuides, possibleRelatedFiles, availableChecks', 'ko'),
    /stack|projectGuides|possibleRelatedFiles|availableChecks/
  )
})

test('tracked files also respect project and workspace ignore rules', async () => {
  await fixture(async (s, put) => {
    await put('.aiignore', 'client/src/exclude.ts')
    await put('client/tsconfig.json', '{}')
    await put('client/src/exclude.ts', 'export const hiddenA=1')
    await put('client/src/blocked.ts', 'export const hiddenB=2')
    await put('client/src/core.ts', 'export const publicExample=42')
    await put('client/src/.cursorignore', 'blocked.ts')
    for (const args of [
      ['init', '-q'],
      ['add', '.']
    ]) {
      const r = await runFile(binary('git', s.path), args, join(s.path, 'client'))
      assert.equal(r.code, 0)
    }
    const q = 'Review this code'
    const c = await contextFor(s, [], 0, q, true)
    const r = await reviewFor(s, c, q, true)
    assert.doesNotMatch(JSON.stringify([c, r.review]), /exclude\.ts|blocked\.ts|hidden[AB]/)
    assert.match(JSON.stringify(r.review), /publicExample/)
  })
})

test('empty project gives one useful local explanation without a bogus Git check or planner request', async () => {
  await fixture(async (s) => {
    const q = '이 프로젝트의 코드를 개선할 부분을 찾아줘.'
    const c = await contextFor(s, [], 0, q, true)
    const r = await reviewFor(s, c, q, true)
    let sent = false
    const p = await draft({ ...askInput(s, c), ...r, goal: q }, undefined, async () => {
      sent = true
      return 'unexpected'
    })
    assert.equal(sent, false)
    assert.equal(p.context.checks.length, 0)
    assert.match(p.plan.answer, /소스 파일/)
    assert.doesNotMatch(
      p.plan.answer,
      /git diff|availableChecks|projectGuides|stack|possibleRelatedFiles/i
    )
  })
})

test('targeted excerpts pair callers with implementations and respect explicit file lines and budgets', async () => {
  await fixture(async (s, put) => {
    await put('package.json', '{}')
    await put('src/route.ts', 'export function chooseRoute(){return chooseWorker()}')
    const padding = Array.from({ length: 180 }, (_, i) => '// row ' + (i + 1) + ' implementation detail')
    padding[128] = 'export function chooseWorker(){return 12}'
    await put('src/service.ts', padding.join('\n'))
    const q = 'Review src/route.ts'
    const c = await contextFor(s, [], 0, q, true)
    const { review } = await reviewFor(s, c, q, true)
    assert.match(JSON.stringify(review.files), /chooseWorker\(\)\{return 12/)
    const pinned = await reviewFor(s, c, 'Inspect src/service.ts:86', true)
    assert.match(pinned.review.files[0].text, /row 86 implementation/)
    assert.ok(pinned.review.files[0].start <= 86 && pinned.review.files[0].end >= 86)
    for (let i = 0; i < 28; i++) await put('src/doc' + i + '.ts', padding.join('\n'))
    const all = await reviewFor(s, await contextFor(s, [], 0, q, true), q, true)
    assert.ok(all.review.files.length <= 7)
    assert.ok(all.review.files.reduce((n, f) => n + f.text.length, 0) <= 12000)
  })
})

test('bilingual project questions get the same evidence without attaching code to general definitions', async () => {
  await fixture(async (s, put) => {
    await put('src/main.ts', 'export function handleRequest() { return 1 }')
    const c = await contextFor(s, [], 0, 'src/main.ts', true)
    for (const goal of [
      'Check for security vulnerabilities.',
      '보안 취약점을 확인해 줘.',
      'Explain the new feature.',
      '새 기능을 설명해 줘.',
      'Debug the crash.',
      '충돌을 디버깅해 줘.',
      'How would you refactor this?',
      '어떻게 리팩토링할까?',
      'What is our security model?',
      'What are the security vulnerabilities?',
      'What is wrong with the login feature?'
    ]) {
      const yes = await reviewFor(s, c, goal, true)
      assert.ok(
        yes.review.files.some((f) => f.path === 'src/main.ts'),
        goal
      )
      assert.equal((await reviewFor(s, c, goal, false)).review.files.length, 0)
    }
    for (const goal of [
      'What is security?',
      '보안이란 뭐야?',
      'Define refactoring',
      'Explain debugging.',
      'What does security mean?',
      'What is a feature?',
      '몇 시야?'
    ]) {
      assert.equal((await reviewFor(s, c, goal, true)).review.files.length, 0, goal)
    }
  })
})

test('source inventory budgets apply after filtering and report real overflow, even across batches', async () => {
  await fixture(async (s, put) => {
    await put('src/main.ts', 'export const number = 1')
    const assets = Array.from({ length: 12000 }, (_, i) => 'assets/' + i + '.png')
    const inv = await inventory(s.path, [...assets, 'secrets/hidden.ts', 'src/main.ts'])
    assert.deepEqual(inv.paths, ['src/main.ts'])
    assert.equal(inv.limited, false)
    const select = trackedSources('Inspect src/tail.ts')
    for (let i = 0; i < 12000; i++) select.add('src/a' + i + '.ts')
    assert.equal(select.finish().limited, false)
    for (let i = 0; i < 12001; i++) select.add('src/b' + i + '.ts')
    select.add('src/tail.ts')
    select.add('README.md')
    const final = select.finish()
    assert.equal(final.limited, true)
    assert.equal(final.paths.length, 12000)
    assert.ok(final.paths.includes('src/tail.ts') && final.paths.includes('README.md'))
  })
})

test('a qualified path wins even when over twelve thousand files share the same name', () => {
  const selected = trackedSources('Review src\\checkout\\details\\index.ts:42', false, true)
  for (let i = 0; i < 12001; i++) selected.add('src/' + i + '/index.ts')
  selected.add('src/checkout/details/index.ts')
  const result = selected.finish()
  assert.equal(result.limited, true)
  assert.equal(result.paths[0], 'src/checkout/details/index.ts')
})

test('streamed Git lists over two MB retain eligible sources after assets and flag source overflow', async () => {
  await fixture(async (s, put) => {
    const git = binary('git', s.path)
    if (!git) return
    async function command(args: string[], input = '') {
      const r = await runFile(git, args, s.path, 20000, input)
      assert.equal(r.code, 0, r.stderr)
      return r.stdout.trim()
    }
    await command(['init', '--quiet'])
    await put('src/tail.ts', 'export const main=1')
    const hash = await command(['hash-object', '-w', 'src/tail.ts'])
    const stage = async (name: (i: number) => string) =>
      command(
        ['update-index', '--index-info'],
        Array.from({ length: 12001 }, (_, i) => '100644 ' + hash + '\t' + name(i) + '\n').join('')
      )
    await stage((i) => 'assets/' + 'a'.repeat(170) + i + '.png')
    await command(['add', '--', 'src/tail.ts'])
    const before = await contextFor(s, [], 0, 'Review src/tail.ts', true)
    assert.deepEqual(before.paths, ['src/tail.ts'])
    assert.equal(before.incomplete, false)
    await stage((i) => 'src/example' + i + '.ts')
    const after = await contextFor(s, [], 0, 'Review src/tail.ts', true)
    assert.equal(after.paths[0], 'src/tail.ts')
    assert.equal(after.inventoryLimited, true)
    assert.equal(after.incomplete, true)
  })
})
