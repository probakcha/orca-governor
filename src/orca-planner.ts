import { launchArgs, receipt } from './local.ts'
import { list, object, say, str } from './types.ts'
import type { Lang, Mode, Route, Source } from './types.ts'

export type PlannerPort = {
  call: (args: string[], timeout: number, signal?: AbortSignal) => Promise<unknown>
  permit: (openAndSend: () => Promise<void>) => Promise<void>
  beforeSend: () => Promise<void>
}

const sameSession = (candidate: unknown, session: string) =>
  candidate === session || 'orca_session_id:' + candidate === session

// Only a successful, isolated turn in the chat we just opened can supply a plan.
// A later human message, a tool run, a shortened reply or a superseded turn
// invalidates the result. Never poll another tab for a plausible answer.
export function plannerAnswer(data: unknown, session: string, agent: string, prompt: string) {
  const read = object(data)
  const entries = list(read.entries).map(object)
  const users = entries.filter((v) => v.role === 'user')
  const last = entries.at(-1)
  if (
    !sameSession(read.orcaSessionId, session) ||
    read.kind !== 'chat' ||
    read.agent !== agent ||
    read.state !== 'done' ||
    read.limited ||
    entries.some((v) => v.kind !== 'message' || v.shortened || list(v.tools).length) ||
    users.length !== 1 ||
    users[0].text !== prompt ||
    last?.role !== 'assistant' ||
    typeof last.text !== 'string' ||
    last.text.length > 16000 ||
    !last.text.trim()
  )
    throw Error('UNCONFIRMED_ANSWER')
  return last.text.trim()
}

export async function askOrca(
  port: PlannerPort,
  s: Source,
  route: Route,
  prompt: string,
  mode: Mode,
  lang: Lang,
  signal?: AbortSignal
) {
  if (!route.account || !route.model) throw Error('ACCOUNT_UNAVAILABLE')
  // Include Windows argument quoting overhead. A partial brief is never sent.
  if (
    !prompt.trim() ||
    prompt.includes('\0') ||
    prompt.length + (prompt.match(/["\\]/g)?.length || 0) > 30000
  )
    throw Error('BRIEF_TOO_LARGE')
  const deadline = Date.now() + 96000
  const remaining = () => deadline - Date.now()
  const check = () => {
    if (signal?.aborted) throw Error('ABORTED')
    if (remaining() <= 0) throw Error('TIMEOUT')
  }
  const call = (args: string[], ms: number) => {
    check()
    return port.call(args, Math.min(remaining(), ms), signal)
  }
  let session = '',
    request = ''
  await port.permit(async () => {
    // No prompt on launch. Orca can fall back to a terminal even when chat is
    // requested. Never send planning data until the chat receipt is verified.
    const opened = receipt(await call(launchArgs(s, route), 30000))
    if (opened.kind !== 'structured' || !opened.session) throw Error('CHAT_UNAVAILABLE')
    session = opened.session
    // Empty background chats may have no open-place row until their first turn.
    // Confirm the provider from the session itself and require an empty history.
    const [shown, empty] = await Promise.all([
      call(['agent', 'show', session], 6000).then(object),
      call(['agent', 'read', session, '--limit', '1'], 6000).then(object)
    ])
    const places = list(shown.places).map(object)
    if (
      shown.kind !== 'chat' ||
      !sameSession(shown.orcaSessionId, session) ||
      empty.kind !== 'chat' ||
      !sameSession(empty.orcaSessionId, session) ||
      empty.agent !== route.agent ||
      !Array.isArray(empty.entries) ||
      empty.entries.length ||
      empty.limited ||
      places.some(
        (row) =>
          row.kind !== 'chat' ||
          row.agent !== route.agent ||
          row.worktreeId !== s.id ||
          (row.hostId && row.hostId !== 'local')
      )
    )
      throw Error('CHAT_UNAVAILABLE')
    const label =
      mode === 'ask'
        ? say(lang, '질문', 'Ask')
        : mode === 'enhance'
          ? say(lang, '프롬프트 향상', 'Enhance')
          : say(lang, '계획', 'Plan')
    await call(['chat', 'rename', '--session', session, '--name', 'Governor · ' + label], 3500).catch(
      () => {}
    )
    await port.beforeSend()
    check()
    if (remaining() < 12000) throw Error('TIMEOUT')
    const sent = object(await call(['agent', 'send', session, '--text', prompt], 15000))
    const ack = object(sent.receipt)
    request = str(ack.requestId, 200)
    if (
      sent.status !== 'accepted' ||
      ack.kind !== 'chat' ||
      !sameSession(ack.orcaSessionId, session) ||
      !/^[a-z0-9][\w.-]{5,180}$/i.test(request)
    )
      throw Error('SEND_UNCONFIRMED')
  })
  check()
  const seconds = Math.min(80, Math.max(1, Math.floor((remaining() - 5000) / 1000)))
  const result = object(
    await call(['agent', 'wait', request, '--timeout', String(seconds)], (seconds + 3) * 1000)
  )
  if (result.status === 'timed_out') throw Error('TIMEOUT')
  if (
    result.status !== 'done' ||
    result.outcome !== 'success' ||
    result.turn !== 'own' ||
    result.requestId !== request ||
    !sameSession(result.orcaSessionId, session)
  )
    throw Error('UNCONFIRMED_ANSWER')
  const data = await call(['agent', 'read', session, '--limit', '20'], 9000)
  check()
  return plannerAnswer(data, session, route.agent, prompt)
}
