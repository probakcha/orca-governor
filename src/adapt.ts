import type { Context, Revision, Run, Route } from './types.ts'
import { checkNames, safeFile, say } from './types.ts'

// Re-plan only the next authorized unit. Local checks and the checkpoint
// decide what needs attention. Free-form agent text never adds work or tools.
export function adjustPlan(run: Run, c: Context, passed: boolean, limited: boolean) {
  const { tasks, lang, policy } = run.preview
  const part = run.index + (passed ? 1 : 0)
  const step = tasks[part]
  const last = run.results.at(-1)
  if (!step || !last || !run.checkpoint || run.checkpoint.next !== part || run.launches >= policy.limit)
    return
  const after = run.results.length
  if (run.revisions?.some((v) => v.after === after)) return
  const valid = (file: string) => safeFile(file) && (!c.root || file.startsWith(c.root + '/'))
  const pending = step.files.filter(valid)
  const affected = c.dirty.filter((f) => valid(f) && !run.baseline.includes(f) && pending.includes(f))
  const failing = last.evidence.filter((e) => !e.ok)
  const known = Object.values(checkNames) as string[]
  const checks = [
    ...new Set(
      (failing.length ? failing : last.evidence).map((e) => e.name).filter((n) => known.includes(n))
    )
  ].slice(0, 3)
  const matches = pending.filter((path) => failing.some((e) => e.info.includes(path)))
  const focus = [...new Set([...matches, ...affected, ...pending])].slice(0, 6)
  const sayHere = (ko: string, en: string) => say(lang, ko, en)
  let kind: Revision['kind'], reason: string, guidance: string
  if (limited) {
    kind = 'handoff'
    reason = sayHere('계정 한도 확인', 'Account limit confirmed')
    guidance = sayHere(
      '기존 변경에서 완료된 항목을 먼저 확인하고 남은 부분만 이어서 검증하세요.',
      'Verify work already present, then finish and check only the remaining part.'
    )
  } else if (!passed) {
    if (!failing.length) return
    kind = 'repair'
    reason = sayHere('로컬 검사 실패', 'Local check failed')
    guidance = sayHere(
      '실패한 검사를 먼저 재현하고 원인만 수정한 뒤 같은 조건에서 다시 확인하세요. 통과한 동작과 검사 기준을 유지하세요.',
      'Reproduce the failed check first, isolate and fix its cause, then verify the same criteria. Preserve passing behavior and test strength.'
    )
  } else if (affected.length || step.kind === 'test' || policy.check === 'diff') {
    kind = 'verify'
    reason = affected.length
      ? sayHere('다음 단계의 대상 파일에 이미 변경이 있음', 'Files for the next step already changed')
      : sayHere('동작 확인 필요', 'Behavior needs verification')
    guidance = sayHere(
      '다음 단계의 완료 조건을 먼저 확인하세요. 이미 충족됐으면 수정 없이 근거를 남기고 부족한 동작만 보완하세요.',
      'Check this part’s acceptance criteria before editing. If satisfied, record evidence without edits. Address only the gaps.'
    )
  } else {
    kind = 'continue'
    reason = sayHere('이전 단계 검사 통과', 'Previous checks passed')
    guidance = sayHere(
      '통과한 동작을 유지하고 다음 단계의 연결 지점과 회귀 여부를 확인하세요.',
      'Preserve verified behavior and check the next integration point for regressions.'
    )
  }
  run.revisions = [
    ...(run.revisions || []),
    { step: part + 1, after, kind, reason, focus, checks, guidance }
  ]
}

export function changedRoute(next: Route, previous: Route, reason: Route['rerouted']): Route {
  if (
    next.model === previous.model &&
    next.agent === previous.agent &&
    next.effort === previous.effort &&
    next.account?.key === previous.account?.key
  )
    return next
  return {
    ...next,
    rerouted: reason,
    prior: [previous.agent, previous.model, previous.effort].filter(Boolean).join(' · ')
  }
}
