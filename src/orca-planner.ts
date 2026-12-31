import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inFolder, runFile } from './local.ts'
import type { ProcessResult } from './local.ts'
import { selectedLogin, verifyLogin } from './planner-runtime.ts'
import { responseWatch } from './planner-watch.ts'
import type { PlannerPhase } from './planner-watch.ts'
import { providerUsage } from './meter.ts'
import type { Usage } from './meter.ts'
import { list, object, safeModel } from './types.ts'
import type { Route, Source } from './types.ts'

export type PlannerPort = {
  file: string
  permit: (start: () => Promise<void>) => Promise<void>
  account: () => Promise<unknown>
  beforeSend: () => Promise<void>
  run?: typeof runFile
  sent?: () => void
  progress?: (phase: PlannerPhase) => void
  usage?: (value: Usage) => void
}

export function backgroundRequest(route: Route, prompt: string) {
  if (
    !route.account ||
    !safeModel(route.model) ||
    (route.effort && !/^(minimal|low|medium|high|xhigh|max)$/.test(route.effort))
  )
    throw Error('ACCOUNT_UNAVAILABLE')
  if (!prompt.trim() || prompt.includes('\0') || prompt.length > 48000) throw Error('BRIEF_TOO_LARGE')
  const model = ['--model', route.model]
  const effort = route.effort ? ['--effort', route.effort] : []
  switch (route.agent) {
    case 'codex':
      return {
        args: [
          'exec',
          '--ephemeral',
          '--ignore-user-config',
          '--skip-git-repo-check',
          '--sandbox',
          'read-only',
          '--web-search',
          'disabled',
          '--no-read-memories',
          '--no-subagents',
          '--json',
          ...model,
          ...effort,
          '-'
        ],
        input: prompt
      }
    case 'claude':
      return {
        args: [
          '--print',
          '--restricted',
          '--no-session-persistence',
          '--tools',
          '',
          '--strict-mcp-config',
          '--disable-slash-commands',
          '--setting-sources',
          '',
          '--max-turns',
          '1',
          '--output-format',
          'json',
          ...model,
          ...effort
        ],
        input: prompt
      }
    case 'antigravity': {
      const settings = {
        toolPermission: 'strict',
        allowNonWorkspaceAccess: false,
        disableSlashCommands: true,
        permissions: {
          allow: [],
          ask: [],
          deny: ['command', 'read_file', 'write_file', 'read_url', 'execute_url', 'mcp'].map(
            (v) => v + '(*)'
          )
        }
      }
      return {
        args: [
          '--mode',
          'plan',
          '--sandbox',
          '--no-server',
          '--disable-slash-commands',
          '--settings',
          JSON.stringify(settings),
          // Let the worker enforce one deadline. agy can exit successfully
          // with an empty or partial result when its print timer expires.
          '--print-timeout',
          '0s',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          ...model,
          ...effort
        ],
        input:
          JSON.stringify({
            event: 'user',
            message: { role: 'user', content: [{ type: 'text', text: prompt }] }
          }) + '\n'
      }
    }
    default:
      throw Error('ACCOUNT_UNAVAILABLE')
  }
}

