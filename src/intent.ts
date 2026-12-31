import type { Lang, Plan, Preferences } from './types.ts'
import { effectiveStrategy, say } from './types.ts'

// Ignore only an explicit prohibition of the particular operation. Keep the
// original goal in every prompt. This is for classifying work, never consent.
const noKo =
  /(?:운영\s*(?:서버|환경)?(?:에|으로)?\s*)?(?:배포|푸시|외부\s*(?:공개|전송)|커밋|삭제|초기화|서브\s*에이전트\s*(?:실행|사용)|위임|결제\s*로직|인증\s*로직|로그인\s*로직)(?:은|는|을|를|도)?\s*(?:(?:변경|수정|건드리|실행)?\s*(?:하)?지\s*(?:않(?:고|으며|기|도록|습니다|아야)|마(?:세요|십시오|요)?|말(?:고|아|기))|금지|없이|제외)(?=$|[\s,.!?。，])/gi
const noEn =
  /\b(?:do not|don't|never|without|no)\s+(?:(?:touch|modify|change|edit)\s+(?:the\s+)?(?:login|payment|auth(?:entication)?)\s+(?:flow|code|logic)|(?:deploy(?:ing|ment)?|push(?:ing)?|publish(?:ing)?|committ?ing|commit|delegat(?:e|ing)|delet(?:e|ing)|reset(?:ting)?)(?:\s+to\s+production)?)\b/gi
export const requestedWork = (s: string) => s.replace(noKo, ' ').replace(noEn, ' ').trim()
const prohibits = (s: string, re: RegExp) => re.test(s) && !re.test(requestedWork(s))
export const isReview = (goal: string) =>
  /코드\s*분석|리뷰|검토|점검|개선|보완|문제점|결함|버그|취약점.{0,12}(?:확인|분석|찾|점검)|\b(?:check|find|look|scan|search)\b.{0,30}\bvulnerabilit(?:y|ies)\b|오류.{0,10}(?:찾|분석|확인)|\b(?:review|audit|inspect|issues?|bugs?|defects?|improvements?|improve|find problems|code analysis)\b/i.test(
    goal
  )
export function advancedChoice(goal: string, p: Preferences, depth: number, risk: boolean) {
  if (risk || effectiveStrategy(p) === 'economy') return ''
  const work = requestedWork(goal)
  if (
    p.allowPersistent &&
    !forbidsPersistent(goal) &&
    /장시간|장기\s*작업|밤새|오래\s*걸려도|끝날\s*때까지|완료할\s*때까지|\b(?:long[- ]running|overnight|keep working until|work until)\b/i.test(
      work
    )
  )
    return 'persistent'
  if (
    p.allowUltra &&
    depth >= 3 &&
    /다중|병렬|여러\s*(모듈|패키지|기능|작업)|전체\s*(?:구조|리팩토링)|\b(?:parallel|multiple (?:modules|packages|features)|across|monorepo)\b/i.test(
      work
    ) &&
    !forbidsDelegation(goal)
  )
    return 'ultra'
  return ''
}
export const forbidsPersistent = (s: string) =>
  /(?:밤새|장시간|persistent).{0,14}(?:금지|하지\s*(?:마|말)|쓰지|없이|제외)|(?:do not|don't|no|never|without|avoid)\s+(?:use |using )?(?:persistent|long[- ]running)\b/i.test(
    s
  )
export const forbidsDelegation = (s: string) =>
  /(?:ultra|서브\s*에이전트|하위\s*에이전트|병렬|위임).{0,20}(?:금지|말고|쓰지|하지|마세요|없이|제외)|\b(?:do not|don't|never|no|without|avoid)\s+(?:use |using |spawn |spawning )?(?:ultra|delegat\w*|sub-?agents?|parallel\w*)\b/i.test(
    s
  )
const noPackages =
  /(?:새(?:로운)?\s*)?(?:패키지|의존성|라이브러리|종속성)(?:을|를|는|은|도)?\s*(?:(?:추가|설치|도입)(?:는|를|은|도)?\s*)?(?:(?:하)?지\s*(?:마|말|않)|금지|없이|불가)|\b(?:(?:without|no|avoid)\s+(?:(?:adding|installing|introducing|any|new|additional|extra)\s+)*(?:dependencies|packages?|libraries)|(?:do not|don't|never)\s+(?:add|install|introduce)\s+(?:\w+ ){0,3}(?:packages?|dependencies|libraries))\b/i
const addPackage =
  /(?:패키지|의존성|라이브러리|종속성)(?:을|를|는|은)?\s*(?:새로\s*)?(?:추가|설치|도입)|\b(?:npm (?:i|install)|(?:yarn|pnpm|bun) add|pip install|cargo add|(?:add|install|introduce)\s+(?:[\w@./-]+ ){0,4}(?:dependency|package|library|dependencies|libraries))\b/i
const exportAction = /내려받|내보내|내보내기|다운로드|추출|저장|export|download|save|변환/i
const full =
  /(?:전체|모든|전부|모두)(?:\s*(?:검색\s*)?(?:행|항목|결과|내역|주문|목록|데이터))?|(?:all|every)\s+(?:(?:the|matching|search|filtered)\s+)*(?:rows?|results?|records?|orders?|items?|pages?)\b/i
const subset =
  /(?:첫|처음|최대|상위|앞)\s*\d+\s*(?:행|개|건)|\d+\s*(?:행|개|건)만|(?:현재|첫|이)\s*페이지(?:만|의|를)|선택한\s*(?:행|항목)만|\b(?:first|top|limit(?:ed)? to|only)\s+\d+\b|\b(?:current page only|only (?:the )?(?:current page|selected rows))\b/i
const format = (s: string) =>
  [
    /(?:^|[^a-z])csv(?![a-z])/i,
    /(?:^|[^a-z])(?:xlsx?|excel)(?![a-z])|엑셀/i,
    /(?:^|[^a-z])pdf(?![a-z])/i
  ]
    .map((r, i) => (r.test(s) ? i : -1))
    .filter((n) => n >= 0)
const quantity =
  /(\d+(?:[.]\d+)?)\s*(개|건|명|시간|분|초|일|행|회|페이지|[kmgt]b|%|rows?|items?|times?|minutes?|seconds?|days?|pages?)(?=$|[^a-z])/gi
const amounts = (s: string) =>
  Array.from(s.matchAll(quantity), (m) => [Number(m[1]), m[2].toLowerCase().replace(/s$/, '')] as const)
const quotedFile = /[\w@./-]+\.(?:tsx?|jsx?|mjs|rs|go|py|md|vue|css|html|json|java|kt|swift)\b/gi
function negate(s: string) {
  return /하지\s*(?:않|마|말)|금지|없이|제외|건드리지|쓰지|불가|안\s*됨|\b(?:not|no|never|without|avoid|don't)\b/i.test(
    s
  )
}
const segments = (s: string) =>
  s.split(/[\n;。!?]|[.](?=\s|$)|[，,](?=\s)|(?<=말고|않고|없이)\s+(?=\S)/).filter(Boolean)
export function preservedConditions(goal: string) {
  const clauses = goal
    // Keep both sides of a condition, including comma-separated alternatives.
    .split(/[\n;。!?]|[.](?=\s|$)/)
    .map((s) => s.trim())
    .filter((s) => !!s && s !== '원래 질문과 유지할 조건' && s !== 'Original question and constraints')
  return [
    ...new Set(
      clauses.filter(
        (s) =>
          negate(s) ||
          format(s).length ||
          amounts(s).length ||
          /유지|만\s*(?:바|고|수)|반드시|\b(?:only|keep|preserve|must|exactly)\b/i.test(s)
      )
    )
  ].slice(0, 8)
}

// Check the actual instructions and criteria, including hidden work behind a
// harmless title. A conflicting draft can never be approved as written.
export function contradictions(goal: string, plan: Plan, l: Lang): string[] {
  const active = [
    plan.brief,
    ...plan.acceptance,
    ...plan.pieces.flatMap((p) => [p.title, p.work, ...p.tests])
  ]

  const positive = active
    .flatMap(segments)
    .filter((s) => !negate(s))
    .join('\n')
  const issues: string[] = []
  const add = (ko: string, en: string) => issues.push(say(l, ko, en))
  const wanted = format(goal),
    got = format(positive)
  if (wanted.length === 1 && exportAction.test(goal) && got.some((n) => !wanted.includes(n)))
    add('내보내기 형식이 요청과 다릅니다.', 'The export format conflicts with the request.')
  if (exportAction.test(goal) && full.test(goal) && !subset.test(goal) && subset.test(positive))
    add('전체 범위가 일부로 축소됐습니다.', 'A subset replaced the requested full export.')
  if (noPackages.test(goal) && addPackage.test(positive))
    add('새 의존성을 추가하지 말라는 조건과 충돌합니다.', 'A new dependency conflicts with the request.')
  if (
    /(?:열|컬럼|column).{0,20}(?:순서|order).{0,16}(?:유지|보존)|(?:keep|preserve).{0,20}column order/i.test(
      goal
    ) &&
    /(열|컬럼)\s*순서.{0,6}(?:변경|재배열|재정렬)|\breorder (?:the )?columns\b/i.test(positive)
  )
    add('기존 열 순서를 유지해야 합니다.', 'The existing column order must stay intact.')
  const numbers = amounts(goal),
    offered = amounts(positive)
  if (
    numbers.some(
      ([n, u]) =>
        offered.some(([m, v]) => v === u && m !== n) && !offered.some(([m, v]) => n === m && u === v)
    )
  )
    add('요청한 수량 또는 제한값이 바뀌었습니다.', 'A requested count or limit changed.')
  const protectedFiles = goal
    .split(/[;\n]|[.](?=\s|$)/)
    .filter(negate)
    .flatMap((v) => v.match(quotedFile) || [])
  if (
    protectedFiles.some((file) =>
      plan.pieces.some(
        (p) =>
          p.files.includes(file) &&
          /(?:수정|삭제|변경|edit|modify|delete|rewrite)/i.test(p.work) &&
          !negate(p.work)
      )
    )
  )
    add('변경 제외 대상 파일이 포함됐습니다.', 'The plan targets a file excluded by the request.')
  for (const action of [
    /배포|\bdeploy\w*/i,
    /푸시|\bpush\b/i,
    /커밋|\bcommit\b/i,
    /삭제|\bdelete\b/i,
    /외부\s*전송|\bupload\b/i
  ]) {
    if (prohibits(goal, action) && action.test(positive)) {
      add('금지한 작업이 계획에 포함됐습니다.', 'The plan includes a prohibited action.')
      break
    }
  }
  return issues
}
