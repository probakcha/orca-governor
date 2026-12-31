import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { createHash } from 'node:crypto'
import { active, initialBook, list, object, str, preferences } from './types.ts'
import type { Book, Mode, Provider, Source, RecordValue } from './types.ts'
import {
  cli,
  cliPlanners,
  contextFor,
  discover,
  fromWorkspaceList,
  localSource,
  verify,
  binary
} from './local.ts'
import { start, tick, stop } from './engine.ts'
import type { Port } from './engine.ts'
import { draft, prepare } from './planning.ts'
import type { Plan } from './types.ts'

const fingerprint = (s: Source) =>
  createHash('sha256')
    .update(JSON.stringify([s.id, s.path]))
    .digest('hex')
    .slice(0, 32)
const recordKey = (s: Source) => 'project.' + fingerprint(s)
const asJson = (v: unknown) => JSON.parse(JSON.stringify(v)) as JsonValue
const running = new Map<string, Source>()
const cancelled = new Set<string>()
const locked = new Set<string>()
const cache = new Map<string, { until: number; data: Provider[] }>()
const advice = new Map<string, { key: string; until: number; plan: Plan }>()
const claims = new Map<string, { project: string; files: string[] }>()
let timer: ReturnType<typeof setTimeout> | undefined
let alive = false

