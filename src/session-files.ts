import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join, basename, dirname, resolve, relative, sep, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { SessionReader, validSessionId } from './session-metadata.ts'
import type { Dispatch, FileFacts, ModelSlice } from './session-metadata.ts'
import { list, object, str } from './types.ts'

export type LocalDetail = {
  dispatch?: Dispatch
  parts: ModelSlice[]
  changes: number
  source: 'provider'
  lastRoute: string
  tokens: number | null
  partial: boolean
}
export type SessionDetails = { entries: Map<string, LocalDetail>; limited: boolean }
export type SessionRef = {
  id: string
  agent: string
  first: number
  last: number
  tokens: number | null
  dates: number[]
}
export type LocalRoots = { home: string; app: string }
const byte = 1024 * 1024
const maxFile = 64 * byte,
  maxLine = 2 * byte,
  maxRead = 112 * byte
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const rollout = new RegExp('^rollout-[0-9T:.Z-]+-(' + uuid + ')(?:_' + uuid + ')?\\.jsonl$', 'i')
const providerIds = ['codex', 'claude', 'antigravity']
export const localKey = (agent: string, id: string) => agent + '|' + id
export const detailKey = (key: string) => 'session-details.1.' + key

// The caller supplies host metadata, never a panel-selected path, id or root.
function references(raw: unknown, workspace: string): SessionRef[] {
  const found = new Map<string, SessionRef>()
  for (const item of list(object(raw).sessions).slice(0, 200)) {
    const r = object(item)
    const agent = str(r.agent),
      id = str(r.sessionId)
    if (
      !workspace ||
      r.workspaceId !== workspace ||
      r.hostId !== 'local' ||
      !providerIds.includes(agent) ||
      !validSessionId(id)
    )
      continue
    const first = typeof r.createdAt === 'number' ? r.createdAt : 0,
      last = typeof r.updatedAt === 'number' ? r.updatedAt : 0
    if (
      !Number.isSafeInteger(last) ||
      last <= 0 ||
      last > Date.now() + 5000 ||
      !Number.isSafeInteger(first) ||
      first < 0 ||
      first > last
    )
      continue
    const key = localKey(agent, id)
    const prior = found.get(key)
    if (prior) {
      if (first) prior.first = prior.first ? Math.min(prior.first, first) : first
      prior.last = Math.max(prior.last, last)
      prior.dates.push(first, last)
      if (
        Number.isSafeInteger(r.totalTokens) &&
        Number(r.totalTokens) > 0 &&
        Number(r.totalTokens) <= 1e12
      )
        prior.tokens = Math.max(prior.tokens || 0, Number(r.totalTokens))
      continue
    }
    found.set(key, {
      id,
      agent,
      first,
      last,
      dates: [first, last],
      tokens:
        Number.isSafeInteger(r.totalTokens) && Number(r.totalTokens) > 0 && Number(r.totalTokens) <= 1e12
          ? Number(r.totalTokens)
          : null
    })
  }
  return [...found.values()].sort((a, b) => b.last - a.last)
}

function systemRoots(): LocalRoots {
  const home = homedir()
  const userData =
    process.platform === 'win32'
      ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || join(home, '.config')
  return { home, app: join(userData, 'orca') }
}
const norm = (s: string) => (process.platform === 'win32' ? resolve(s).toLowerCase() : resolve(s))
const within = (base: string, file: string) => {
  const r = relative(base, file)
  return !!r && r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r)
}
function safeBase(root: string) {
  return isAbsolute(root) && !root.startsWith('\\\\') && !root.startsWith('//') && dirname(root) !== root
}
function dates(ms: number) {
  if (!ms || ms > 8640000000000000) return []
  return [ms, ms - 86400000, ms + 86400000].map((t) =>
    new Date(t).toISOString().slice(0, 10).replaceAll('-', sep)
  )
}
type Budget = { bytes: number; until: number; limited: boolean; signal?: AbortSignal }
function stop(b: Budget) {
  if (b.bytes <= 0 || b.signal?.aborted || Date.now() >= b.until) b.limited = true
  return !!b.signal?.aborted || b.bytes <= 0 || Date.now() >= b.until
}

