import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { specialEffort, active, initialBook, list, object, str, preferences } from './types.ts'
import { RetryOffers, requestDigest, retryCatalog, verifyRetry } from './recovery.ts'
import { Availability, askAvailable } from './availability.ts'
import { planningReview, verifyMaterial } from './material.ts'
import { canRun } from './allocation.ts'
import type { Preferences, Book, Mode, Provider, Source, RecordValue } from './types.ts'
import {
  cli,
  accountCall,
  contextFor,
  discover,
  fromWorkspaceList,
  localSource,
  peerLimit,
  verify,
  binary
} from './local.ts'
import { start, tick, stop, recover, unchanged, conflict } from './engine.ts'
import { groupKey, normalizeGroups, selection } from './accounts.ts'
import { LaunchGate, checkPolicy, hostBusy } from './gate.ts'
import { TaskShelves } from './tasks.ts'
import type { Port } from './engine.ts'
import { draft, prepare, localPlan, focusedAuto } from './planning.ts'
import { editPlan, factRequest, labelRequest, quickAnswer } from './quick.ts'
import { targetedCheck, applyCheck, renderReview } from './findings.ts'
import type { Recheck } from './findings.ts'
import { ranges } from './evidence.ts'
import { reviewFor, reviewTrace, plainAnswer, verifyLeads } from './review.ts'
import { plannerRoute, planningPolicy, canPlan, plannerKind, recheckRoute } from './router.ts'
import type { PlannerPhase } from './planner-watch.ts'
import { askOrca } from './orca-planner.ts'
import { PlannerJobs } from './planner-jobs.ts'
import { plannerFiles } from './planner-runtime.ts'
import type { Plan, Preview, Route } from './types.ts'
import { areaKey, executionActivity, topicFor, who } from './activity.ts'
import type { Activity } from './activity.ts'
import { period, reportData, reportPrompt, since } from './insights.ts'
import { missingSessions, workspaceView } from './meter.ts'
import { NextSteps, remainingChecks, repairTransition, hasReadOnlyScope } from './next.ts'
import type { Transition } from './next.ts'
import { Records } from './records.ts'
import { Journal } from './journal.ts'
import { detailKey, readSessionDetails } from './session-files.ts'
import type { SessionDetails } from './session-files.ts'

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
const availability = new Map<string, Availability>()
function plannerHealth(key: string) {
  let health = availability.get(key)
  if (!health) {
    health = new Availability()
    availability.set(key, health)
  }
  if (availability.size > 12) availability.delete(availability.keys().next().value!)
  return health
}
const advice = new Map<string, { key: string; until: number; plan: Plan }>()
const claims = new Map<
  string,
  { project: string; files: string[]; agent: string; member?: string; cost: number }
>()
const editing = new Set<string>()
const scans = new Map<string, AbortController>()
const projectOf = (s: Source) => s.project || fingerprint(s)
let timer: ReturnType<typeof setTimeout> | undefined
let alive = false
const plannerJobs = new PlannerJobs()
const retries = new RetryOffers()
let panelTasks: TaskShelves | undefined

