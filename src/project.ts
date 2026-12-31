import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, join, matchesGlob, relative, sep } from 'node:path'
import { object, safeFile } from './types.ts'

const markers: Record<string, string> = {
  'Cargo.toml': 'Rust',
  'package.json': 'Node.js',
  'go.mod': 'Go',
  'pyproject.toml': 'Python',
  'requirements.txt': 'Python',
  'build.gradle': 'Gradle',
  'build.gradle.kts': 'Gradle',
  'pom.xml': 'Maven',
  'tsconfig.json': 'TypeScript',
  'pubspec.yaml': 'Flutter',
  'Package.swift': 'Swift',
  Gemfile: 'Ruby',
  'orca-plugin.json': 'Orca',
  'CMakeLists.txt': 'CMake'
}
export const guides = [
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'README.md',
  'README.ko.md',
  'GEMINI.md'
]
const excluded =
  /^(?:node_modules|bower_components|vendor|dist|build|out|target|bin|obj|coverage|venv|cache|__pycache__|generated|tmp|temp|logs?|backups?|private|certs?|keys?|secrets?|credentials?)$/i
const confidential =
  /(?:^|[/_.-])(?:secrets?|credentials?|passwd|passwords?|tokens?|private[-_]?key|id_(?:rsa|ed25519)|kubeconfig|keystore|api[-_]?keys?|service[-_]?account|auth\.json)(?:[/_.-]|$)/i
export const eligiblePath = (p: string) =>
  safeFile(p) && !p.split('/').some((n) => excluded.test(n)) && !confidential.test(p)
export const scoped = (root: string, item: string) => (root ? root + '/' + item : item)

// Walk only real directories under the selected workspace. Recheck before opening
// a file or executing a previously selected check, since the tree may have changed.
export function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw Error('ABORTED')
}
export async function directory(base: string, sub = '', signal?: AbortSignal) {
  checkCancelled(signal)
  if (!sub) return base
  if (!eligiblePath(sub)) throw Error('CHANGED')
  let dir = base
  for (const name of sub.split('/')) {
    checkCancelled(signal)
    dir = join(dir, name)
    if (!(await lstat(dir)).isDirectory()) throw Error('CHANGED')
  }
  if (relative(await realpath(base), await realpath(dir)) !== sub.split('/').join(sep))
    throw Error('CHANGED')
  return dir
}

async function smallFile(dir: string, name: string, max: number, signal?: AbortSignal) {
  checkCancelled(signal)
  const path = join(dir, name)
  const stat = await lstat(path)
  checkCancelled(signal)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || stat.size < 1) return ''
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)
  )
  try {
    const after = await handle.stat()
    checkCancelled(signal)
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      stat.ino !== after.ino ||
      stat.dev !== after.dev ||
      after.size > max
    )
      return ''
    const bytes = Buffer.alloc(after.size)
    // Keep the original size ceiling even if the file grows while reading.
    for (let offset = 0; offset < bytes.length; ) {
      checkCancelled(signal)
      const read = await handle.read(bytes, offset, Math.min(32768, bytes.length - offset), offset)
      checkCancelled(signal)
      if (!read.bytesRead) return ''
      offset += read.bytesRead
    }
    if (bytes.includes(0)) return ''
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally {
    await handle.close()
  }
}
export async function projectFile(base: string, path: string, max = 160000, signal?: AbortSignal) {
  checkCancelled(signal)
  if (!eligiblePath(path)) return ''
  try {
    const parts = path.split('/')
    const filename = parts.pop()!
    const parent = await directory(base, parts.join('/'), signal)
    const result = await smallFile(parent, filename, max, signal)
    checkCancelled(signal)
    return result
  } catch {
    checkCancelled(signal)
    return ''
  }
}
export async function manifest(base: string, name: 'package.json' | 'orca-plugin.json') {
  try {
    return object(JSON.parse(await projectFile(base, name, 300000)))
  } catch {
    return {}
  }
}
export function governorQuestion(goal: string) {
  return /(?:^|[^a-z0-9])(?:orca[- ]?)?governor(?![a-z0-9])|거버너/i.test(goal)
}
export function governorVersion(info: Record<string, unknown>) {
  return info.id === 'governor' &&
    typeof info.version === 'string' &&
    /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(info.version)
    ? info.version
    : ''
}

