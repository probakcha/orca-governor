import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { constants, accessSync, existsSync, realpathSync, statSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { checkNames, object, list, str, safeFile } from './types.ts'
import type { Source, Context, Check, Evidence, RecordValue, Lang, Route } from './types.ts'
import {
  allowedPaths,
  checkCancelled,
  directory,
  findProject,
  inventory,
  trackedSources,
  rankedFiles,
  scoped
} from './project.ts'
import { providersFrom } from './router.ts'

const win = process.platform === 'win32'
const rootDir = dirname(process.execPath)
const trustedDirs = [
  join(rootDir, 'resources', 'bin'),
  join(rootDir, '..', 'Resources', 'bin'),
  ...['LOCALAPPDATA', 'ProgramFiles']
    .filter((k) => process.env[k])
    .map((k) =>
      join(process.env[k]!, k === 'LOCALAPPDATA' ? 'Programs' : '', 'Orca', 'resources', 'bin')
    ),
  join(homedir(), '.local', 'bin'),
  '/Applications/Orca.app/Contents/Resources/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  ...(process.env.PATH || '').split(delimiter)
].filter((p) => p && isAbsolute(p) && (!win || /^[a-z]:[\\/]/i.test(p)))
export function inFolder(base: string, p: string) {
  const sub = relative(resolve(base), resolve(p))
  return !sub || (!isAbsolute(sub) && sub !== '..' && !sub.startsWith('..' + sep))
}
// Do not let a file in the active project impersonate the CLI.
export function binary(name: string, avoid: string): string {
  const names =
    !win && name === 'orca' && process.platform === 'linux' ? ['orca-ide'] : [name + (win ? '.exe' : '')]
  const candidates = trustedDirs.flatMap((dir) => names.map((n) => join(dir, n)))
  if (name === 'orca' && process.env.ORCA_CLI_COMMAND) candidates.unshift(process.env.ORCA_CLI_COMMAND)
  return executable(candidates, avoid)
}
export function executable(candidates: string[], avoid: string) {
  for (const c of candidates)
    try {
      if (!isAbsolute(c) || inFolder(avoid, c) || !existsSync(c) || !statSync(c).isFile()) continue
      const file = realpathSync(c)
      if (inFolder(avoid, file)) continue
      accessSync(file, constants.X_OK)
      return c
    } catch {
      /* Next known install location */
    }
  return ''
}
export type ProcessResult = { code: number; stdout: string; stderr: string; cut: boolean }
// Optional for one-shot planners only. Other commands (including the login
// dialogue) must close normally and always use their original fixed timeout.
export type ProcessWatch = {
  output: (chunk: Buffer) => boolean
  terminal: (snapshot: ProcessResult) => boolean
  extend: () => number
}
export type Dialogue = {
  first: string
  next: (reply: RecordValue) => string | null | undefined
}
export function runFile(
  file: string,
  args: string[],
  cwd: string,
  ms = 15000,
  input: string | Dialogue = '',
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
  watch?: ProcessWatch,
  collectGitPaths?: (chunk: Buffer) => void
): Promise<ProcessResult> {
  if (!file || !isAbsolute(file)) throw new Error('CLI_UNAVAILABLE')
  if (signal?.aborted) throw new Error('ABORTED')
  const env = { ...(environment ?? process.env) }
  delete env.NODE_TEST_CONTEXT
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env))
    if (
      /^ORCA_(AGENT_SESSION.*|TERMINAL_HANDLE|ENVIRONMENT|PAIRING_CODE|WORKTREE.*|DISPATCH.*|ORCHESTRATION.*)$|^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_.+)$/.test(
        key
      )
    )
      delete env[key]
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  return new Promise((ok, fail) => {
    const proc = spawn(file, args, {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const buffers: Buffer[][] = [[], []]
    const sizes = [0, 0]
    let cut = false,
      settled = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    const snapshot = (code: number): ProcessResult => ({
      code,
      stdout: Buffer.concat(buffers[0]).toString('utf8'),
      stderr: Buffer.concat(buffers[1]).toString('utf8'),
      cut
    })
    const done = (err?: string, result?: ProcessResult, stop = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(quiet)
      signal?.removeEventListener('abort', cancel)
      if ((err || stop) && proc.exitCode === null && proc.signalCode === null) proc.kill()
      if (err || !result) fail(new Error(err || 'START_FAILED'))
      else ok(result)
    }
    const cancel = () => done('ABORTED')
    // A terminal protocol message and an exited process are different things.
    // Give a normal close (including a nonzero status) precedence. Recheck the
    // whole buffer after a quiet period, and once more at the deadline.
    const finishIfReady = () => {
      if (!watch || settled) return false
      if (signal?.aborted) {
        cancel()
        return true
      }
      const result = snapshot(proc.exitCode ?? (proc.signalCode ? 1 : 0))
      if (!watch.terminal(result)) return false
      done(undefined, result, true)
      return true
    }
    const deadline = () => {
      if (settled || finishIfReady()) return
      const extra = watch?.extend() || 0
      if (extra > 0) timer = setTimeout(deadline, extra)
      else done('TIMEOUT')
    }
    let timer = setTimeout(deadline, ms)
    signal?.addEventListener('abort', cancel, { once: true })
    for (const [i, stream] of [proc.stdout, proc.stderr].entries())
      stream.on('data', (b: Buffer) => {
        if (settled) return
        sizes[i] += b.length
        if (collectGitPaths && i === 0) {
          if (sizes[0] > 32_000_000) return done('GIT_UNAVAILABLE')
          try {
            collectGitPaths(b)
          } catch {
            done('GIT_UNAVAILABLE')
          }
          return
        }
        if (sizes[i] <= 2_000_000) buffers[i].push(b)
        else cut = true
        if (watch && cut) return done('UNCONFIRMED_ANSWER')
        if (watch && i === 0) {
          clearTimeout(quiet)
          if (watch.output(b)) quiet = setTimeout(finishIfReady, 400)
        }
      })
    proc.on('error', () => done('START_FAILED'))
    proc.on('close', (c) => {
      if (!settled) done(undefined, snapshot(c ?? 1))
    })
    proc.stdin.on('error', () => {})
    if (typeof input === 'string') proc.stdin.end(input)
    else {
      // The Codex account probe needs a completed initialization before it can
      // ask for identity. Closing stdin early cancels outstanding RPCs.
      const decoder = new StringDecoder('utf8')
      let tail = ''
      proc.stdout.on('data', (chunk: Buffer) => {
        if (settled || proc.stdin.writableEnded) return
        if (cut) return done('RESPONSE_TOO_LARGE')
        const lines = (tail + decoder.write(chunk)).split('\n')
        tail = lines.pop()!
        try {
          for (const line of lines) {
            if (!line.trim()) continue
            const next = input.next(object(JSON.parse(line)))
            if (next === null) {
              proc.stdin.end()
              return
            }
            if (next) proc.stdin.write(next)
          }
        } catch {
          done('ACCOUNT_UNAVAILABLE')
        }
      })
      proc.stdin.write(input.first)
    }
  })
}
export function redact(v: string, n = 450): string {
  return v
    .replace(/\x1b\[[0-9;]*[a-z]/gi, '')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}/gi, '[redacted]')
    .replace(
      /\b(?:token|password|api[-_]?key|secret|authorization|bearer)\b\s*[=:\s]+\S+/gi,
      '[redacted]'
    )
    .replace(/https?:\/\/[^\s/]+@/gi, '[redacted]@')
    .replaceAll(homedir(), '~')
    .trim()
    .slice(-n)
}
export async function cli(cwd: string, args: string[], ms = 25000, signal?: AbortSignal) {
  const exe = binary('orca', cwd)
  const r = await runFile(exe, [...args, '--json', '--environment', 'local'], cwd, ms, '', signal)
  if (r.cut) throw new Error('RESPONSE_TOO_LARGE')
  let msg: RecordValue
  try {
    msg = object(JSON.parse(r.stdout))
  } catch {
    throw new Error('BAD_CLI_REPLY')
  }
  if (!msg.ok || r.code !== 0) {
    const err = object(msg.error)
    const code = str(err.code, 70)
    throw new Error(/^[a-z_]+$/i.test(code) ? code : 'CLI_ERROR')
  }
  return msg.result
}
export async function accountCall(s: Source, args: string[]) {
  // Account commands always target the local machine. Do not log output or cache a raw record.
  const x = await runFile(binary('orca', s.path), ['account', ...args, '--json'], s.path, 35000)
  if (x.code || x.cut) throw Error('ACCOUNT_UNAVAILABLE')
  const reply = object(JSON.parse(x.stdout))
  if (!reply.ok || !reply.result) throw Error('ACCOUNT_UNAVAILABLE')
  return reply.result
}
export function catalogFailure(reason: unknown): null {
  if (
    reason instanceof Error &&
    /^(?:selector_not_found|selector_ambiguous|ambiguous_selector|invalid_selector|workspace_not_found|worktree_not_found)$/.test(
      reason.message
    )
  )
    throw Error('WORKSPACE_ADDRESS')
  return null
}
export async function discover(s: Source) {
  const selector = ['--worktree', s.selector]
  const [installed, models, account] = await Promise.all([
    cli(s.path, ['agent', 'installed', ...selector]).catch(catalogFailure),
    cli(s.path, ['agent', 'models', ...selector], 35000).catch(catalogFailure),
    accountCall(s, ['list']).catch(() => null)
  ])
  return providersFrom(installed, models, account)
}
async function git(
  cwd: string,
  args: string[],
  avoid = cwd,
  signal?: AbortSignal,
  collectGitPaths?: (chunk: Buffer) => void
) {
  const r = await runFile(
    binary('git', avoid),
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', '--no-pager', ...args],
    cwd,
    5500,
    '',
    signal,
    undefined,
    undefined,
    collectGitPaths
  )
  if (r.cut || r.code !== 0) throw new Error('GIT_UNAVAILABLE')
  return r.stdout
}
export function dirtyPaths(s: string) {
  return [
    ...new Set(
      s
        .split('\0')
        .map((x) => x.slice(3))
        .filter(safeFile)
    )
  ].slice(0, 250)
}
async function dirty(path: string, avoid: string, signal?: AbortSignal) {
  const status = await git(
    path,
    ['status', '--porcelain=v1', '--no-renames', '-z', '--untracked-files=all'],
    avoid,
    signal
  )
  const paths = dirtyPaths(status)
  // A private or unrepresentable path must trigger review without disclosing its name.
  return {
    paths,
    large: status.split('\0').filter(Boolean).length !== paths.length,
    statusHash: createHash('sha256').update(status).digest('hex')
  }
}
function command(check: Check, avoid: string) {
  const commands: Partial<Record<Check, string[]>> = {
    node: ['node', '--test'],
    go: ['go', 'test', './...'],
    npm: ['npm', 'test'],
    pytest: [win ? 'python' : 'python3', '-m', 'pytest', '-q'],
    cargo: ['cargo', 'test'],
    orca: ['orca', 'plugin', 'test', '.', '--json']
  }
  const [app, ...args] = commands[check] || ['git']
  let file = binary(app, avoid)
  if (check === 'npm' && win) {
    file = binary('node', avoid)
    const npm = join(dirname(file), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (!file || !existsSync(npm)) file = ''
    else args.unshift(npm)
  }
  return { file, args }
}

function discoverChecks(
  base: string,
  path: string,
  project: Awaited<ReturnType<typeof inventory>>,
  ctx: Context
) {
  const { names, paths, scripts, stack } = project
  const runnable = (check: Check) => !!command(check, base).file
  const script = (key: string) => {
    const s = scripts[key]
    return (
      typeof s === 'string' &&
      !!s.trim() &&
      !/no test specified|^echo\s+["']?(?:todo|not implemented)|^exit\s+[01]\s*$/i.test(s)
    )
  }
  const tools: string[] = []
  if (ctx.git) ctx.checks.push('diff')
  if (stack.includes('Orca') && runnable('orca')) {
    tools.push('orca plugin validate .', 'orca plugin check .')
    if (paths.some((p) => /\.test\.(?:[jt]sx?|m[jt]s)$/i.test(p))) ctx.checks.push('orca')
  }
  if (names.has('package.json') && runnable('npm')) {
    if (script('test')) ctx.checks.push('npm')
    for (const name of ['build', 'typecheck', 'type-check', 'lint', 'check'])
      if (script(name)) tools.push('npm run ' + name)
  }
  if (names.has('tsconfig.json') && !script('typecheck') && !script('type-check')) {
    if (existsSync(join(path, 'node_modules', '.bin', win ? 'tsc.cmd' : 'tsc')))
      tools.push('node_modules/.bin/tsc -p . --noEmit')
    else if (binary('tsc', base)) tools.push('tsc -p . --noEmit')
  }
  if (stack.includes('Maven') && binary('mvn', base)) tools.push('mvn test', 'mvn compile')
  if (stack.includes('Gradle') && binary('gradle', base)) tools.push('gradle test', 'gradle build')
  if (stack.includes('Swift') && binary('swift', base)) tools.push('swift test', 'swift build')
  if (stack.includes('Flutter') && binary('flutter', base)) tools.push('flutter test', 'flutter analyze')
  if (stack.includes('Rust') && runnable('cargo')) {
    ctx.checks.push('cargo')
    tools.push('cargo check')
  }
  if (stack.includes('Go') && runnable('go')) {
    if (paths.some((p) => p.endsWith('_test.go'))) ctx.checks.push('go')
    tools.push('go build ./...')
  }
  if (
    paths.some((p) => /(?:^|\/)(?:test_.*|.*_test)\.py$/.test(p)) &&
    runnable('pytest') &&
    binary('pytest', base)
  )
    ctx.checks.push('pytest')
  if (
    paths.some((p) => /(?:^|\/)(?:test(?:\/.*|[-.].*)?|[^/]+[.-]test)\.[cm]?js$/i.test(p)) &&
    !['Orca', 'vitest', 'jest'].some((framework) => stack.includes(framework)) &&
    runnable('node')
  )
    ctx.checks.push('node')
  if (tools.length) ctx.tools = tools
}

// The host and Git must apply the same inclusive limit. Only the host sees
// the full list before resolving paths, including peers outside this window.
export const peerLimit = 9
export async function contextFor(
  s: Source,
  others: Source[],
  concurrent: number,
  goal = '',
  readOnly = false,
  signal?: AbortSignal
): Promise<Context> {
  const { root, choices, governor } = await findProject(s.path, goal, signal)
  checkCancelled(signal)
  const ctx: Context = {
    ...(root ? { root } : {}),
    ...(governor ? { governorVersion: governor } : {}),
    stack: [],
    hints: [],
    paths: [],
    checks: [],
    git: false,
    revision: '',
    dirty: [],
    overlap: [],
    concurrent,
    incomplete: false
  }
  if (choices) return { ...ctx, choices }
  const path = await directory(s.path, root)
  const gitRoot = await git(path, ['rev-parse', '--show-toplevel'], s.path, signal)
    .then((t) => t.trim())
    .catch(() => '')
  checkCancelled(signal)
  ctx.git = !!gitRoot && !relative(path, gitRoot)
  const dotGit = await lstat(join(path, '.git')).catch(() => null)
  if (!ctx.git && dotGit) ctx.incomplete = true
  let tracked
  if (gitRoot) {
    // Consume NUL-delimited Git output without buffering the whole listing.
    const decoder = new StringDecoder('utf8')
    const candidates = trackedSources(goal, !!governor, readOnly)
    let tail = ''
    try {
      await git(path, ['ls-files', '-z', '--', '.'], s.path, signal, (chunk) => {
        const batch = (tail + decoder.write(chunk)).split('\0')
        tail = batch.pop()!
        if (tail.length > 8192) throw Error('GIT_UNAVAILABLE')
        for (const name of batch) candidates.add(name)
      })
      if (tail + decoder.end()) throw Error('GIT_UNAVAILABLE')
      tracked = candidates.finish()
    } catch {
      checkCancelled(signal)
      tracked = { paths: [], limited: true }
    }
  } else if (dotGit) tracked = { paths: [], limited: true }
  checkCancelled(signal)
  const project = await inventory(path, tracked, signal)
  if (project.limited) {
    ctx.inventoryLimited = true
    ctx.incomplete = true
  }
  checkCancelled(signal)
  ctx.stack = project.stack
  const hints = project.hints.map((p) => scoped(root, p))
  const limit = readOnly ? 32 : 16
  const paths = goal
    ? rankedFiles(project.paths, goal, !!governor, readOnly)
        .map((p) => scoped(root, p))
        .filter((p) => !hints.includes(p))
    : []
  // Stop at the permitted count, not an arbitrary prefix of the ranking.
  const allowed = new Set(await allowedPaths(s.path, [...hints, ...paths], hints.length + limit, signal))
  ctx.hints = hints.filter((p) => allowed.has(p))
  ctx.paths = paths.filter((p) => allowed.has(p)).slice(0, limit)
  discoverChecks(s.path, path, project, ctx)
  if (ctx.git && !readOnly) {
    const otherPaths = others.filter(
      (x) => s.project && s.project === x.project && x.id !== s.id && x.path !== s.path
    )
    ctx.revision = await git(path, ['rev-parse', '--verify', 'HEAD'], s.path, signal)
      .then((t) => t.trim())
      .catch(() => '')
    try {
      const current = await dirty(path, s.path, signal)
      checkCancelled(signal)
      ctx.dirty = current.paths.map((p) => scoped(root, p))
      const stamps = await Promise.all(
        current.paths.map(async (name) => {
          const v = await lstat(join(path, name)).catch(() => null)
          return [name, v?.size, v?.mtimeMs, v?.ctimeMs]
        })
      )
      const branch = root
        ? await git(path, ['symbolic-ref', '--short', '-q', 'HEAD'], s.path, signal).catch(() => '')
        : ''
      ctx.dirtyStamp = createHash('sha256')
        .update(current.statusHash)
        .update(branch)
        .update(JSON.stringify(stamps))
        .digest('hex')
      ctx.incomplete ||= current.large || otherPaths.length > peerLimit
      const peer = await Promise.all(
        otherPaths.slice(0, peerLimit).map(async (a) => {
          try {
            const info = await dirty(await directory(a.path, root, signal), a.path, signal)
            if (info.large) ctx.incomplete = true
            return info.paths.map((p) => scoped(root, p))
          } catch {
            ctx.incomplete = true
            return []
          }
        })
      )
      ctx.overlap = [...new Set(peer.flat())].slice(0, 250)
    } catch {
      ctx.incomplete = true
    }
  }
  checkCancelled(signal)
  return ctx
}
export function canReadLocal(w: RecordValue): boolean {
  const p = str(w.path, 4096)
  return (
    (!w.hostId || w.hostId === 'local') && isAbsolute(p) && !/^[/\\]{2}/.test(p) && !!str(w.id, 2048)
  )
}
export async function localSource(w: RecordValue): Promise<Source> {
  if (!canReadLocal(w)) throw new Error('NOT_LOCAL')
  const id = str(w.id, 2048),
    path = str(w.path, 4096)
  const p = await realpath(path)
  if (p === dirname(p) || p === homedir() || !statSync(p).isDirectory()) throw new Error('NOT_PROJECT')
  return {
    id,
    path,
    label: str(w.name, 160) || basename(path),
    project: str(w.projectId) || null,
    branch: str(w.branch, 90),
    // New hosts supply a complete CLI selector. Legacy Git rows are unqualified.
    // Keep the original ID for host calls, workspace fingerprints and history.
    selector: /^(?:folder|identity|id):/.test(id) ? id : 'id:' + id
  }
}
export function launchArgs(s: Source, r: Route, prompt?: string) {
  return [
    'agent',
    'launch',
    '--worktree',
    s.selector,
    '--agent',
    r.agent,
    '--surface',
    'chat',
    ...(r.model ? ['--model', r.model] : []),
    ...(r.model && r.effort ? ['--effort', r.effort] : []),
    ...(prompt ? ['--prompt', prompt] : [])
  ]
}
export function receipt(reply: unknown) {
  const x = object(reply),
    launch = x.outcome ? x : object(x.launch),
    o = object(launch.outcome),
    handle = str(o.handle || x.agentTerminalHandle, 240)
  const candidate = str(
    o.orcaSessionId ||
      x.orcaSessionId ||
      (/^orca_session_id:/.test(handle)
        ? handle
        : o.kind === 'structured' && o.sessionId
          ? 'orca_session_id:' + o.sessionId
          : handle),
    240
  )
  const session = /^orca_session_id:[\w.-]{6,180}$/.test(candidate) ? candidate : ''
  return { session, handle, kind: str(o.kind, 30), prompt: str(object(launch.prompt).outcome, 60) }
}
export async function verify(s: Source, ctx: Context, check: Check, lang: Lang): Promise<Evidence[]> {
  if (ctx.choices?.length) throw Error('CHANGED')
  const cwd = await directory(s.path, ctx.root)
  const jobs: Promise<Evidence[]>[] = []
  if (ctx.git)
    jobs.push(
      (async () => {
        const flags = ['--check', '--no-ext-diff', '--no-textconv']
        try {
          await git(cwd, ['diff', ...flags, '--', '.'], s.path)
          await git(cwd, ['diff', '--cached', ...flags, '--', '.'], s.path)
          return [
            {
              name: checkNames.diff,
              ok: true,
              info: lang === 'ko' ? '추적 파일을 검사했습니다.' : 'Checked tracked files.'
            }
          ]
        } catch {
          return [
            {
              name: checkNames.diff,
              ok: false,
              info: lang === 'ko' ? '추적 파일의 diff 확인 필요' : 'Check tracked diffs.'
            }
          ]
        }
      })()
    )
  if (check !== 'diff')
    jobs.push(
      (async () => {
        if (!ctx.checks.includes(check))
          return [{ name: checkNames[check], ok: false, info: 'NO_LONGER_AVAILABLE' }]
        const { file, args } = command(check, s.path)
        try {
          const r = await runFile(file, args, cwd, 120000)
          if (
            r.code === 0 &&
            /^(node|npm|go|cargo|orca)$/.test(check) &&
            (/no tests (found|to run)|no test files|(?:ℹ|#) tests 0\b|0 passing\b/i.test(
              r.stdout + r.stderr
            ) ||
              (check === 'cargo' && !/\b[1-9]\d* passed/.test(r.stdout)))
          ) {
            return [{ name: checkNames[check], ok: false, info: 'NO_TESTS_FOUND' }]
          }
          return [
            {
              name: checkNames[check],
              ok: r.code === 0,
              info: r.code === 0 ? 'exit 0' : `exit ${r.code} · ${redact(r.stderr || r.stdout, 320)}`
            }
          ]
        } catch (e) {
          return [
            { name: checkNames[check], ok: false, info: e instanceof Error ? e.message : 'CHECK_FAILED' }
          ]
        }
      })()
    )
  return (await Promise.all(jobs)).flat()
}
export function fromWorkspaceList(x: unknown) {
  return list(object(x).workspaces).map(object).filter(canReadLocal)
}