// Reject junctions, symlink components, hardlinked files and escapes. Read a
// bounded snapshot from one open regular file. A live log can grow during it.
async function checked(root: string, path: string, folder: boolean) {
  if (!safeBase(root) || !within(root, path) || norm(await realpath(path)) !== norm(path)) return
  const info = await lstat(path)
  if (info.isSymbolicLink() || (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1))
    return
  return info
}
async function parseFile(
  path: string,
  base: string,
  ref: SessionRef,
  workspace: string,
  budget: Budget
) {
  if (stop(budget)) return
  const before = await checked(base, path, false)
  if (!before || !before.size) return
  if (before.size > maxFile || before.size > budget.bytes) {
    budget.limited = true
    return
  }
  const f = await open(path, 'r')
  try {
    const after = await f.stat()
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.nlink !== 1 ||
      after.size < before.size ||
      norm(await realpath(path)) !== norm(path)
    )
      return
    budget.bytes -= before.size
    const reader = new SessionReader(ref.agent, ref.id, workspace)
    const buffer = Buffer.allocUnsafe(128 * 1024)
    let pending = Buffer.alloc(0),
      offset = 0,
      skipping = false
    while (offset < before.size) {
      if (budget.signal?.aborted || Date.now() >= budget.until) {
        budget.limited = true
        return
      }
      const { bytesRead } = await f.read(
        buffer,
        0,
        Math.min(buffer.length, before.size - offset),
        offset
      )
      if (!bytesRead) return
      offset += bytesRead
      const chunk = buffer.subarray(0, bytesRead)
      let start = 0
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const piece = chunk.subarray(start, end === -1 ? undefined : end)
        if (!skipping && piece.length + pending.length > maxLine) {
          skipping = true
          pending = Buffer.alloc(0)
          reader.incomplete()
        }
        if (!skipping) {
          if (end === -1) pending = Buffer.concat([pending, piece])
          else {
            reader.accept((pending.length ? Buffer.concat([pending, piece]) : piece).toString('utf8'))
            pending = Buffer.alloc(0)
          }
        }
        if (end === -1) break
        skipping = false
        start = end + 1
      }
    }
    if (!skipping && pending.length) reader.accept(pending.toString('utf8'))
    const final = await f.stat()
    if (final.size !== before.size || final.mtimeMs !== before.mtimeMs) reader.incomplete()
    const facts = reader.finish()
    // Antigravity lacks cwd in planner events. Require both the scoped UUID
    // in the provider-owned brain directory and matching activity time.
    if (
      ref.agent === 'antigravity' &&
      (!facts?.first ||
        facts.first > ref.last + 300000 ||
        (ref.first && facts.first < ref.first - 300000))
    )
      return
    return facts
  } finally {
    await f.close()
  }
}

class Discovery {
  private dirs = new Map<string, Promise<string[]>>()
  private roots: LocalRoots
  private budget: Budget
  constructor(roots: LocalRoots, budget: Budget) {
    this.roots = roots
    this.budget = budget
  }
  private names(base: string, dir: string, folders = false) {
    if (stop(this.budget)) return Promise.resolve([])
    let read = this.dirs.get(dir)
    if (!read) {
      read = (async () => {
        if (!(await checked(base, dir, true))) return []
        const nodes = await readdir(dir, { withFileTypes: true })
        if (nodes.length > 8000) {
          this.budget.limited = true
          return []
        }
        return nodes
          .filter((d) =>
            folders
              ? d.isDirectory() && (validSessionId(d.name) || /^[0-9a-f]{32}$/i.test(d.name))
              : d.isFile()
          )
          .map((d) => d.name)
      })().catch(() => [])
      this.dirs.set(dir, read)
    }
    return read
  }
  async find(r: SessionRef, cwd: string) {
    const { home, app } = this.roots
    const out: { path: string; base: string }[] = []
    const add = (base: string, ...pieces: string[]) => out.push({ base, path: join(base, ...pieces) })
    if (r.agent === 'codex') {
      for (const day of new Set(r.dates.slice(0, 24).flatMap(dates))) {
        const dir = join(home, '.codex', 'sessions', day)
        for (const name of await this.names(home, dir)) {
          if (rollout.exec(name)?.[1] === r.id) add(home, '.codex', 'sessions', day, name)
        }
      }
    } else if (r.agent === 'claude') {
      const bucket = cwd.replace(/[^a-zA-Z0-9]/g, '-')
      if (bucket.length > 245) return out
      add(home, '.claude', 'projects', bucket, r.id + '.jsonl')
      for (const profile of (await this.names(app, join(app, 'claude-profiles'), true)).slice(0, 24))
        add(app, 'claude-profiles', profile, 'home', 'projects', bucket, r.id + '.jsonl')
    } else {
      const segments = ['brain', r.id, '.system_generated', 'logs', 'transcript_full.jsonl']
      add(home, '.gemini', 'antigravity-cli', ...segments)
      for (const slot of (await this.names(app, join(app, 'agy-sessions'), true)).slice(0, 48))
        add(app, 'agy-sessions', slot, ...segments)
    }
    return out
  }
  async files(r: SessionRef, cwd: string) {
    const candidates = await this.find(r, cwd)
    const facts: FileFacts[] = []
    for (const c of candidates) {
      if (stop(this.budget)) break
      let file = c.path
      if (
        r.agent === 'antigravity' &&
        basename(file) === 'transcript_full.jsonl' &&
        !(await lstat(file).catch(() => null))
      )
        file = join(dirname(file), 'transcript.jsonl')
      const part = await parseFile(file, c.base, r, cwd, this.budget).catch(() => undefined)
      if (part) facts.push(part)
      if (facts.length > 12) {
        this.budget.limited = true
        return []
      }
    }
    return facts
  }
}