type Ignore = (p: string) => boolean
// Git inventories are restricted to tracked files. For a plain folder, err
// toward omitting files, including when an ignore file cannot be read safely.
async function ignoreHere(
  dir: string,
  names: Set<string>,
  inherited: Ignore,
  root: string,
  signal?: AbortSignal
): Promise<Ignore> {
  const rules: string[] = []
  for (const name of ['.gitignore', '.ignore', '.aiignore', '.cursorignore']) {
    if (!names.has(name)) continue
    const raw = await smallFile(dir, name, 64000, signal).catch(() => '')
    checkCancelled(signal)
    if (!raw && (await lstat(join(dir, name)).catch(() => null))?.size !== 0) return () => true
    for (const entry of raw.split(/\r?\n/)) {
      const pattern = entry.trim().replace(/^\/|\/$/g, '')
      if (!pattern || /^[#!]/.test(pattern)) continue
      if (rules.length >= 200 || pattern.length > 180 || /[{}]|[!+?*@]\(/.test(pattern))
        return () => true
      rules.push(pattern)
    }
  }
  if (!rules.length) return inherited
  return (path) => {
    const local = root ? path.slice(root.length + 1) : path
    return (
      inherited(path) ||
      rules.some((rule) => matchesGlob(rule.includes('/') ? local : basename(local), rule))
    )
  }
}
const sourceExt =
  /\.(?:[cm]?[jt]sx?|rs|py|go|swift|[ch]|cpp|kt|rb|css|scss|md|java|html|vue|svelte|dart|cs|php|sh|sql)$/i
const isGenerated = /(?:\.min\.[cm]?[jt]s|\.d\.ts|\.generated\.\w+)$/i
const sourceFile = (p: string) =>
  (sourceExt.test(p) || /(?:^|\/)(?:tsconfig|orca-plugin)\.json$/.test(p)) && !isGenerated.test(p)
const codeDirs =
  /^(?:src|app|lib|server|web|components|packages|apps|projects|client|api|ui|panel|tests?|docs)$/i
type Entry = { path: string; depth: number; ignored: Ignore }
async function entries(base: string, item: Entry, signal?: AbortSignal) {
  const dir = await directory(base, item.path, signal)
  const files = await readdir(dir, { withFileTypes: true })
  const names = new Set(files.map((e) => e.name))
  checkCancelled(signal)
  const ignored = await ignoreHere(dir, names, item.ignored, item.path, signal)
  checkCancelled(signal)
  const children: Entry[] = []
  const plain: string[] = []
  for (const f of files.slice(0, 5000)) {
    const path = scoped(item.path, f.name)
    if (!eligiblePath(path) || ignored(path)) continue
    if (f.isDirectory()) children.push({ path, depth: item.depth + 1, ignored })
    else if (f.isFile()) plain.push(f.name)
  }
  const order = (p: string) => Number(codeDirs.test(basename(p)))
  children.sort((a, b) => order(b.path) - order(a.path) || a.path.localeCompare(b.path))
  return {
    dir,
    names: new Set(plain),
    children,
    git: files.some((e) => e.name === '.git' && !e.isSymbolicLink())
  }
}
const first = (): Entry => ({ path: '', depth: 0, ignored: () => false })
export type Project = { root: string; choices?: string[]; governor?: string }
export async function findProject(base: string, goal: string, signal?: AbortSignal): Promise<Project> {
  const self = governorQuestion(goal)
  const q = [first()]
  const hits: Project[] = []
  const weak: Project[] = []
  for (let i = 0; i < q.length && i < 64; i++) {
    const item = q[i]
    const found = await entries(base, item, signal).catch(() => null)
    checkCancelled(signal)
    if (!found) {
      if (!item.path) throw Error('NOT_PROJECT')
      continue
    }
    const { names, git, children, dir } = found
    const governor = names.has('orca-plugin.json')
      ? governorVersion(await manifest(dir, 'orca-plugin.json'))
      : ''
    const project: Project = { root: item.path, ...(governor ? { governor } : {}) }
    if (git || [...names].some((n) => Object.hasOwn(markers, n))) {
      if (!item.path && (!self || governor)) return project
      hits.push(project)
      if (item.path || !self) continue
    } else if (
      [...names].some((n) => sourceExt.test(n) && !/\.md$/i.test(n)) ||
      children.some((e) => /^(src|app|lib)$/i.test(basename(e.path)))
    )
      weak.push(project)
    if (item.depth < 3) q.push(...children.slice(0, Math.max(0, 64 - q.length)))
  }
  let candidates = hits.length
    ? hits
    : weak.filter((w) => !weak.some((v) => w !== v && w.root.startsWith(v.root + '/')))
  if (self && candidates.some((e) => e.governor)) candidates = candidates.filter((e) => e.governor)
  if (candidates.length < 2 || candidates[0].root === '') return candidates[0] || { root: '' }
  const text = goal.toLowerCase()
  const last = text
    .split('\n')
    .at(-1)
    ?.trim()
    .replace(/^(?:대상 폴더|target folder) · /, '')
  const exact = candidates.filter((p) => p.root.toLowerCase() === last)
  if (exact.length === 1) return exact[0]
  const mentioned = candidates.filter(({ root }) => {
    const name = basename(root).toLowerCase()
    const words = text.split(/[^a-z0-9가-힣_.-]+/)
    return (
      (root.includes('/') && text.includes(root.toLowerCase())) ||
      words.some(
        (w) =>
          w === name ||
          (w.startsWith(name) && /^(?:을|를|은|는|에서|의|에|만|으로)$/.test(w.slice(name.length)))
      )
    )
  })
  if (mentioned.length === 1) return mentioned[0]
  return {
    root: '',
    choices: candidates.slice(0, 8).map((x) => x.root),
    ...(candidates.every((p) => p.governor) ? { governor: candidates[0].governor } : {})
  }
}

// Check ignore rules from the workspace down, including tracked files. Cache
// directory lookups for this request only so a new rule takes effect at once.
export async function allowedPaths(
  base: string,
  paths: string[],
  limit = Infinity,
  signal?: AbortSignal
) {
  checkCancelled(signal)
  const rules = new Map<string, Promise<Ignore>>()
  const read = (root: string): Promise<Ignore> => {
    const hit = rules.get(root)
    if (hit) return hit
    const result = (async () => {
      const parent = root.split('/').slice(0, -1).join('/')
      const inherited: Ignore = root ? await read(parent) : () => false
      if (root && inherited(root)) return () => true
      const dir = await directory(base, root, signal)
      const names = new Set(await readdir(dir))
      checkCancelled(signal)
      return ignoreHere(dir, names, inherited, root, signal)
    })().catch(() => () => true)
    rules.set(root, result)
    return result
  }
  const safe: string[] = []
  for (const p of paths) {
    checkCancelled(signal)
    if (safe.length >= limit) break
    if (!eligiblePath(p)) continue
    const ignored = await read(p.split('/').slice(0, -1).join('/'))
    checkCancelled(signal)
    if (ignored(p)) continue
    const file = await lstat(join(base, p)).catch(() => null)
    checkCancelled(signal)
    if (file?.isFile() && file.nlink === 1 && file.size > 0 && file.size <= 160000) safe.push(p)
  }
  return safe
}

// Count only admissible source candidates. Rank across batches so that an
// explicitly named late file can displace a lower ranked candidate.
type Tracked = { paths: string[]; limited: boolean }
export function trackedSources(goal = '', self = false, review = false) {
  const limit = 12000
  let paths: string[] = []
  let limited = false
  const reduce = () => {
    if (paths.length <= limit) return
    limited = true
    const ranked = goal ? rankedFiles(paths, goal, self, review) : paths
    paths = [...new Set([...guides.filter((g) => paths.includes(g)), ...ranked.slice(0, limit)])].slice(
      0,
      limit
    )
  }
  return {
    add(path: string) {
      if (!sourceFile(path) || !eligiblePath(path)) return
      paths.push(path)
      if (paths.length >= limit * 2) reduce()
    },
    finish(): Tracked {
      reduce()
      return { paths, limited }
    }
  }
}

export async function inventory(dir: string, tracked?: string[] | Tracked, signal?: AbortSignal) {
  const entry = await entries(dir, first(), signal)
  const { names } = entry
  const stack = [
    ...new Set(
      [...names].map((name) => (Object.hasOwn(markers, name) ? markers[name] : '')).filter(Boolean)
    )
  ]
  const pkg = names.has('package.json') ? await manifest(dir, 'package.json') : {}
  const deps = Object.keys({ ...object(pkg.dependencies), ...object(pkg.devDependencies) })
  stack.push(
    ...deps
      .filter((name) =>
        /^(react|next|svelte|vue|express|vite|prisma|jest|playwright|vitest|astro|nuxt|hono|tailwindcss|electron|@angular\/core)$/.test(
          name
        )
      )
      .slice(0, 8)
  )
  let paths: string[] = []
  let limited = false
  if (tracked) {
    if (Array.isArray(tracked)) {
      const selection = trackedSources()
      for (const p of tracked) selection.add(p)
      tracked = selection.finish()
    }
    paths = tracked.paths
    limited = tracked.limited
  } else {
    for (const n of names) if (sourceFile(n)) paths.push(n)
    const q = entry.children.slice(0, 96)
    for (let i = 0; i < q.length && paths.length < 2500; i++) {
      const d = q[i]
      const scan = await entries(dir, d, signal).catch(() => null)
      checkCancelled(signal)
      if (!scan || scan.git || [...scan.names].some((n) => Object.hasOwn(markers, n))) continue
      for (const n of scan.names) if (sourceFile(n)) paths.push(scoped(d.path, n))
      if (d.depth < 5) q.push(...scan.children.slice(0, 96 - q.length))
    }
  }
  const hints = guides.filter((n) => names.has(n) && paths.includes(n))
  return { names, paths, hints, stack, limited, scripts: object(pkg.scripts) }
}

const concepts: [RegExp, string[]][] = [
  [/결제|결재|지불|payment/i, ['pay', 'billing']],
  [/다운로드|내보내기|엑셀|export/i, ['export', 'download', 'xlsx']],
  [/로그인|인증|권한|회원|login/i, ['auth', 'login', 'user', 'permission']],
  [/주문/, ['order']],
  [/검색/, ['search']],
  [
    /버튼|패널|화면|레이아웃|디자인|스타일|interface|\bui\b/i,
    ['panel', 'app', 'index', 'style', 'button', 'ui']
  ],
  [
    /계정|한도|사용량|전환|quota|accounts?/i,
    ['account', 'allocation', 'gate', 'quota', 'pool', 'members']
  ],
  [/모델|라우팅|추론|경로 선택|에이전트|routing/i, ['rout', 'model', 'effort', 'agent']],
  [/프롬프트|계획|향상|planning/i, ['prompt', 'planning', 'plan']],
  [
    /질문|분석|탐색|파일|폴더|문맥|컨텍스트|맥락|context|\bask\b/i,
    ['ask', 'review', 'project', 'context', 'local', 'advisor']
  ],
  [/검증|테스트|testing/i, ['test', 'verify', 'check']],
  [/보안|\bsecurity\b|vulnerabilit/i, ['security', 'auth', 'permission', 'access']],
  [/리팩터링|리팩토링|\brefactor(?:ing)?\b/i, ['refactor']],
  [/디버그|\bdebug(?:ging)?\b/i, ['debug', 'error', 'fail']],
  [/문서|설치|가이드|readme/i, ['readme', 'docs', 'install']],
  [/실행|재시도|복구|중단|인계|resume|retry/i, ['engine', 'recover', 'worker', 'run']],
  [/버그|오류|예외|error/i, ['error', 'catch', 'throw', 'fail']],
  [/캐시|속도|성능|performance/i, ['cache', 'limit', 'performance']],
  [/개선|보완|리뷰|점검|improv|review|audit/i, ['catch', 'error', 'abort', 'failed', 'timeout', 'safe']]
]
export function terms(goal: string) {
  const words = goal.toLowerCase().match(/[a-z][a-z0-9_]{2,}|[가-힣]{2,}/gu) || []
  return [
    ...new Set([
      ...concepts.filter(([test]) => test.test(goal)).flatMap(([, values]) => values),
      ...words.filter(
        (w) => !/^(the|how|can|what|this|please|with|for|and|that|해줘|확인|있는지)$/.test(w)
      )
    ])
  ].slice(0, 36)
}
// One definition for ranking, pairing tests, evidence selection and citation checks.
export const isTest = (path: string) =>
  /(?:^|\/)(?:(?:tests?|__tests__)\/|[^/]*\.(?:test|spec)\.)/i.test(path)
export function rankedFiles(paths: string[], goal: string, self = false, review = false) {
  const words = terms(goal)
  const lower = goal.toLowerCase().replace(/\\/g, '/')
  const score = (p: string) => {
    const path = p.toLowerCase()
    const name = basename(path)
    const testing = isTest(path)
    let n =
      Number(path.includes('/') && lower.includes(path)) * 1000 +
      Number(lower.includes(name)) * 160 +
      Number(!testing && /^(src|app|lib|server|client|panel)\//.test(path)) * 5
    for (const word of words) if (path.includes(word)) n += name.includes(word) ? 20 : 9
    if (testing) n -= 9
    if (/^(?:src\/)?(index|main|app|server|worker)\.[a-z]+$/.test(path)) n += 5
    if (
      self &&
      /^(src\/(worker|planning|engine|router|review|project|local)\.ts|panel\/app\.js|orca-plugin\.json)$/.test(
        path
      )
    )
      n += 10
    if (name === 'readme.ko.md' && /[가-힣]/.test(goal)) n += 4
    return n
  }
  const ranked = [...new Set(paths)]
    .map((p) => ({ p, n: score(p) }))
    .sort((a, b) => b.n - a.n || a.p.length - b.p.length || a.p.localeCompare(b.p))
    .map(({ p }) => p)
  if (!review) return ranked
  // Let matching tests compete even when a large project has many more
  // high-ranking source files than the local read budget.
  const stems = ranked
    .filter((p) => !isTest(p))
    .slice(0, 12)
    .map((p) => basename(p).split('.')[0])
  const tests = ranked
    .filter(isTest)
    .map((p) => ({ p, index: stems.indexOf(basename(p).split('.')[0]) }))
    .filter((t) => t.index >= 0)
    .sort((a, b) => a.index - b.index)
    .slice(0, 3)
  return [...new Set([...ranked.slice(0, 12), ...tests.map((t) => t.p), ...ranked.slice(12)])]
}
