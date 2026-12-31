import { randomUUID } from 'node:crypto'

type Owner = { panel: string; workspace: string }
type Outcome = { value: unknown } | { failure: unknown }
type Job = {
  owner: Owner
  controller: AbortController
  outcome: Promise<Outcome>
  waiting: boolean
  orphan?: ReturnType<typeof setTimeout>
}

// Orca limits each panel request to 120 seconds. A long review gets one
// provider invocation and a series of short waits owned by the original panel.
// Only the opaque ticket crosses the bridge between waits. Nothing is persisted.
export class PlannerJobs {
  private jobs = new Map<string, Job>()
  private waitMs: number
  private orphanMs: number

  constructor(waitMs = 20000, orphanMs = 15000) {
    this.waitMs = waitMs
    this.orphanMs = orphanMs
  }

  async start(owner: Owner, signal: AbortSignal, run: (signal: AbortSignal) => Promise<unknown>) {
    if (signal.aborted) throw Error('ABORTED')
    if (!owner.panel || !owner.workspace) throw Error('FOCUS_CHANGED')
    for (const job of this.jobs.values()) {
      if (job.owner.workspace === owner.workspace) throw Error('IN_PROGRESS')
    }
    const ticket = randomUUID()
    const controller = new AbortController()
    const outcome = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) throw Error('ABORTED')
        return run(controller.signal)
      })
      .then(
        (value) => ({ value }),
        (failure) => ({ failure })
      )
    this.jobs.set(ticket, { owner, controller, outcome, waiting: false })
    return this.wait(owner, ticket, signal)
  }

  async wait(owner: Owner, ticket: string, signal: AbortSignal) {
    const job = this.jobs.get(ticket)
    if (!job || job.owner.panel !== owner.panel || job.owner.workspace !== owner.workspace)
      throw Error('PLANNER_EXPIRED')
    if (job.waiting) throw Error('IN_PROGRESS')
    job.waiting = true
    clearTimeout(job.orphan)
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => job.controller.abort()
    let interrupt: () => void
    const pause = new Promise<null>((resolve) => {
      interrupt = () => resolve(null)
      timer = setTimeout(interrupt, this.waitMs)
    })
    try {
      signal.addEventListener('abort', cancel, { once: true })
      job.controller.signal.addEventListener('abort', interrupt!, { once: true })
      if (signal.aborted) cancel()
      const result = await Promise.race([job.outcome, pause])
      if (job.controller.signal.aborted) throw Error('ABORTED')
      if (result === null) {
        // Covers a closed panel or a lost reply in the gap between two waits.
        job.orphan = setTimeout(() => {
          this.jobs.delete(ticket)
          cancel()
        }, this.orphanMs)
        job.waiting = false
        return { pending: ticket }
      }
      if ('failure' in result) throw result.failure
      return result.value
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      job.controller.signal.removeEventListener('abort', interrupt!)
      if (job.waiting) this.jobs.delete(ticket)
    }
  }

  close() {
    for (const job of this.jobs.values()) {
      clearTimeout(job.orphan)
      job.controller.abort()
    }
    this.jobs.clear()
  }
}
