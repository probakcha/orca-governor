import { StringDecoder } from 'node:string_decoder'
import type { ProcessWatch } from './local.ts'
import { list, object } from './types.ts'

export type PlannerPhase = 'preflight' | 'waiting' | 'receiving' | 'extended' | 'validating'

// Recognize provider envelopes only. Never send raw output, reasoning, progress
// text, login data or the prompt to the panel. Init and heartbeat traffic
// cannot keep a stalled planner alive.
export function responseWatch(
  agent: string,
  progress?: (phase: PlannerPhase) => void,
  now = Date.now
): ProcessWatch {
  const decoder = new StringDecoder('utf8')
  let tail = ''
  let lastText = ''
  let lastChange: number | undefined
  let hardStop: number | undefined
  let terminal = false
  let possibleEnd = false
  const isTerminal = (row: Record<string, unknown>) => {
    if (agent === 'codex') return ['turn.completed', 'turn.failed', 'error'].includes(String(row.type))
    if (agent === 'claude') return row.type === 'result'
    return agent === 'antigravity' && (row.event === 'result' || row.event === 'error')
  }
  const observe = (line: string) => {
    if (!line.trim()) return
    let row
    try {
      row = object(JSON.parse(line))
    } catch {
      return
    }
    if (isTerminal(row)) terminal = true
    if (terminal) return
    let text: unknown
    if (agent === 'antigravity') {
      if (row.event === 'step_update') text = object(row.step_update).text_delta
      if (row.event === 'message' && object(row.message).role === 'assistant')
        text = list(object(row.message).content)
          .map(object)
          .find((v) => v.type === 'text')?.text
    } else if (
      agent === 'codex' &&
      object(row.item).type === 'agent_message' &&
      (row.type === 'item.completed' || row.type === 'item.updated')
    )
      text = object(row.item).text
    if (typeof text !== 'string' || !text.trim() || text === lastText) return
    lastText = text
    if (lastChange === undefined) progress?.('receiving')
    lastChange = now()
  }
  return {
    output(chunk) {
      const part = decoder.write(chunk)
      if (part.includes('\n')) {
        const lines = (tail + part).split('\n')
        tail = lines.pop()!
        for (const line of lines) observe(line)
      } else tail += part
      // Some CLIs write a complete object without a final newline. The
      // quiet-period check parses it before considering it a terminal row.
      if (part.trim()) possibleEnd = /}\s*$/.test(part)
      return terminal || possibleEnd
    },
    terminal(result) {
      if (result.cut) return false
      if (terminal) return true
      try {
        return isTerminal(object(JSON.parse(agent === 'claude' ? result.stdout : tail)))
      } catch {
        return false
      }
    },
    extend() {
      if (terminal || lastChange === undefined) return 0
      const time = now()
      const idle = lastChange + 45000 - time
      if (idle <= 0) return 0
      if (hardStop === undefined) {
        hardStop = time + 120000
        progress?.('extended')
      }
      return Math.max(0, Math.min(idle, hardStop - time))
    }
  }
}
