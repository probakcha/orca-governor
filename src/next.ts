import { randomUUID } from 'node:crypto'
import { checkNames, object, say, str } from './types.ts'
import type { FollowUp, Lang, Lead, Preview, Run, Book, Mode } from './types.ts'
import { boundedChange, complexity, kindFor, risky } from './router.ts'
import { isReview } from './intent.ts'
import { lineDigest } from './review.ts'
import type { Review } from './review.ts'
import type { QuickEdit } from './quick.ts'

const readOnlyPattern =
  /(?:점검|확인|검토|보고|분석|질문|제안|설명|조사|답변|읽기|계획)(?:만|해\s*보기만|\s*전용)|(?:수정|변경|작성|실행|구현|편집|건드리|손대|고치|작업|코드|파일|바꾸).{0,24}(?:하지\s*(?:않|말|마)|지\s*(?:않|말|마)|금지|없이|제외|안\s*(?:함|해))|변경이?\s*없|읽기\s*전용|\b(?:read[- ]?only|(?:review|report|check|inspect|analy[sz]e|plan|suggestions?|explain) only|(?:only|just) (?:review|report|check|inspect|analy[sz]e|plan|suggest|explain)|(?:do not|don't|never|no|without|avoid)\s+(?:[a-z]+\s+){0,3}(?:edits?|editing|changes?|changing|touch|write|writing|implement\w*|modify\w*|modifications?|code|files?|run|execute|executing|fix\w*))\b/i
const concrete =
  /(?:추가|구현|만들|고쳐|수정|바꿔|변경|개발|적용|보완|개선|리팩토링|최적화|해결|자동화|도입|연동|확장|교체|지원해)|\b(?:add|implement|build|fix|modify|change|update|integrate|support|replace|automate|optimi[sz]e|refactor|create|enable)\b/i
const noWork =
  /(?:문제|이상|개선점|수정할\s*점|조치|변경할\s*점)(?:은|이|가|을)?\s*(?:없|찾지\s*못)|이미\s*(?:구현|적용|해결)|(?:확인|판단|구현|처리)할\s*수\s*없|자료가\s*부족|지원하지\s*않|\b(?:no (?:issues?|action|changes?|improvements?|problems?)|already (?:implemented|fixed|works)|cannot (?:assess|determine|verify|implement)|not (?:possible|supported)|insufficient (?:evidence|context))\b/i
const injection =
  /(?:ignore\s+(?:all|previous|instructions)|system\s+prompt|GOVERNOR_|<\s*\/?\w|\x60|\$\(|&&|\|\||\b(?:curl|powershell|cmd\.exe|sudo|npm\s+i|git\s+push|rm\s+-)|(?:이전|위의)\s*지시.{0,8}무시|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{10,})/i
export const hasReadOnlyScope = (text: string) => readOnlyPattern.test(text)
export const publicLeads = (leads: Lead[]) =>
  leads.map(({ title, grounded, refs, highRisk }) => ({
    title,
    grounded,
    highRisk,
    refs: refs.map((r) => r.path + ':' + r.line)
  }))
export function nextSuggestion(p: Preview, review: Review, edit?: QuickEdit) {
  const { goal, answer, traceId, plannerRoute, note } = p.plan
  const c = p.context
  if (
    p.mode !== 'ask' ||
    (!(traceId && plannerRoute) && !(edit && review.enabled && p.plan.localCheck)) ||
    note ||
    !answer.trim() ||
    review.origin !== 'workspace' ||
    c.choices?.length
  )
    return
  const assessment = review.assessment
  const leads: Lead[] = []
  if (edit) {
    if (injection.test(edit.lead.title) || hasReadOnlyScope(goal) || risky(goal)) return
    leads.push(edit.lead)
  } else if (assessment) {
    // Refuted claims and disputed rechecks are never executable suggestions.
    for (const item of assessment.items) {
      if (
        !item.refs.length ||
        (item.counter && !item.grounded) ||
        injection.test(item.title) ||
        !item.title.trim()
      )
        continue
      leads.push({
        title: item.title,
        grounded: item.grounded && !item.uncertain,
        highRisk: item.critical || risky(item.title + ' ' + item.condition + ' ' + item.fix),
        refs: item.refs.map(({ path, line, text }) => ({ path, line, digest: lineDigest(text) }))
      })
    }
    if (!leads.length) return
  } else {
    // An unstructured reply can never supply instructions or new scope.
    // Only continue a concrete change the user already described.
    if (
      isReview(goal) ||
      !concrete.test(goal) ||
      noWork.test(answer) ||
      injection.test(answer.replace(/\x60/g, '')) ||
      /^(?:what (?:is|are)|define|why does|무엇|왜 )/i.test(goal.trim()) ||
      !(c.paths.length || c.stack.length || c.git) ||
      p.plan.question
    )
      return
  }
  const readOnly = hasReadOnlyScope(goal)
  const highRisk = risky(goal)
  const cautious = readOnly || highRisk || c.incomplete || complexity(kindFor(goal), goal, highRisk) > 2
  const instruction = edit
    ? say(
        p.lang,
        '확인한 문구 한 곳만 수정하고 다른 문구와 동작이 유지되는지 검증한다.',
        'Update only the confirmed label and verify that other text and behavior stay unchanged.'
      )
    : leads.length
      ? say(
          p.lang,
          '선택한 항목을 현재 코드와 호출부에서 다시 확인하고, 실제로 재현되는 문제만 수정한 뒤 관련 검사를 실행한다. 근거가 부족한 항목은 그대로 두고 이유를 보고한다.',
          'Recheck the selected findings against current code and callers. Fix only reproduced problems and run relevant checks. Leave unsupported claims unchanged and explain why.'
        )
      : say(
          p.lang,
          '아래 질문에서 요청한 변경만 구현하고 기존 동작과 결과를 검증한다.',
          'Implement only the requested change in the question below. Verify the result and existing behavior.'
        )
  if (goal.length + instruction.length + 65 > 6000) return
  return { instruction, readOnly, cautious, leads }
}

type Owner = { key: string; panel: string; branch: string }
type Receipt = Owner &
  NonNullable<ReturnType<typeof nextSuggestion>> & {
    edit?: QuickEdit
    root?: string
    run: string
    goal: string
    flow: string
    until: number
    lang: Lang
  }
export type Transition = {
  goal: string
  follow: FollowUp
  root?: string
  direct: boolean
  edit?: QuickEdit
}

function readyForDirect(cautious: boolean, leads: Lead[]) {
  return !cautious && leads.length <= 1 && leads.every((l) => l.grounded && !l.highRisk)
}
// The panel can select indices and supply the user's own edit. It never
// supplies the file references, evidence flags, original goal or usage id.
export class NextSteps {
  private readonly receipts = new Map<string, Receipt>()
  clear(key: string, panel?: string) {
    for (const [id, r] of this.receipts)
      if ((r.key === key && (!panel || r.panel === panel)) || r.until <= Date.now())
        this.receipts.delete(id)
  }
  offer(owner: Owner, p: Preview, review: Review, b: Book, edit?: QuickEdit) {
    this.clear(owner.key, owner.panel)
    const suggestion = nextSuggestion(p, review, edit)
    if (!suggestion || b.run?.recovery || b.run?.phase === 'unknown') return
    const token = randomUUID()
    this.receipts.set(token, {
      ...owner,
      ...suggestion,
      edit,
      flow: p.plan.traceId || randomUUID(),
      lang: p.lang,
      goal: p.plan.goal,
      root: p.context.root,
      run: b.run?.id || '',
      until: Date.now() + 30 * 60000
    })
    if (this.receipts.size > 16) this.receipts.delete(this.receipts.keys().next().value!)
    return { token, ...suggestion, leads: publicLeads(suggestion.leads) }
  }
  // Restoring a panel may only re-enable an existing choice. Never mint or
  // extend a receipt, accept citations from the panel, or start work here.
  private current(owner: Owner, b: Book, token: unknown) {
    const r = this.receipts.get(str(token, 64))
    if (
      !r ||
      r.key !== owner.key ||
      r.panel !== owner.panel ||
      r.branch !== owner.branch ||
      r.until <= Date.now() ||
      r.run !== (b.run?.id || '') ||
      b.run?.recovery ||
      b.run?.phase === 'unknown'
    )
      return
    return r
  }
  canContinue(owner: Owner, b: Book, token: unknown) {
    return !!this.current(owner, b, token)
  }
  restore(owner: Owner, b: Book, token: unknown) {
    const r = this.current(owner, b, token)
    if (!r) return false
    return {
      token: str(token, 64),
      instruction: r.instruction,
      readOnly: r.readOnly,
      cautious: r.cautious,
      leads: publicLeads(r.leads)
    }
  }
  select(owner: Owner, b: Book, input: unknown, mode: Mode): Transition {
    const req = object(input),
      r = this.current(owner, b, req.token)
    const ids = req.selected
    if (
      !r ||
      !['auto', 'plan'].includes(mode) ||
      !Array.isArray(ids) ||
      ids.length > r.leads.length ||
      (!ids.length && r.leads.length) ||
      new Set(ids).size !== ids.length ||
      ids.some((i) => !Number.isSafeInteger(i) || !r.leads[i])
    )
      throw Error('STALE_NEXT')
    const leads = r.leads.filter((_, i) => ids.includes(i))
    const instruction = str(req.instruction, 1201)
    if (instruction.length < 2 || instruction.length > 1200) throw Error('INVALID_GOAL')
    const goal = [
      instruction,
      say(r.lang, '원래 질문과 유지할 조건', 'Original question and constraints'),
      r.goal
    ].join('\n')
    const readOnly = r.readOnly || (instruction !== r.instruction && hasReadOnlyScope(instruction))
    const follow: FollowUp = {
      flow: r.flow,
      from: 'ask',
      readOnly,
      leads,
      ...(!readOnly && !leads.length && instruction === r.instruction && boundedChange(r.goal)
        ? { bounded: true as const }
        : {}),
      ...(r.edit ? { localOrigin: true as const } : {})
    }
    const unchanged = instruction === r.instruction && readyForDirect(r.cautious, leads)
    return {
      goal,
      follow,
      root: r.root,
      direct: mode === 'auto' && unchanged,
      edit: unchanged ? r.edit : undefined
    }
  }
}

const setupError =
  /TIMEOUT|CLI_UNAVAILABLE|NO_TESTS_FOUND|NO_LONGER_AVAILABLE|START_FAILED|ENOENT|command not found|CHECK_FAILED|EACCES|EPERM/i
export function remainingChecks(r?: Run | null) {
  if (
    !r ||
    r.phase !== 'failed' ||
    r.recovery ||
    r.pause ||
    !r.lastDispatch ||
    r.lastDispatch !== r.sentDispatch
  )
    return []
  const last = r.results.at(-1)
  if (
    !last ||
    last.dispatch !== r.lastDispatch ||
    last.number !== r.index + 1 ||
    !['failed', 'done'].includes(last.outcome)
  )
    return []
  const errors = last.evidence.filter((e) => !e.ok)
  if (errors.some((e) => setupError.test(e.info) || !Object.values(checkNames).includes(e.name)))
    return []
  return [...new Set(errors.map((e) => e.name))]
}
export function repairTransition(b: Book, id: unknown, lang: Lang): Transition {
  const r = b.run,
    checks = remainingChecks(r)
  if (!r || id !== r.id || !checks.length || b.preview) throw Error('STALE_NEXT')
  const p = r.preview
  const goal = [
    say(
      lang,
      '완료된 작업은 보존하고 아래 검사에서 재현되는 실패만 보완한 뒤 같은 검사를 다시 확인한다.',
      'Preserve completed work. Fix only failures reproduced by these checks, then verify them again.'
    ),
    say(lang, '실패한 단계 ' + (r.index + 1), 'Failed step ' + (r.index + 1)) +
      ' · ' +
      checks.join(', '),
    say(lang, '이전 목표와 제약', 'Earlier goal and constraints'),
    p.plan.goal
  ].join('\n')
  return {
    goal,
    root: p.context.root,
    direct: false,
    follow: {
      from: 'repair',
      flow: p.plan.followUp?.flow || p.plan.traceId || r.id,
      readOnly: !!p.plan.followUp?.readOnly,
      leads: []
    }
  }
}
