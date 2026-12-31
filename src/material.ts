import { createHash } from 'node:crypto'
import { excerpts } from './review.ts'
import type { Review } from './review.ts'
import type { Context, Material } from './types.ts'
import { safeFile } from './types.ts'
import { complexity, kindFor, risky } from './router.ts'

const budgets = { brief: [2, 2500], focused: [4, 6000], deep: [7, 12000] } as const
type Level = keyof typeof budgets
function depth(goal: string): Level {
  const d = complexity(kindFor(goal), goal, risky(goal))
  return d === 1 ? 'brief' : d >= 3 ? 'deep' : 'focused'
}
type File = Review['files'][number]
const purpose = (c: Context, f: File): Material['sources'][number]['purpose'] => {
  if (c.hints.includes(f.path)) return 'rule'
  if (/(?:^|\/)(?:tests?\/|[^/]*\.(?:test|spec)\.)/i.test(f.path)) return 'test'
  return c.dirty.includes(f.path) ? 'change' : 'source'
}
function select(goal: string, c: Context, items: File[], level: Level) {
  const [count, limit] = budgets[level]
  const selected = new Set<File>()
  // Each class gets a chance before a second match of the same kind. In
  // particular, keep the implementation when several test files rank first.
  const take = (f: File | undefined) => {
    if (f && selected.size < count) selected.add(f)
  }
  take(items.find((f) => goal.toLowerCase().includes(f.path.split('/').pop()!.toLowerCase())))
  take(items.find((f) => ['source', 'change'].includes(purpose(c, f))))
  if (kindFor(goal) === 'test') take(items.find((f) => purpose(c, f) === 'test'))
  for (const k of ['rule', 'test', 'change']) take(items.find((f) => purpose(c, f) === k))
  items.forEach(take)
  const files: File[] = []
  let left: number = limit
  for (const [index, f] of [...selected].entries()) {
    const cap = Math.min(left, Math.max(0, left - 500 * (selected.size - index - 1)))
    const last = f.text.length > cap ? f.text.lastIndexOf('\n', cap) : f.text.length
    if (last <= 0) continue
    const text = f.text.slice(0, last)
    files.push({ ...f, text, end: f.start + text.split('\n').length - 1 })
    left -= text.length
  }
  return files
}

// Source remains request-local. Only references and an invalidation digest
// survive in the plan. Never follow a suggestion to inspect a sibling project.
export async function planningReview(
  base: string,
  goal: string,
  c: Context,
  enabled: boolean,
  signal?: AbortSignal
): Promise<Review> {
  const level = depth(goal)
  const ok = enabled && !c.choices?.length
  const allowed = (path: string) => safeFile(path) && (!c.root || path.startsWith(c.root + '/'))
  const scoped = { ...c, paths: c.paths.filter(allowed), hints: c.hints.filter(allowed) }
  const files = ok ? select(goal, scoped, await excerpts(base, goal, scoped, signal, true), level) : []
  if (signal?.aborted) throw Error('ABORTED')
  const sources = files.map((f) => ({
    path: f.path,
    start: f.start,
    end: f.end,
    purpose: purpose(scoped, f)
  }))
  const digest = files.length
    ? createHash('sha256')
        .update(JSON.stringify([level, sources, files.map((f) => f.text)]))
        .digest('hex')
    : ''
  return {
    enabled: ok,
    origin: 'workspace',
    files,
    material: { level: files.length ? level : 'metadata', sources, digest }
  }
}
export async function verifyMaterial(
  base: string,
  goal: string,
  c: Context,
  m?: Material,
  signal?: AbortSignal
) {
  if (!m?.digest) return
  const latest = await planningReview(base, goal, c, true, signal)
  if (latest.material?.digest !== m.digest) throw Error('CHANGED')
}
