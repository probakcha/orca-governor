import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inFolder, runFile } from './local.ts'
import type { ProcessResult } from './local.ts'
import { selectedLogin, verifyLogin } from './planner-runtime.ts'
import { list, object, safeModel } from './types.ts'
import type { Route, Source } from './types.ts'

export type PlannerPort = {
  file: string
  permit: (start: () => Promise<void>) => Promise<void>
  account: () => Promise<unknown>
  beforeSend: () => Promise<void>
  run?: typeof runFile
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
          deny: [
            'command',
            'read_file',
            'write_file',
            'read_url',
            'execute_url',
            'unsandboxed',
            'mcp'
          ].map((v) => v + '(*)')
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
          '--print-timeout',
          '75s',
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

export function plannerAnswer(agent: string, r: ProcessResult) {
  if (r.code || r.cut) throw Error('UNCONFIRMED_ANSWER')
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
      if (
        results.length === 1 &&
        result.status === 'SUCCESS' &&
        !result.error &&
        !events.some((x) =>
          ['error', 'tool_call', 'tool_use', 'tool_result', 'permission_request'].includes(
            String(x.event)
          )
        )
      )
        return valid(result.response)
    }
  }
  throw Error('UNCONFIRMED_ANSWER')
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
  const deadline = Date.now() + 96000
  const budget = (max: number) => {
    if (signal?.aborted) throw Error('ABORTED')
    const left = deadline - Date.now()
    if (left <= 0) throw Error('TIMEOUT')
    return Math.min(left, max)
  }
  budget(1)
  const temporary = await realpath(tmpdir())
  if (inFolder(s.path, temporary)) throw Error('NO_RUNTIME')
  const cwd = await mkdtemp(join(temporary, 'governor-plan-'))
  try {
    let pending: Promise<ProcessResult> | undefined
    await port.permit(async () => {
      const login = await selectedLogin(s, route, await port.account())
      await verifyLogin(route.agent, login, (args, input, env) =>
        run(port.file, args, cwd, budget(10500), input, signal, env)
      )
      await port.beforeSend()
      const ms = budget(80000)
      if (ms < 8000) throw Error('TIMEOUT')
      pending = run(port.file, request.args, cwd, ms, request.input, signal, login.env)
    })
    if (!pending) throw Error('ACCOUNT_UNAVAILABLE')
    const result = await pending
    budget(1)
    return plannerAnswer(route.agent, result)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
  }
}
