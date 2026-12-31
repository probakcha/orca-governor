import { test } from 'orca/testing'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binary, contextFor, runFile, verify } from './local.ts'
import type { Source } from './types.ts'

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