export default function activate(orca: OrcaWorkerApi) {
  alive = true
  const journal = new Journal(orca.storage)
  const shelves = new TaskShelves(orca.storage)
  panelTasks = shelves
  const recaps = new Map<string, { digest: string; answer: string; route: string; id: string }>()
  const historyAllowed = () =>
    orca.grantedCapabilities.includes('history:read') && orca.host.has('agent.listSessions')
  const sessionList = async (s: Source) => {
    if (!historyAllowed()) throw Error('NO_HISTORY')
    await focused(fingerprint(s))
    return await orca.host
      .call(
        'agent.listSessions',
        { workspaceId: s.id, limit: 200 },
        { signal: AbortSignal.timeout(6000) }
      )
      .catch(() => {
        throw Error('NO_HISTORY')
      })
  }
  // Perform history lookups outside the checkpoint lock. If another job starts
  // before the host replies, defer the merge until the next explicit refresh.
  const measureSession = async (s: Source, signal?: AbortSignal) => {
    const key = fingerprint(s)
    const raw = await sessionList(s)
    if (locked.has(key)) return
    // Post-run collection reads host counters only. Provider files require a
    // visible Insights request and the existing per-workspace opt-in.
    let local: SessionDetails | undefined
    if (signal && !signal.aborted && (await consentFor(key))) {
      const scoped = missingSessions(raw, s.id, (await journal.read(key)).rows)
      if (scoped.sessions.length) local = await scan(s, signal, scoped)
    }
    if (locked.has(key) || signal?.aborted) return
    await guard(s, async () => {
      await focused(key)
      if (signal?.aborted || (local && !(await consentFor(key)))) return
      return journal.reconcile(key, s.id, raw, local)
    })
  }
  const steps = new NextSteps()
  const present = (b: Book) => {
    const checks = remainingChecks(b.run)
    return checks.length ? { ...b, remainingChecks: checks } : b
  }
  const records = new Records(orca.storage)
  const load = (s: Source, inspect = false) => records.read(recordKey(s), inspect)
  const gate = new LaunchGate()
  const groups = async (s: Source) => normalizeGroups(await orca.storage.get(groupKey(projectOf(s))))
  const checkConsent = async (s: Source, policy: Preferences) => {
    const keys = ['autoCheck', 'allowUltra', 'allowPersistent', 'planCode'] as const
    if (!keys.some((k) => policy[k])) return
    const saved = object(await orca.storage.get('prefs.' + fingerprint(s)))
    if (keys.some((k) => policy[k] && saved[k] !== true)) throw Error('REVIEW_REQUIRED')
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
  const heldByOthers = (s: Source) => [...claims].filter(([k]) => k !== fingerprint(s)).map(([, c]) => c)
  const getProviders = async (s: Source, fresh = false) => {
    const key = fingerprint(s)
    const hit = cache.get(key)
    const cached = !fresh && hit && hit.until > Date.now()
    const data = cached ? hit.data : await discover(s)
    if (!cached) {
      cache.set(key, { until: Date.now() + 90000, data })
      if (cache.size > 12) cache.delete(cache.keys().next().value!)
    }
    const others = heldByOthers(s)
    // A blocked switch should not crowd out a perfectly usable active login.
    // The gate repeats this check immediately before any real selection.
    const switching = selection(await groups(s))?.switching
    const host = switching ? await cli(s.path, ['agent', 'list'], 8000).catch(() => null) : undefined
    return data.map((a) =>
      a.accounts
        ? {
            ...a,
            unavailableForSwitch:
              others.some((c) => c.agent === a.id) || (!!switching && hostBusy(host, a.id)),
            accounts: a.accounts.map((row) => ({
              ...row,
              held: others.filter((c) => c.member === row.key).reduce((n, c) => n + c.cost, 0)
            }))
          }
        : a
    )
  }
  const report = async (s: Source, b: Book) => {
    const key = fingerprint(s)
    if (b.run && active(b.run.phase)) {
      const files = b.run.preview.tasks.flatMap((task) => task.files)
      if (b.run.phase === 'launching' && !claims.has(key)) {
        for (const other of claims.values())
          if (other.project === projectOf(s) && other.files.some((f) => files.includes(f)))
            throw new Error('BUSY')
      }
      const r = b.run.route
      claims.set(key, {
        project: projectOf(s),
        files,
        agent: r.agent,
        member: r.account?.key,
        cost: r.account?.estimate.cost || 0
      })
    } else claims.delete(key)
    try {
      await records.save(recordKey(s), b)
    } catch (e) {
      claims.delete(key)
      throw e
    }
    if (!alive) return
    const activity = b.run && executionActivity(b.run)
    if (activity) {
      await journal.remember(key, activity, b.run?.preview.plan.traceId)
      if (historyAllowed() && !active(b.run!.phase)) void measureSession(s).catch(() => {})
    }
    if (b.run && active(b.run.phase)) {
      if (!running.has(key)) {
        running.set(key, s)
        signal()
      }
      schedule()
    } else if (running.delete(key)) signal()
    orca.panels.post('governor.update', { workspace: key })
  }
  const concurrent = async (s: Source) => {
    const { agents } = await orca.host.call('agents.list', { workspaceId: s.id })
    return agents.filter((a) => a.state === 'working' || a.state === 'waiting' || a.state === 'blocked')
      .length
  }
  const port: Port = {
    providers: (s) => getProviders(s, true),
    verifyPolicy: async (s, p) => {
      checkPolicy(p.policy, await groups(s))
      await checkConsent(s, p.policy)
    },
    cleanSample: async (s, r) =>
      !heldByOthers(s).some((c) => c.agent === r.agent) &&
      !hostBusy(await cli(s.path, ['agent', 'list'], 8000), r.agent),
    permit: async (s, b, send) => {
      const run = b.run!,
        p = run.preview
      const others = () => heldByOthers(s).some((c) => c.agent === run.route.agent)
      await gate.withRoute(
        {
          account: (args) => accountCall(s, args),
          policies: () => groups(s),
          host: () => cli(s.path, ['agent', 'list'], 10000),
          refresh: () => getProviders(s, true),
          invalidate: () => cache.clear(),
          providerBusy: others,
          safe: async () => {
            await checkConsent(s, p.policy)
            if (port.cancelled(run.id) || editing.has(projectOf(s))) throw Error('IN_PROGRESS')
            const c = await port.context(s, p.plan.goal)
            if (c.concurrent || conflict(c, p)) throw Error('BUSY')
            if (run.launches === 0) {
              await verifyMaterial(s.path, p.plan.goal, c, p.plan.material)
              if (p.plan.followUp) {
                await focused(fingerprint(s))
                await verifyLeads(s.path, p.plan.followUp.leads)
              }
            }
            const saved = await load(s)
            if (
              run.launches === 0 &&
              (!saved.run || saved.run.id !== run.id) &&
              saved.preview?.key !== p.key
            )
              throw Error('CHANGED')
            if (
              !run.checkpoint ||
              !unchanged(c, s, run.checkpoint) ||
              (c.incomplete && !p.context.incomplete)
            )
              throw Error('CHANGED')
          },
          changed: async () => {
            run.switched = (run.switched || 0) + 1
            const text =
              (p.lang === 'ko' ? 'Orca 계정 전환 완료' : 'Orca account selected') +
              ' · ' +
              run.route.name +
              ' ' +
              run.route.account!.label
            run.events = [...run.events.slice(-19), { at: Date.now(), text }]
            await report(s, b)
          }
        },
        run.route,
        p.policy,
        async () => {
          if (
            specialEffort(run.route.effort) &&
            !canRun(run.route, await getProviders(s, true), p.policy, true)
          )
            throw Error('ACCOUNT_UNAVAILABLE')
          await checkConsent(s, p.policy)
          await send()
        }
      )
    },
    call: (s, args) => cli(s.path, args, args[1] === 'launch' ? 50000 : 10000),
    context: async (s, goal, readOnly, cancellation) => {
      const workspaces = await orca.host.call('workspace.list')
      const rows = fromWorkspaceList(workspaces)
      if (!rows.some((w) => w.id === s.id && w.path === s.path && str(w.branch, 90) === s.branch))
        throw new Error('FOCUS_CHANGED')
      const neighbors = readOnly
        ? []
        : rows.filter(
            (w) => s.project && w.id !== s.id && w.projectId === s.project && w.path !== s.path
          )
      const [busy, peers] = await Promise.all([
        concurrent(s),
        Promise.all(neighbors.slice(0, peerLimit).map((w) => localSource(w).catch(() => null)))
      ])
      const ctx = await contextFor(
        s,
        peers.filter((v) => v !== null),
        busy,
        goal,
        readOnly,
        cancellation
      )
      for (const [key, claim] of claims) {
        if (key !== fingerprint(s) && claim.project === projectOf(s))
          ctx.overlap = [...new Set([...ctx.overlap, ...claim.files])]
      }
      ctx.incomplete ||=
        (!!s.project && !readOnly && workspaces.truncated) ||
        neighbors.length > peerLimit ||
        peers.some((v) => v === null)
      return ctx
    },
    verify: async (s, ctx, p) => {
      await port.verifyPolicy?.(s, p)
      if (ctx.choices?.length || ctx.root !== p.context.root) throw Error('CHANGED')
      return verify(s, ctx, p.policy.check, p.lang)
    },
    cancelled: (id) => !alive || cancelled.has(id),
    save: report
  }
  const executionPort = async (s: Source, p?: Preview | null): Promise<Port> => ({
    ...port,
    experience: await journal.learn(fingerprint(s), p?.context?.root)
  })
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
            await tick(await executionPort(s, b.run.preview), s, b)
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
  function on(
    name: string,
    fn: (input: RecordValue, signal: AbortSignal, panel: string) => Promise<unknown>
  ) {
    orca.panels.handle(name, async (x, { signal, panel }) => {
      try {
        // Orca rejects nested undefined values (e.g. absent Ask health or quota).
        return { ok: true, data: asJson(await fn(object(x), signal, panel.id)) }
      } catch (e) {
        const code = e instanceof Error && /^[A-Z_]{2,56}$/.test(e.message) ? e.message : 'WORKER_ERROR'
        return { ok: false, code }
      }
    })
  }
  on('overview', async (data) => {
    const s = await focused()
    const key = fingerprint(s)
    const book = await load(s, true)
    if (book.run && active(book.run.phase) && !running.has(key) && !locked.has(key)) {
      // A restart must not restart a writer or a project command without user action.
      book.run.pause = true
      if (book.run.phase === 'checking' && book.run.recovery === 'checkpoint' && book.run.checkpoint) {
        book.run.phase = 'paused'
        book.run.status =
          book.run.preview.lang === 'ko'
            ? '완료한 단계가 저장됐어요. 다음 작업부터 이어서 실행하세요.'
            : 'Progress saved. Continue with the unsent step.'
      } else if (book.run.session && ['running', 'waiting'].includes(book.run.phase)) {
        book.run.phase = 'paused'
        book.run.branch ??= s.branch
        book.run.recovery = 'session'
        book.run.status =
          book.run.preview.lang === 'ko'
            ? '이전 대화에 다시 연결할 수 있어요.'
            : 'Reconnect to the existing conversation.'
      } else {
        book.run.phase = 'unknown'
        book.run.status =
          book.run.preview.lang === 'ko'
            ? '중단된 실행을 확인하세요.'
            : 'Check the interrupted operation.'
      }
      await report(s, book)
    }
    const context = await port.context(s, '')
    return {
      workspace: { label: s.label, branch: s.branch, id: key, contextId: s.id },
      context,
      book: present(book),
      groups: await groups(s),
      cli: !!binary('orca', s.path),
      providers:
        data.fast === true ? cache.get(key)?.data || [] : await getProviders(s, data.refresh === true)
    }
  })
  on('taskOpen', async (x) => {
    const key = str(x.workspace)
    if (!key) throw Error('FOCUS_CHANGED')
    const s = await focused(key)
    if (x.branch !== s.branch) throw Error('FOCUS_CHANGED')
    return shelves.open(key, s.branch)
  })
  on('taskSave', async (x) => {
    if (typeof x.workspace !== 'string' || typeof x.branch !== 'string') throw Error('FOCUS_CHANGED')
    // The lease is only minted by taskOpen for the focused worktree.
    // Store an in-flight edit under that lease even after focus has moved.
    return shelves.save(x.workspace, x.branch, x)
  })
  on('canContinue', async (x, _signal, panel) => {
    const key = str(x.workspace)
    if (!key) throw Error('FOCUS_CHANGED')
    const s = await focused(key)
    const b = await load(s, true)
    if (b.damage || (b.run && active(b.run.phase))) return false
    const owner = { key, panel, branch: s.branch }
    return x.details === true ? steps.restore(owner, b, x.token) : steps.canContinue(owner, b, x.token)
  })
  on('workspaceActivity', async (x) => {
    const key = str(x.workspace)
    if (!key) throw Error('FOCUS_CHANGED')
    const s = await focused(key)
    return { concurrent: await concurrent(s) }
  })
  on('catalog', async (x) => {
    const s = await focused(str(x.workspace))
    return getProviders(s, x.fresh === true)
  })
  on('book', async (x) => present(await load(await focused(str(x.workspace)), true)))
  on('repairBook', async (x) => {
    if (!str(x.workspace)) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const key = fingerprint(s)
      if (running.has(key) || claims.has(key)) throw Error('ALREADY_ACTIVE')
      await records.repair(recordKey(s), x.id, x.confirmed)
      steps.clear(key)
      advice.delete(key)
      retries.clear(key)
      orca.panels.post('governor.update', { workspace: key })
      return true
    })
  })
  const consentFor = async (key: string) => (await orca.storage.get(detailKey(key))) === true
  async function scan(s: Source, signal: AbortSignal, raw: unknown, start = 0) {
    const key = fingerprint(s)
    scans.get(key)?.abort()
    const ctrl = new AbortController()
    scans.set(key, ctrl)
    const abort = () => ctrl.abort()
    signal.addEventListener('abort', abort, { once: true })
    try {
      if (signal.aborted) throw Error('ABORTED')
      await focused(key)
      if (ctrl.signal.aborted || !(await consentFor(key))) throw Error('ABORTED')
      const details = await readSessionDetails(raw, s.id, s.path, ctrl.signal, undefined, start)
      if (ctrl.signal.aborted || !(await consentFor(key))) throw Error('ABORTED')
      await focused(key)
      return details
    } finally {
      signal.removeEventListener('abort', abort)
      if (scans.get(key) === ctrl) scans.delete(key)
    }
  }
  on('sessionDetails', async (x) => {
    if (!str(x.workspace)) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace)),
      key = fingerprint(s)
    if (typeof x.enabled !== 'boolean' || (x.enabled && x.consent !== true))
      throw Error('SESSION_CONSENT')
    const enable = x.enabled
    if (enable && !historyAllowed()) throw Error('NO_HISTORY')
    if (!enable) scans.get(key)?.abort()
    return guard(s, async () => {
      await focused(key)
      if (enable) await orca.storage.set(detailKey(key), true)
      else await orca.storage.delete(detailKey(key))
      return { enabled: enable }
    })
  })
  on('insights', async (x, signal) => {
    if (!str(x.workspace)) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace)),
      key = fingerprint(s)
    if (x.scope === 'workspace') {
      const start = since(period(x.days))
      let raw: unknown
      try {
        raw = await sessionList(s)
      } catch (e) {
        // Keep the opt-out available even when the host loses history access.
        if (!(e instanceof Error && e.message === 'NO_HISTORY') || !(await consentFor(key))) throw e
        await focused(key)
        return { scope: 'workspace', enabled: true, offset: 0, historyError: true }
      }
      const book = await journal.read(key)
      await focused(key)
      const details = (await consentFor(key)) ? await scan(s, signal, raw, start) : undefined
      const view = workspaceView(raw, s.id, book.rows, start, Date.now(), details)
      const offset = Number.isSafeInteger(x.offset)
        ? Math.max(0, Math.min(Number(x.offset), view.sessions.length))
        : 0
      return {
        ...view,
        total: view.sessions.length,
        sessions: view.sessions.slice(offset, offset + 12),
        offset,
        scope: 'workspace'
      }
    }
    const available = historyAllowed()
    let historyError = false
    if (
      available &&
      !locked.has(key) &&
      (await journal.read(key)).rows.some(
        (a) => a.stage === 'execute' && !a.usage?.total && a.outcome !== 'unconfirmed'
      )
    ) {
      try {
        await measureSession(s, x.scope === 'governor' ? signal : undefined)
      } catch {
        historyError = true
      }
    }
    await focused(key)
    return {
      ...(await journal.view(key, x)),
      available,
      historyError,
      enabled: available && (await consentFor(key)),
      scope: 'governor'
    }
  })
  on('annotate', async (x) => {
    if (!str(x.workspace)) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace))
    return guard(s, () => journal.annotate(fingerprint(s), x))
  })
  on('usage', async (x) => {
    const s = await focused(str(x.workspace))
    return cache.get(fingerprint(s))?.data || []
  })
  on('setGroups', async (x) => {
    if (!x.workspace) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace)),
      key = projectOf(s)
    if (editing.has(key)) throw Error('IN_PROGRESS')
    editing.add(key)
    try {
      return await guard(s, async () => {
        if ([...running.values()].some((w) => projectOf(w) === key)) throw Error('ALREADY_ACTIVE')
        const prev = await groups(s)
        const next = normalizeGroups(x.groups)
        if (next.revision !== prev.revision) throw Error('GROUP_CHANGED')
        const before = selection(prev),
          after = selection(next)
        if (after?.switching && !isDeepStrictEqual(after, before) && x.consent !== true)
          throw Error('SWITCH_CONSENT')
        const rows = (cache.get(fingerprint(s))?.data || []).flatMap((v) => v.accounts || [])
        for (const pool of next.pools) {
          const old = prev.pools.find((p) => p.id === pool.id)
          if (
            pool.members.some(
              (id) => !old?.members.includes(id) && !rows.some((r) => r.key === id && !r.duplicate)
            )
          )
            throw Error('INVALID_POOL')
        }
        next.revision = randomUUID()
        await orca.storage.set(groupKey(key), asJson(next))
        advice.clear()
        return next
      })
    } finally {
      editing.delete(key)
    }
  })
  on('draft', async (x, requestSignal, panel) =>
    plannerJobs.start({ panel, workspace: str(x.workspace) }, requestSignal, (signal) =>
      buildDraft(x, signal, panel)
    )
  )
  on('draftWait', async (x, requestSignal, panel) =>
    plannerJobs.wait({ panel, workspace: str(x.workspace) }, str(x.ticket, 64), requestSignal)
  )
  async function buildDraft(x: RecordValue, signal: AbortSignal, panel: string) {
    const s = await focused(str(x.workspace))
    if (!str(x.workspace) || (x.branch !== undefined && x.branch !== s.branch))
      throw new Error('FOCUS_CHANGED')
    const mode = str(x.mode) as Mode
    if (!['ask', 'enhance', 'plan', 'auto'].includes(mode)) throw new Error('INVALID_MODE')
    const lang = x.lang === 'ko' ? 'ko' : 'en'
    const analyze = mode === 'ask' && x.analysis === true
    const policy = preferences(x.policy)
    const needsWriter = mode === 'plan' || mode === 'auto'
    return guard(s, async () => {
      const b = await load(s)
      if (b.run && active(b.run.phase)) throw new Error('ALREADY_ACTIVE')
      const key = fingerprint(s)
      const owner = { key, panel, branch: s.branch }
      const intents = [x.next, x.repair, x.reviseFrom].filter((v) => v !== undefined)
      if (intents.length && (!needsWriter || intents.length !== 1 || x.retry !== undefined))
        throw Error('STALE_NEXT')
      let transition: Transition | undefined
      if (x.next !== undefined) transition = steps.select(owner, b, x.next, mode)
      if (x.repair !== undefined) {
        if (mode !== 'plan') throw Error('STALE_NEXT')
        transition = repairTransition(b, x.repair, lang)
      }
      if (x.reviseFrom !== undefined) {
        const prev = b.preview
        const updated = str(x.goal, 6001)
        if (
          mode !== 'plan' ||
          !prev?.plan.followUp ||
          (prev.branch !== undefined && prev.branch !== s.branch) ||
          prev.key !== x.reviseFrom ||
          !(updated === prev.plan.goal || updated.startsWith(prev.plan.goal + '\n'))
        )
          throw Error('STALE_NEXT')
        transition = {
          goal: updated,
          root: prev.context.root,
          direct: false,
          follow: {
            ...prev.plan.followUp,
            bounded: updated === prev.plan.goal ? prev.plan.followUp.bounded : undefined,
            readOnly:
              prev.plan.followUp.readOnly || hasReadOnlyScope(updated.slice(prev.plan.goal.length))
          }
        }
      }
      const goal =
        transition?.goal ||
        (analyze ? 'Analyze model usage, speed and verified results' : str(x.goal, 6001))
      if (goal.length < 2 || goal.length > 6000) throw Error('INVALID_GOAL')
      if (
        /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,}/i.test(
          goal
        )
      )
        throw Error('SECRET')
      if (mode === 'ask' && !analyze) steps.clear(key, panel)
      if (x.retry !== undefined && (mode !== 'ask' || analyze)) throw Error('STALE_RETRY')
      const retry = x.retry === undefined ? undefined : retries.take(key, panel, x.retry)
      if (!analyze) retries.clear(key)
      const canCheck =
        mode === 'ask' &&
        !analyze &&
        !retry &&
        policy.planner === 'auto' &&
        !!(factRequest(goal) || (policy.askCode && labelRequest(goal)))
      const checkingLabel =
        !!transition?.edit && (policy.planner === 'auto' || policy.planner === 'local')
      const [context, catalog, config, saved] = await Promise.all([
        port.context(s, goal, mode === 'ask', signal),
        // The panel just fetched the catalog. Use it for initial ranking in
        // Ask. The account gate checks live identity and quota before sending.
        canCheck || (!needsWriter && policy.planner === 'local')
          ? undefined
          : getProviders(s, (needsWriter && policy.planner !== 'local' && !checkingLabel) || !!retry),
        groups(s),
        orca.storage.get('prefs.' + key).then(object)
      ])
      // A plan is read-only. A busy workspace can still review the goal now
      // and explicitly start later, subject to fresh launch checks.
      if (mode === 'auto' && context.concurrent) throw Error('BUSY')
      if (transition) {
        if (transition.root !== context.root || context.choices?.length) throw Error('STALE_NEXT')
        await verifyLeads(s.path, transition.follow.leads, signal)
      }
      if ((x.groupRevision || '') !== config.revision) throw Error('GROUP_CHANGED')
      policy.groupRevision = config.revision
      const group = selection(config)
      if (group) policy.pool = group
      if (needsWriter) await checkConsent(s, policy)
      const allowCode = object(x.policy).askCode === true && saved.askCode !== false
      if (canCheck) {
        const found = await quickAnswer(s.path, goal, context, lang, allowCode, signal)
        if (found) {
          const { edit, answer } = found
          if (edit) {
            await verifyLeads(s.path, [edit.lead], signal)
            if (object(await orca.storage.get('prefs.' + key)).askCode === false)
              throw Error('REVIEW_REQUIRED')
          }
          await focused(key)
          checkPolicy(policy, await groups(s))
          if (signal.aborted) throw Error('ABORTED')
          const preview = prepare(
            { goal, mode, lang, policy, context, providers: [], source: s, stats: b.stats },
            { ...localPlan(goal, context, lang), answer, localCheck: true }
          )
          const review = { origin: 'workspace' as const, enabled: allowCode, files: [] }
          return {
            preview,
            trace: {
              ...reviewTrace(review),
              local: true,
              files: edit ? [edit.path + ':' + edit.lead.refs[0].line] : []
            },
            next: edit ? steps.offer(owner, preview, review, b, edit) : undefined
          }
        }
      }
      const providers = catalog ?? (policy.planner === 'local' ? [] : await getProviders(s))
      const localEdit = checkingLabel ? transition?.edit : undefined
      const direct =
        transition?.direct || (!transition && mode === 'auto' && focusedAuto(goal, context, policy))
      const health = plannerHealth(key)
      const learned = await journal.learn(key, context.root, health)
      const aggregate = analyze
        ? reportData((await journal.read(key)).rows, period(x.days), x.kind, x.role)
        : []
      if (analyze && !aggregate.length) throw Error('NO_INSIGHTS')
      const analysisPrompt = analyze ? reportPrompt(aggregate, lang) : ''
      const files =
        direct || localEdit
          ? new Map<string, string>()
          : await plannerFiles(s, providers, policy.planner, policy.blocked)
      const eligible = providers.filter((p) => files.has(p.id))
      const planningProviders = retry ? retryCatalog(eligible, retry.target) : eligible
      const planner = plannerRoute({
        health,
        follow: transition?.follow,
        goal,
        mode,
        lang,
        policy,
        providers: planningProviders,
        stats: b.stats,
        experience: learned
      })
      if (retry && (!planner || planner.remaining === null)) throw Error('STALE_RETRY')
      if (analyze && !planner) throw Error('NO_ANALYST')
      const digest = analyze
        ? createHash('sha256')
            .update(
              JSON.stringify([
                analysisPrompt,
                policy,
                planner?.agent,
                planner?.model,
                planner?.effort,
                planner?.account?.key
              ])
            )
            .digest('hex')
        : ''
      const cached = recaps.get(key)
      if (analyze && cached && cached.digest === digest) {
        await journal.reuse(key, cached.id)
        return { answer: cached.answer, route: cached.route, id: cached.id, cached: true }
      }
      const reading =
        mode === 'ask' && !analyze
          ? await reviewFor(s, context, goal, allowCode && !!planner, signal)
          : mode !== 'ask'
            ? {
                context,
                review: await planningReview(
                  s.path,
                  goal,
                  context,
                  !!planner && policy.planCode === true && saved.planCode === true,
                  signal
                )
              }
            : undefined
      if (mode !== 'ask' && policy.planCode && saved.planCode !== true) throw Error('REVIEW_REQUIRED')
      if (signal.aborted) throw Error('ABORTED')
      await focused(fingerprint(s))
      checkPolicy(policy, await groups(s))
      const params = {
        follow: transition?.follow,
        goal,
        mode,
        lang: lang as 'ko' | 'en',
        policy,
        source: s,
        context: analyze ? { ...context, choices: [] } : reading?.context || context,
        review: analyze ? { enabled: false, origin: 'workspace' as const, files: [] } : reading?.review,
        planningProviders,
        plannerHealth: health,
        providers,
        stats: b.stats,
        experience: learned
      }
      const memo = advice.get(key)
      // A preflight can change the sender. Cache the answer only under the
      // route that actually received it.
      const cacheKey = (recipient: typeof planner) =>
        JSON.stringify([
          lang,
          s.branch,
          str(x.task, 100),
          goal,
          policy,
          transition?.follow,
          recipient && [recipient.agent, recipient.account?.key, recipient.model, recipient.effort],
          context.root,
          context.choices,
          context.revision,
          context.inventoryLimited,
          context.dirtyStamp,
          reading?.review.material?.digest,
          context.dirty,
          context.stack,
          context.hints,
          context.checks,
          context.tools,
          context.paths
        ])
      const matching =
        mode !== 'ask' && memo && memo.key === cacheKey(planner) && memo.until > Date.now()
      const safe = async () => {
        if (!alive || signal.aborted) throw Error('ABORTED')
        if (
          !orca.grantedCapabilities.includes('agent:launch') ||
          !orca.grantedCapabilities.includes('agent:read')
        )
          throw Error('ACCESS')
        if (editing.has(projectOf(s))) throw Error('GROUP_CHANGED')
        await focused(key)
        checkPolicy(policy, await groups(s))
        if (reading?.review.enabled || retry) {
          const live = object(await orca.storage.get('prefs.' + key))
          if (retry && !isDeepStrictEqual(preferences(live), preferences(policy)))
            throw Error('STALE_RETRY')
          if (
            reading?.review.enabled &&
            (mode === 'ask' ? live.askCode === false : live.planCode !== true)
          )
            throw Error('REVIEW_REQUIRED')
        }
      }
      let attempted = false,
        switched = false,
        received = false
      type Attempt = { row?: Activity }
      const attempt: Attempt = {},
        second: Attempt = {}
      let preview: Preview | undefined
      let firstRoute: Route | undefined
      let firstDigest = ''
      const send = async (
        source: Source,
        route: Route,
        prompt: string,
        call: Attempt,
        check?: Recheck
      ) => {
        await safe()
        if (!route.account) throw Error('ACCOUNT_UNAVAILABLE')
        const account = route.account
        if (!check && mode === 'ask' && !analyze) {
          firstRoute = route
          firstDigest = requestDigest(prompt, policy)
          if (retry) verifyRetry(retry, route, firstDigest)
        }
        const progress = (phase: PlannerPhase) => {
          if (signal.aborted || !alive) return
          try {
            orca.panels.post(
              'governor.planner',
              {
                workspace: key,
                name: route.name,
                phase,
                checking: !!check,
                model: route.model,
                effort: route.effort
              },
              { panel }
            )
          } catch {
            // A closed panel cannot invalidate a send receipt or interrupt a stream callback.
          }
        }
        progress('preflight')
        attempted = true
        // Hold quota for other workspaces while Orca processes this request.
        // The login lease covers verification and spawning the bound process.
        claims.set(key, {
          project: projectOf(s),
          files: [],
          agent: route.agent,
          member: account.key,
          cost: account.estimate.cost
        })
        try {
          const reply = await askOrca(
            {
              file: files.get(route.agent) || '',
              progress,
              sent: () => {
                const id = randomUUID()
                call.row = {
                  id,
                  goal: check ? attempt.row!.id : transition?.follow.flow || retry?.goal || id,
                  ...(retry ? { attempt: 2 } : {}),
                  ...(check ? { verification: true } : {}),
                  at: Date.now(),
                  ms: 0,
                  stage: analyze ? 'insight' : mode,
                  topic: analyze ? 'insight' : topicFor(goal),
                  kind: analyze ? 'analysis' : plannerKind(goal, mode),
                  ...(mode === 'ask' && !check && reading?.review.evidence && reading.review.files.length
                    ? { reviewRequest: true as const }
                    : {}),
                  area: areaKey(params.context.root),
                  ...who(route),
                  outcome: 'failed'
                }
              },
              usage: (u) => {
                if (call.row) call.row.usage = u
              },
              account: () => accountCall(s, ['list', '--agent', route.agent]),
              permit: (send) =>
                gate.withRoute(
                  {
                    account: (args) => accountCall(s, args),
                    policies: () => groups(s),
                    host: () => cli(s.path, ['agent', 'list'], 8000, signal),
                    refresh: () => getProviders(s, true),
                    invalidate: () => cache.clear(),
                    providerBusy: () => heldByOthers(s).some((c) => c.agent === route.agent),
                    safe,
                    changed: async () => {
                      switched = true
                      advice.clear()
                    }
                  },
                  route,
                  planningPolicy(policy),
                  send
                ),
              beforeSend: async () => {
                const freshProviders = await getProviders(s, true)
                const liveProviders = retry ? retryCatalog(freshProviders, retry.target) : freshProviders
                if (check) {
                  const live = preferences(await orca.storage.get('prefs.' + key))
                  const original = preview?.plan.plannerRoute
                  const fresh = original && recheckRoute(original, liveProviders, policy, lang, health)
                  if (
                    live.strategy !== 'quality' ||
                    live.limit < 2 ||
                    live.planner !== policy.planner ||
                    live.reserve !== policy.reserve ||
                    live.askCode !== true ||
                    live.blocked.includes(route.agent) ||
                    !fresh ||
                    fresh.model !== route.model ||
                    fresh.effort !== route.effort ||
                    fresh.account?.key !== route.account?.key
                  )
                    throw Error('RECHECK_SKIPPED')
                }
                if (!canPlan(route, liveProviders, policy)) throw Error('ACCOUNT_CHANGED')
                await verifyMaterial(s.path, goal, context, reading?.review.material, signal)
                await reading?.review.verify?.(check?.extra)
                if (transition) await verifyLeads(s.path, transition.follow.leads, signal)
                await safe()
              }
            },
            source,
            route,
            analysisPrompt || prompt,
            signal
          )
          if (!check) received = true
          return reply
        } catch (e) {
          if (call.row && e instanceof Error) {
            if (e.message === 'TIMEOUT') call.row.outcome = 'timeout'
            else if (e.message === 'UNCONFIRMED_ANSWER') call.row.outcome = 'unconfirmed'
          }
          throw e
        } finally {
          if (call.row) call.row.ms = Math.max(0, Date.now() - call.row.at)
          claims.delete(key)
          cache.clear()
        }
      }
      try {
        preview = localEdit
          ? prepare(params, editPlan(localPlan(goal, context, lang), localEdit, lang))
          : direct
            ? prepare(params, localPlan(goal, context, lang))
            : matching
              ? prepare(params, memo.plan)
              : await draft(params, signal, async (source, selected, prompt) =>
                  askAvailable({
                    route: selected,
                    health,
                    sent: () => !!attempt.row,
                    switched: () => switched,
                    aborted: () => !alive || signal.aborted,
                    alternative:
                      analyze || retry
                        ? undefined
                        : async (first) => {
                            await safe()
                            const updated = await getProviders(s, true)
                            const eligible = updated.filter(
                              (a) =>
                                files.has(a.id) &&
                                (!reading?.review.files.length || a.id === first.agent)
                            )
                            return plannerRoute({ ...params, providers: eligible, health })
                          },
                    send: (route) => send(source, route, prompt, attempt)
                  })
                )
        const review = reading?.review
        const assessment = review?.assessment
        const original = preview.plan.plannerRoute
        if (
          mode === 'ask' &&
          !retry &&
          review?.evidence &&
          assessment &&
          attempt.row &&
          original &&
          review.enabled &&
          !signal.aborted &&
          !preview.plan.note
        ) {
          const check = targetedCheck(
            assessment,
            { files: review.files, evidence: review.evidence },
            policy,
            goal,
            lang
          )
          if (check) {
            try {
              await safe()
              const next = recheckRoute(original, await getProviders(s, true), policy, lang, health)
              if (next) {
                // No alternate login, provider, retry, or fallback for this pass.
                const reply = await send(s, next, check.prompt, second, check)
                if (signal.aborted) throw Error('ABORTED')
                if (second.row && applyCheck(assessment, check, reply)) {
                  second.row.outcome = 'answered'
                  preview.plan.answer = plainAnswer(renderReview(assessment, lang), lang)
                } else if (second.row) second.row.outcome = 'unconfirmed'
              }
            } catch (error) {
              if (
                signal.aborted ||
                !alive ||
                (error instanceof Error &&
                  ['FOCUS_CHANGED', 'GROUP_CHANGED', 'REVIEW_REQUIRED', 'ACCESS', 'ABORTED'].includes(
                    error.message
                  ))
              )
                throw error
              // An unresolved optional check leaves the first answer intact.
            } finally {
              if (second.row)
                review.recheck = {
                  range: ranges(check.extra),
                  model: second.row.model,
                  effort: second.row.effort
                }
            }
          }
        }
      } finally {
        if (attempt.row) {
          const row = attempt.row
          if (reading?.review.assessment) row.review = reading.review.assessment.stats
          if (signal.aborted) row.outcome = 'cancelled'
          else if (preview) {
            if (preview.plan.plannerRoute && !preview.plan.note) {
              row.outcome = 'answered'
              health.success(preview.plan.plannerRoute, row.ms)
            } else if (received && planner) health.fail(preview.plan.plannerRoute || planner, 'invalid')
            preview.plan.traceId = transition ? row.id : row.goal
            if (!retry && row.usage?.total && (!second.row || second.row.usage?.total))
              preview.plan.measuredTokens = row.usage.total + (second.row?.usage?.total || 0)
          }
          await journal.remember(key, row)
          if (second.row) {
            if (signal.aborted) second.row.outcome = 'cancelled'
            await journal.remember(key, second.row)
          }
        }
      }
      let p = preview
      if (signal.aborted) throw new Error('ABORTED')
      if (matching && !direct && !localEdit && p.plan.traceId) {
        await journal.reuse(key, p.plan.traceId)
        p = { ...p, plan: { ...p.plan, reused: true } }
      }
      if (analyze) {
        await focused(key)
        checkPolicy(policy, await groups(s))
        const route = [planner?.name, planner?.model, planner?.effort].filter(Boolean).join(' · ')
        const answer = p.plan.note || p.plan.answer || ''
        const id = attempt.row?.id || ''
        if (answer && attempt.row?.outcome === 'answered') {
          recaps.set(key, { digest, answer, route, id })
          if (recaps.size > 8) recaps.delete(recaps.keys().next().value!)
        }
        return { answer, route, id, refreshUsage: attempted }
      }
      // Only an actionable plan needs fresh writer routes before we return.
      // Ask and Enhance can display the reply while usage refreshes in the panel.
      if (mode !== 'ask' && reading?.review.enabled) {
        await safe()
        await verifyMaterial(s.path, goal, context, p.plan.material, signal)
      }
      if (attempted && needsWriter) {
        const latest = await getProviders(s, true)
        p = prepare({ ...params, providers: latest }, p.plan)
      }
      if (!matching && mode !== 'ask' && !p.plan.note && p.plan.plannerRoute) {
        advice.set(key, {
          key: cacheKey(p.plan.plannerRoute),
          until: Date.now() + 5 * 60000,
          plan: p.plan
        })
        if (advice.size > 8) advice.delete(advice.keys().next().value!)
      }
      if (signal.aborted) throw new Error('ABORTED')
      checkPolicy(policy, await groups(s))
      await focused(fingerprint(s))
      if (transition) await verifyLeads(s.path, transition.follow.leads, signal)
      if (!needsWriter) {
        const recovery =
          !retry &&
          firstRoute &&
          p.plan.note &&
          (attempt.row?.outcome === 'timeout' || attempt.row?.outcome === 'unconfirmed')
            ? retries.offer(
                key,
                panel,
                { digest: firstDigest, route: firstRoute, goal: attempt.row.id },
                {
                  ...params,
                  providers: planningProviders,
                  health
                }
              )
            : undefined
        return {
          preview: p,
          trace: reading && { ...reviewTrace(reading.review), retried: !!retry && !!attempt.row },
          refreshUsage: attempted,
          next:
            mode === 'ask' && reading && attempt.row?.outcome === 'answered'
              ? steps.offer(owner, p, reading.review, b)
              : undefined,
          recovery
        }
      }
      const live = attempted ? cache.get(key)?.data : undefined
      await port.verifyPolicy?.(s, p)
      b.preview = p
      await report(s, b)
      return { preview: p, providers: live }
    })
  }
  on('start', async (x) => {
    if (!orca.grantedCapabilities.includes('agent:launch')) throw new Error('ACCESS')
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const b = await load(s)
      if (b.preview?.plan.followUp?.readOnly && (x.reviewed !== true || x.scopeApproved !== true))
        throw Error('REVIEW_REQUIRED')
      if (b.preview?.plan.followUp && b.preview.key === x.key)
        await verifyLeads(s.path, b.preview.plan.followUp.leads)
      await start(await executionPort(s, b.preview), s, b, str(x.key, 100), x.reviewed === true)
      steps.clear(fingerprint(s))
      return present(b)
    })
  })
  on('recover', async (x) => {
    if (!orca.grantedCapabilities.includes('agent:launch')) throw Error('ACCESS')
    if (!x.workspace) throw Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const b = await load(s)
      if (!b.run || b.run.id !== x.run || b.run.launches !== x.launches) throw Error('STALE_PLAN')
      cancelled.delete(b.run.id)
      await recover(await executionPort(s, b.run.preview), s, b, b.run.id)
      return present(b)
    })
  })
  on('stop', async (x) => {
    const s = await focused(str(x.workspace)),
      b = await load(s)
    if (!b.run || b.run.id !== x.run || !active(b.run.phase)) throw new Error('STALE_PLAN')
    cancelled.add(b.run.id)
    if (!locked.has(fingerprint(s)))
      await guard(s, async () => {
        const current = await load(s)
        if (!current.run || current.run.id !== x.run || !active(current.run.phase)) return
        stop(current.run)
        await report(s, current)
        b.run = current.run
      })
    return b
  })
  on('clear', async (x) => {
    if (!str(x.workspace)) throw new Error('FOCUS_CHANGED')
    const s = await focused(str(x.workspace))
    return guard(s, async () => {
      const b = await load(s)
      if (b.run && active(b.run.phase)) throw new Error('ALREADY_ACTIVE')
      if (x.history === true) {
        await shelves.erase(fingerprint(s))
        scans.get(fingerprint(s))?.abort()
        steps.clear(fingerprint(s))
        availability.delete(fingerprint(s))
        retries.clear(fingerprint(s))
        advice.delete(fingerprint(s))
        recaps.delete(fingerprint(s))
        await journal.forget(fingerprint(s))
        await records.erase(recordKey(s))
        orca.panels.post('governor.update', { workspace: fingerprint(s) })
        return initialBook()
      }
      if (x.key !== undefined && b.preview?.key !== x.key) throw Error('STALE_PLAN')
      b.preview = null
      await report(s, b)
      return b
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
  panelTasks?.close()
  panelTasks = undefined
  plannerJobs.close()
  for (const scan of scans.values()) scan.abort()
  scans.clear()
  if (timer) clearTimeout(timer)
  timer = undefined
  cancelled.clear()
  running.clear()
  locked.clear()
  cache.clear()
  advice.clear()
  claims.clear()
  availability.clear()
  retries.clear()
  editing.clear()
}