// Read only a structured error envelope. User text, model replies and raw
// stderr are never availability signals.
function failureCode(data: string) {
  const last = data.trim().split(/\r?\n/).at(-1)
  if (!last) return
  let row
  try {
    row = object(JSON.parse(last))
  } catch {
    return
  }
  if (
    !['turn.failed', 'error'].includes(String(row.type)) &&
    row.event !== 'error' &&
    row.is_error !== true &&
    !row.error
  )
    return
  const err = object(row.error)
  const reason = String(err.code ?? err.type ?? err.status ?? row.code ?? row.status ?? '').toLowerCase()
  if (
    /^(?:429|rate_limit_exceeded|rate_limit_error|insufficient_quota|usage_limit_reached|resource_exhausted)$/.test(
      reason
    )
  )
    return 'PROVIDER_LIMIT'
  if (/^(?:401|authentication_error|invalid_api_key|unauthenticated|token_expired)$/.test(reason))
    return 'PROVIDER_AUTH'
  if (/^(?:50[0234]|overloaded_error|server_error|service_unavailable|unavailable)$/.test(reason))
    return 'PROVIDER_DOWN'
}
export function plannerAnswer(agent: string, r: ProcessResult) {
  if (r.cut) throw Error('UNCONFIRMED_ANSWER')
  const failure = failureCode(r.stdout)
  if (failure) throw Error(failure)
  if (r.code) throw Error('UNCONFIRMED_ANSWER')
  try {
    return finalMessage(agent, r)
  } catch (e) {
    if (e instanceof SyntaxError) throw Error('UNCONFIRMED_ANSWER')
    throw e
  }
}
function finalMessage(agent: string, r: ProcessResult) {
  const valid = (v: unknown) => {
    if (typeof v !== 'string' || !v.trim() || v.length > 16000) throw Error('UNCONFIRMED_ANSWER')
    return v.trim()
  }
  if (agent === 'claude') {
    const row = object(JSON.parse(r.stdout))
    if (
      row.type === 'result' &&
      row.subtype === 'success' &&
      row.is_error === false &&
      !row.error &&
      (row.stop_reason == null || ['end_turn', 'stop_sequence'].includes(String(row.stop_reason))) &&
      row.num_turns === 1 &&
      !list(row.permission_denials).length
    )
      return valid(row.result)
  } else {
    const events = r.stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => object(JSON.parse(line)))
    if (agent === 'codex') {
      const items = events.filter((x) => x.type === 'item.completed').map((x) => object(x.item))
      const messages = items.filter((x) => x.type === 'agent_message')
      if (
        events.at(-1)?.type === 'turn.completed' &&
        events.filter((x) => x.type === 'turn.completed').length === 1 &&
        !events.some((x) => x.type === 'turn.failed' || x.type === 'error' || x.error) &&
        !events.some(
          (x) => x.item && !['reasoning', 'agent_message'].includes(String(object(x.item).type))
        ) &&
        messages.length
      )
        return valid(messages.at(-1)?.text)
    } else if (agent === 'antigravity') {
      const results = events.filter((x) => x.event === 'result')
      const result = object(results[0]?.result)
      const finish = String(result.finished_reason ?? '')
        .toLowerCase()
        .replace(/[^a-z]/g, '')
      if (/timeout|timedout|timelimit|deadline/.test(finish)) throw Error('TIMEOUT')
      if (
        finish &&
        ![
          'done',
          'endturn',
          'turncomplete',
          'completed',
          'complete',
          'stop',
          'success',
          'finishreasonstop'
        ].includes(finish)
      )
        throw Error('UNCONFIRMED_ANSWER')
      if (
        results.length === 1 &&
        events.at(-1)?.event === 'result' &&
        result.status === 'SUCCESS' &&
        (result.num_turns == null || result.num_turns === 1) &&
        !result.error &&
        !events.some(
          (x) =>
            x.error ||
            x.is_error === true ||
            ['error', 'tool_call', 'tool_use', 'tool_result', 'permission_request'].includes(
              String(x.event)
            ) ||
            list(object(x.message).content).some((v) =>
              ['tool_use', 'tool_call', 'tool_result'].includes(String(object(v).type))
            )
        )
      )
        return valid(result.response)
    }
  }
  throw Error('UNCONFIRMED_ANSWER')
}

// Give code excerpts and high-effort requests enough time to finish. Account
// discovery and login checks have their own limits and never consume this time.
export function responseLimit(route: Route, prompt: string) {
  return /^(high|xhigh|max)$/.test(route.effort) || prompt.length >= 8000 ? 240000 : 120000
}

// No agent launch, chat, terminal, history lookup or session resume. Every
// request has an isolated cwd and pipe, and can reach the provider only once.
export async function askOrca(
  port: PlannerPort,
  s: Source,
  route: Route,
  prompt: string,
  signal?: AbortSignal
) {
  if (!port.file) throw Error('NO_RUNTIME')
  const request = backgroundRequest(route, prompt)
  const run = port.run ?? runFile
  const ensureActive = () => {
    if (signal?.aborted) throw Error('ABORTED')
  }
  ensureActive()
  const temporary = await realpath(tmpdir())
  if (inFolder(s.path, temporary)) throw Error('NO_RUNTIME')
  const cwd = await mkdtemp(join(temporary, 'governor-plan-'))
  try {
    let pending: Promise<ProcessResult> | undefined
    await port.permit(async () => {
      ensureActive()
      const identity = await port.account().catch((e) => {
        if (e instanceof Error && e.message === 'TIMEOUT') throw Error('PREFLIGHT_TIMEOUT')
        throw e
      })
      const login = await selectedLogin(s, route, identity)
      ensureActive()
      await verifyLogin(route.agent, login, (args, input, env) =>
        run(port.file, args, cwd, 10500, input, signal, env)
      ).catch((e) => {
        if (e instanceof Error && e.message === 'TIMEOUT') throw Error('ACCOUNT_UNAVAILABLE')
        if (e instanceof Error && e.message === 'START_FAILED') throw Error('NO_RUNTIME')
        throw e
      })
      ensureActive()
      await port.beforeSend()
      ensureActive()
      pending = run(
        port.file,
        request.args,
        cwd,
        responseLimit(route, prompt),
        request.input,
        signal,
        login.env,
        responseWatch(route.agent, port.progress)
      )
      port.sent?.()
      port.progress?.('waiting')
    })
    if (!pending) throw Error('ACCOUNT_UNAVAILABLE')
    const result = await pending
    const usage = providerUsage(route.agent, result)
    if (usage) port.usage?.(usage)
    ensureActive()
    const answer = plannerAnswer(route.agent, result)
    port.progress?.('validating')
    return answer
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
  }
}
