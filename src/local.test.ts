import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binary, catalogFailure, contextFor, localSource, launchArgs, runFile, verify } from './local.ts'
import { isTest, rankedFiles } from './project.ts'
import type { Source, Route } from './types.ts'

test('use the host workspace selector exactly once for discovery and launch', async () => {
  const path = await mkdtemp(join(tmpdir(), 'governor-selector-'))
  try {
    for (const [id, expected] of [
      [
        'identity:wt2:local:22ad6512-26dc-4944-b868-146533c5062e',
        'identity:wt2:local:22ad6512-26dc-4944-b868-146533c5062e'
      ],
      ['folder:work', 'folder:work'],
      ['repo::C:/Orca/Work tree', 'id:repo::C:/Orca/Work tree'],
      ['id:legacy', 'id:legacy']
    ]) {
      const s = await localSource({ id, path, hostId: 'local' })
      assert.equal(s.id, id)
      assert.equal(s.selector, expected)
      const args = launchArgs(s, { agent: 'codex', model: 'mini', effort: 'low' } as Route)
      assert.equal(args[args.indexOf('--worktree') + 1], expected)
    }
    await assert.rejects(
      localSource({ id: 'identity:wt2:other:test', path, hostId: 'other' }),
      /NOT_LOCAL/
    )
    assert.throws(() => catalogFailure(Error('selector_not_found')), /WORKSPACE_ADDRESS/)
    assert.equal(catalogFailure(Error('TIMEOUT')), null)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('nested test directories are ranked and paired consistently with evidence selection', () => {
  const source = 'src/catalog/labels.js',
    nested = 'src/tests/labels.js'
  for (const name of [
    nested,
    'src/test/labels.js',
    'src/__tests__/labels.js',
    'tests/labels.js',
    'packages/X/Tests/view.ts',
    'src/a.spec.ts',
    'src/labels.test.js'
  ])
    assert.equal(isTest(name), true)
  for (const name of [source, 'src/contest/form.ts', 'src/testsHelper.ts', 'testimony/model.ts'])
    assert.equal(isTest(name), false)
  for (const review of [true, false]) {
    assert.equal(
      rankedFiles([nested, 'tests/labels.js'], '파일 확인', false, review)[0],
      'tests/labels.js'
    )
    assert.equal(rankedFiles([nested, source], '표시 문구 관련 파일', false, review)[0], source)
    assert.equal(rankedFiles([nested, source], nested, false, review)[0], nested)
  }
  const files = [source, ...Array.from({ length: 20 }, (_, i) => 'src/lib/other' + i + '.ts'), nested]
  assert.ok(rankedFiles(files, 'catalog').indexOf(nested) > 12)
  assert.equal(rankedFiles(files, 'catalog', false, true)[12], nested)
})

test('a disposable project discovers checks, tests real pass/fail and excludes credential files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'governor-check-'))
  try {
    const s: Source = {
      path: dir,
      label: 'Fixture',
      id: 'folder:test',
      selector: 'folder:test',
      branch: '',
      project: null
    }
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: { test: 'node --test' },
        dependencies: { react: 'latest' }
      })
    )
    await writeFile(join(dir, '.env'), 'PRIVATE=do-not-persist')
    await writeFile(join(dir, 'AGENTS.md'), 'Private guidance should not be copied.')
    await mkdir(join(dir, 'src'))
    await writeFile(join(dir, 'src', 'export.ts'), 'export const value = 42')
    const file = join(dir, 'example.test.cjs')
    await writeFile(file, "require('node:assert/strict').equal(1,1)")
    const c = await contextFor(s, [], 0, '주문 내보내기')
    assert.ok(c.stack.includes('react'))
    assert.ok(c.paths.includes('src/export.ts'))
    assert.ok(c.hints.includes('AGENTS.md'))
    assert.ok(!JSON.stringify(c).includes('PRIVATE'))
    assert.ok(!JSON.stringify(c).includes('.env'))
    assert.equal((await verify(s, c, 'node', 'ko')).at(-1)?.ok, true)
    await writeFile(file, "require('node:assert/strict').equal(1,2)")
    assert.equal((await verify(s, c, 'node', 'en')).at(-1)?.ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('real Git checks detect tracked whitespace and overlapping edits in a registered peer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'governor-git-'))
  try {
    const make = async (id: string) => {
      const path = join(dir, id)
      await mkdir(path)
      const git = async (args: string[]) => {
        const r = await runFile(binary('git', path), args, path)
        assert.equal(r.code, 0)
      }
      await git(['init', '-q'])
      await writeFile(join(path, 'model.ts'), 'let a=1\n')
      await git(['add', 'model.ts'])
      await writeFile(join(path, 'model.ts'), 'let a=2   \n')
      return { id, path, label: id, selector: id, branch: '', project: 'here' }
    }
    const a = await make('first'),
      b = await make('second')
    const c = await contextFor(a, [b], 0, 'model')
    assert.ok(c.git)
    assert.deepEqual(c.dirty, ['model.ts'])
    assert.ok(c.overlap.includes('model.ts'))
    assert.equal((await verify(a, c, 'diff', 'en'))[0]?.ok, false)
    await writeFile(join(a.path, 'model.ts'), 'let a=2\n')
    assert.equal((await verify(a, c, 'diff', 'en'))[0]?.ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hidden changes trigger review without including private paths in the checkpoint', async () => {
  const path = await mkdtemp(join(tmpdir(), 'gov-hidden-'))
  try {
    const init = await runFile(binary('git', path), ['init', '-q'], path)
    assert.equal(init.code, 0)
    const source = { path, id: 'x', project: null, label: 'test', selector: 'x', branch: '' }
    const clean = await contextFor(source, [], 0)
    await writeFile(join(path, '.private-name'), 'private-value')
    const updated = await contextFor(source, [], 0)
    assert.notEqual(updated.dirtyStamp, clean.dirtyStamp)
    assert.ok(updated.incomplete)
    assert.doesNotMatch(JSON.stringify(updated), /private-name|private-value/)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})