// Multiple host rows can refer to the same provider ID. Only join files
// whose identities match. For rotated rollouts the next segment must begin
// exactly at the preceding token counter. Never add snapshots to deltas.
export function combineSegments(ref: SessionRef, files: FileFacts[]): LocalDetail | undefined {
  if (!files.length) return
  if (files.length > 1 && ref.agent !== 'codex') return
  const ordered = files.slice().sort((a, b) => a.first - b.first)
  const parts = new Map<string, ModelSlice>()
  let partial = false,
    previous: FileFacts | undefined,
    changes = 0,
    total = 0
  for (const f of ordered) {
    if (!f.parts.length) return
    if (f.partial || !f.total) partial = true
    if (!previous && f.initial > 0) partial = true
    if (previous) {
      if (
        !previous.last ||
        !f.first ||
        previous.last > f.first ||
        previous.counter == null ||
        f.initial !== previous.counter
      )
        partial = true
      if (previous.lastRoute !== f.parts[0].model + '|' + f.parts[0].effort) changes++
    }
    changes += f.changes
    total += f.total || 0
    for (const slice of f.parts) {
      const id = slice.model + '|' + slice.effort
      const item = parts.get(id) || { ...slice, tokens: null, segments: 0 }
      item.segments += slice.segments
      if (previous?.lastRoute === id && slice === f.parts[0]) item.segments--
      if (slice.tokens) item.tokens = (item.tokens || 0) + slice.tokens
      parts.set(id, item)
    }
    previous = f
  }
  if (!previous || parts.size > 40) return
  if (ref.agent === 'codex' && ref.tokens && total < ref.tokens) partial = true
  if (partial) for (const p of parts.values()) p.tokens = null
  return {
    source: 'provider',
    ...(!partial && files.length === 1 && previous.dispatch ? { dispatch: previous.dispatch } : {}),
    parts: [...parts.values()],
    changes,
    lastRoute: previous.lastRoute,
    tokens: !partial && total > 0 ? total : null,
    partial
  }
}

export async function readSessionDetails(
  raw: unknown,
  workspace: string,
  cwd: string,
  signal?: AbortSignal,
  roots = systemRoots(),
  since = 0
): Promise<SessionDetails> {
  // Apply the date filter after merging duplicate rows. Older rollouts of a
  // selected session can still be needed for its lifetime token total.
  const refs = references(raw, workspace).filter((r) => r.last >= since)
  const budget: Budget = { bytes: maxRead, until: Date.now() + 6500, limited: false, signal }
  const discovery = new Discovery(roots, budget)
  const entries = new Map<string, LocalDetail>()
  if (!safeBase(cwd) || !workspace || signal?.aborted) return { entries: new Map(), limited: false }
  for (const r of refs) {
    if (stop(budget)) break
    const found = await discovery.files(r, cwd)
    const detail = combineSegments(r, found)
    if (detail) entries.set(localKey(r.agent, r.id), detail)
  }
  if (signal?.aborted) return { entries: new Map(), limited: false }
  return { entries, limited: budget.limited }
}