export default function activate(orca: OrcaWorkerApi) {
  alive = true
  const load = async (s: Source): Promise<Book> => {
    const data = await orca.storage.get(recordKey(s))
    return data && Array.isArray(object(data).history) && Array.isArray(object(data).stats)
      ? (data as unknown as Book)
      : initialBook()
  }
  const signal = () => {
    void orca.host
      .call('statusBar.update', {
        id: 'activity',
        visible: running.size > 0,
        tone: 'accent',
        text: 'Governor · ' + running.size,
        tooltip: 'Governor · active goals'
      })
      .catch(() => {})
  }
  const all = async () => fromWorkspaceList(await orca.host.call('workspace.list'))
  const focused = async (expected?: string) => {
    const current = await orca.host.call('workspace.readContext')
    if (!current?.workspaceId) throw new Error('NO_WORKSPACE')
    const info = (await all()).find((w) => w.id === current.workspaceId)
    if (!info) throw new Error('NOT_LOCAL')
    const s = await localSource(info)
    if (expected && expected !== fingerprint(s)) throw new Error('FOCUS_CHANGED')
    return s
  }
  const getProviders = async (s: Source, fresh = false) => {
    const key = fingerprint(s)
    const hit = cache.get(key)
    if (!fresh && hit && hit.until > Date.now()) return hit.data
    const data = await discover(s)
    cache.set(key, { until: Date.now() + 90000, data })
    if (cache.size > 12) cache.delete(cache.keys().next().value!)
    return data
  }
  const report = async (s: Source, b: Book) => {
    const key = fingerprint(s)
    if (b.run && active(b.run.phase) && s.project) {
      const files = b.run.preview.tasks.flatMap((task) => task.files)
      if (b.run.phase === 'launching' && !claims.has(key)) {
        for (const other of claims.values())
          if (other.project === s.project && other.files.some((f) => files.includes(f)))
            throw new Error('BUSY')
      }
      claims.set(key, { project: s.project, files })
    } else claims.delete(key)
    try {
      await orca.storage.set(recordKey(s), asJson(b))
    } catch (e) {
      claims.delete(key)
      throw e
    }
    if (!alive) return
    if (b.run && active(b.run.phase)) {
      if (!running.has(key)) {
        running.set(key, s)
        signal()
      }
      schedule()
    } else if (running.delete(key)) signal()
    orca.panels.post('governor.update', { workspace: key })
  }
  const port: Port = {
    providers: (s) => getProviders(s, true),
    call: (s, args) => cli(s.path, args, args[1] === 'launch' ? 50000 : 10000),
    context: async (s, goal) => {
      const rows = await all()
      if (!rows.some((w) => w.id === s.id && w.path === s.path && str(w.branch, 90) === s.branch))
        throw new Error('FOCUS_CHANGED')
      const agents = await orca.host.call('agents.list', { workspaceId: s.id })
      const neighbors = rows.filter((w) => s.project && w.id !== s.id && w.projectId === s.project)
      const peers = await Promise.all(neighbors.slice(0, 9).map((w) => localSource(w).catch(() => null)))
      const busy = agents.agents.filter(
        (a) => a.state === 'working' || a.state === 'waiting' || a.state === 'blocked'
      ).length
      const ctx = await contextFor(
        s,
        peers.filter((v) => v !== null),
        busy,
        goal
      )
      for (const [key, claim] of claims) {
        if (key !== fingerprint(s) && claim.project === s.project)
          ctx.overlap = [...new Set([...ctx.overlap, ...claim.files])]
      }
      ctx.incomplete = ctx.incomplete || peers.some((v) => v === null)
      return ctx
    },
    verify: (s, ctx, p) => verify(s, ctx, p.policy.check, p.lang),
    cancelled: (id) => !alive || cancelled.has(id),
    save: report
  }
  function schedule() {
    if (!alive || timer || running.size === 0) return
    timer = setTimeout(() => {
      timer = undefined
      for (const [key, s] of running) {
        if (locked.has(key)) continue
        locked.add(key)
        void load(s)
          .then(async (b) => {
            if (!b.run || !active(b.run.phase)) {
              running.delete(key)
              signal()
              return
            }
            await tick(port, s, b)
          })
          .catch(() => {
            running.delete(key)
            claims.delete(key)
            signal()
            orca.log('Tracking stopped. Review the Governor panel before restarting.')
          })
          .finally(() => locked.delete(key))
      }
      schedule()
    }, 8500)
  }
  const guard = async (s: Source, fn: () => Promise<unknown>) => {
    const key = fingerprint(s)
    if (locked.has(key)) throw new Error('IN_PROGRESS')
    locked.add(key)
    try {
      return await fn()
    } finally {
      locked.delete(key)
    }
  }
  function on(name: string, fn: (input: RecordValue, signal: AbortSignal) => Promise<unknown>) {
    orca.panels.handle(name, async (x, { signal }) => {
      try {
        return { ok: true, data: await fn(object(x), signal) }
      } catch (e) {
        const code = e instanceof Error && /^[A-Z_]{2,56}$/.test(e.message) ? e.message : 'WORKER_ERROR'
        return { ok: false, code }
      }
    })
  }
  on('overview', async (data) => {
    const s = await focused()
    const key = fingerprint(s)
    const book = await load(s)
    if (book.run && active(book.run.phase) && !running.has(key) && !locked.has(key)) {
      // A restart must not restart a writer or a project command without user action.
      book.run.pause = true
      if (['checking', 'launching'].includes(book.run.phase)) {
        book.run.phase = 'unknown'
        book.run.status =
          book.run.preview.lang === 'ko'
            ? '중단된 실행을 확인하세요.'
            : 'Check the interrupted operation.'
      }
      await report(s, book)
    }
    const context = await port.context(s, '')
    const planners = cliPlanners(s)
    return {
      workspace: { label: s.label, branch: s.branch, id: key },
      context,
      book,
      planners,
      cli: !!binary('orca', s.path),
      providers:
        data.fast === true ? cache.get(key)?.data || [] : await getProviders(s, data.refresh === true)
    }
  })
  on('catalog', async (x) => {
    const s = await focused(str(x.workspace))
    return getProviders(s, x.fresh === true)
  })
  on('book', async (x) => load(await focused(str(x.workspace))))
  on('draft', async (x, signal) => {
    const s = await focused(str(x.workspace))
    if (!str(x.workspace)) throw new Error('FOCUS_CHANGED')
    const mode = str(x.mode) as Mode
    if (!['ask', 'enhance', 'plan', 'auto'].includes(mode)) throw new Error('INVALID_MODE')
    const lang = x.lang === 'ko' ? 'ko' : 'en'
    const goal = str(x.goal, 6001)
    if (goal.length < 2 || goal.length > 6000) throw new Error('INVALID_GOAL')
    if (
      /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,}/i.test(
        goal
      )
    )
      throw new Error('SECRET')
    const policy = preferences(x.policy)
    return guard(s, async () => {
      const b = await load(s)
      if (b.run && active(b.run.phase)) throw new Error('ALREADY_ACTIVE')
      const [context, providers] = await Promise.all([port.context(s, goal), getProviders(s)])
      const params = {
        goal,
        mode,
        lang: lang as 'ko' | 'en',
        policy,
        source: s,
        context,
        providers,
        planners: cliPlanners(s),
        stats: b.stats
      }
      const memo = advice.get(fingerprint(s))
      const cacheKey = JSON.stringify([
        lang,
        goal,
        policy,
        context.revision,
        context.dirty,
        context.stack,
        context.paths
      ])
      const p =
        mode !== 'ask' && memo && memo.key === cacheKey && memo.until > Date.now()
          ? prepare(params, memo.plan)
          : await draft(params, signal)
      if (signal.aborted) throw new Error('ABORTED')
      if (mode !== 'ask' && !p.plan.note) {
        advice.set(fingerprint(s), { key: cacheKey, until: Date.now() + 5 * 60000, plan: p.plan })
        if (advice.size > 8) advice.delete(advice.keys().next().value!)
      }
      if (mode === 'ask' || mode === 'enhance') return { preview: p }
      await focused(fingerprint(s))
      b.preview = p
      await report(s, b)
      return { preview: p }
    })
  })
  on('start', async (x) => {
    if (!orca.grantedCapabilities.includes('agent:launch')) throw new Error('ACCESS')
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const b = await load(s)
      await start(port, s, b, str(x.key, 100), x.reviewed === true)
      return b
    })
  })
  on('stop', async (x) => {
    const s = await focused(str(x.workspace)),
      b = await load(s)
    if (!b.run || b.run.id !== x.run || !active(b.run.phase)) throw new Error('STALE_PLAN')
    cancelled.add(b.run.id)
    if (!locked.has(fingerprint(s)))
      await guard(s, async () => {
        stop(b.run!)
        await report(s, b)
      })
    return b
  })
  on('clear', async (x) => {
    const s = await focused(str(x.workspace))
    if (!x.workspace) throw new Error('FOCUS_CHANGED')
    return guard(s, async () => {
      const b = await load(s)
      if (b.run && active(b.run.phase)) throw new Error('ALREADY_ACTIVE')
      if (x.history === true) {
        advice.delete(fingerprint(s))
        await orca.storage.delete(recordKey(s))
        orca.panels.post('governor.update', { workspace: fingerprint(s) })
      } else {
        b.preview = null
        await report(s, b)
      }
      return initialBook()
    })
  })
  on('recheck', async (x) => {
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const b = await load(s)
      if (!b.run || b.run.id !== x.run || !b.run.session || active(b.run.phase))
        throw new Error('STALE_PLAN')
      const read = object(await port.call(s, ['agent', 'read', b.run.session, '--limit', '30']))
      const answer = list(read.entries)
        .map(object)
        .filter((v) => v.role === 'assistant')
        .at(-1)
      return { state: str(read.state, 40), answer: str(answer?.text, 5000) }
    })
  })
  signal()
}
export function deactivate() {
  alive = false
  if (timer) clearTimeout(timer)
  timer = undefined
  cancelled.clear()
  running.clear()
  locked.clear()
  cache.clear()
  advice.clear()
  claims.clear()
}
