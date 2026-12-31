import { allowedPaths, checkCancelled, projectFile } from './project.ts'
import { checksFound, lineDigest, privateBlock, redactedRows } from './review.ts'
import { risky } from './router.ts'
import { isReview } from './intent.ts'
import { labelLine } from './syntax.ts'
import { say } from './types.ts'
import type { Context, Lang, Lead, Plan } from './types.ts'

type Change = { path: string; before: string; after: string }
export type QuickEdit = Change & { lead: Lead }
export type QuickAnswer = { answer: string; edit?: QuickEdit }

// Only complete, unambiguous requests qualify. A partial match, additional
// instructions or a change in scope must take the ordinary review path.
const pathPattern = String.raw`([\w./-]+\.[cm]?[jt]sx?)`
const value = String.raw`(["'“‘\x60][\p{L}\p{N} _-]{1,48}["'”’\x60]|[\p{L}\p{N}_-]{1,36}?)`
const ko = new RegExp(
  '^' +
    pathPattern +
    String.raw`(?:에서|의|\s)\s*(?:[\p{L}\p{N}]+\s+){0,3}(?:버튼|메뉴|레이블|라벨|문구|텍스트|제목|오타)(?:\s*(?:문구|텍스트|이름|라벨|레이블|오타))?(?:를|을)?\s+` +
    value +
    String.raw`\s*(?:을|를)\s*` +
    value +
    String.raw`\s*(?:으?로)\s*(?:수정|변경|바꿔|고쳐|교체)(?:해|해줄|줄|해\s*줄)?\s*(?:줘|주세요|래|래요|수\s*있을까(?:요)?|수\s*있어(?:요)?)?[.?!。！？ ]*(?:다른\s*(?:문구|부분|내용|텍스트)(?:는|은|을|를)?\s*(?:그대로\s*)?유지(?:해)?\s*(?:줘|주세요)?[.!? ]*)?$`,
  'iu'
)
const en = new RegExp(
  String.raw`^(?:please |can you |could you )?(?:change|fix|replace|rename|update) (?:the )?(?:(?:button|menu) )?(?:label|text|title|caption|typo) (?:from )?` +
    value +
    ' (?:to|with) ' +
    value +
    ' in ' +
    pathPattern +
    String.raw`[.?! ]*(?:(?:and )?keep (?:all )?other (?:text|labels|strings) unchanged[.?! ]*)?$`,
  'iu'
)
function unquote(s: string) {
  const pair = s[0] + s.at(-1)
  if (['""', "''", '“”', '‘’', '\x60\x60'].includes(pair)) return s.slice(1, -1)
  return /^[\p{L}\p{N}_-]+$/u.test(s) ? s : ''
}
export function labelRequest(goal: string): Change | undefined {
  if (goal.length > 220 || /[\r\n]/.test(goal) || risky(goal) || isReview(goal)) return
  const k = ko.exec(goal.trim()),
    e = k ? null : en.exec(goal.trim())
  if (!k && !e) return
  const path = (k?.[1] || e![3]).replace(/^\.\//, '')
  const before = unquote(k?.[2] || e![1]),
    after = unquote(k?.[3] || e![2])
  if (!before.trim() || !after.trim() || before === after || !path || /(?:^|\/)\./.test(path)) return
  return { path, before, after }
}
const stack =
  /^(?:(?:이|현재|우리)\s*)?(?:프로젝트|앱|저장소)(?:의|에서(?:\s*사용하는)?|에\s*쓰인)?\s*(?:기술\s*)?스택(?:은|이|을)?\s*(?:뭐(?:야|지|예요|죠)?|알려\s*줘|보여\s*줘|알려\s*주세요)?$|^(?:what(?:'s| is) (?:the )?(?:(?:project|app)(?:'s)? )?(?:tech|technology) stack(?: (?:for|in) this project)?|what (?:tech stack|technologies) does this project use|show (?:the )?project stack)$/i
const checks =
  /^(?:(?:이|현재|우리)\s*)?(?:(?:프로젝트|저장소)(?:의|에서)?\s*)?(?:(?:사용|실행)\s*가능한\s*)?(?:검사|검증|테스트)\s*명령(?:어)?(?:은|이|을)?\s*(?:뭐(?:야|지|예요|죠)?|알려\s*줘|보여\s*줘|알려\s*주세요)?$|^(?:what (?:checks|test commands) (?:are available|can I run)|(?:list|show) (?:the )?(?:available )?(?:project checks|test commands|checks))$/i
export function factRequest(goal: string) {
  if (goal.length > 96) return
  const key = goal
    .trim()
    .replace(/[.?。！？!]+$/, '')
    .trim()
  return stack.test(key) ? 'stack' : checks.test(key) ? 'checks' : undefined
}

export async function quickAnswer(
  base: string,
  goal: string,
  c: Context,
  lang: Lang,
  allowCode: boolean,
  signal?: AbortSignal
): Promise<QuickAnswer | undefined> {
  checkCancelled(signal)
  if (c.choices?.length || c.inventoryLimited || c.incomplete) return
  const fact = factRequest(goal)
  const where = c.root ? c.root + ' · ' : ''
  if (fact === 'stack' && c.stack.length)
    return {
      answer:
        where +
        say(lang, '프로젝트 파일에서 확인한 기술은 ', 'Detected project technologies include ') +
        c.stack.join(', ') +
        say(lang, '입니다.', '.')
    }
  if (fact === 'checks' && checksFound(c).length)
    return {
      answer:
        where +
        say(
          lang,
          '사용 가능한 검사 명령입니다. 실행하지 않았습니다.',
          'Detected checks. None were run.'
        ) +
        '\n' +
        checksFound(c)
          .map((v) => '• ' + v)
          .join('\n')
    }
  const change = allowCode && labelRequest(goal)
  if (!change) return
  const { before, after } = change
  const path = c.root && !change.path.startsWith(c.root + '/') ? c.root + '/' + change.path : change.path
  if (!c.paths.includes(path) || !(await allowedPaths(base, [path], 1, signal)).length) return
  const text = await projectFile(base, path, 160000, signal)
  checkCancelled(signal)
  if (!text || privateBlock.test(text)) return
  const line = labelLine(path, text, before)
  if (!line) return
  const row = redactedRows(text)[line - 1]
  if (!row || row === '…') return
  const title = say(lang, '표시 문구 수정', 'Update display text') + ' · ' + before + ' → ' + after
  const lead: Lead = {
    title,
    grounded: true,
    highRisk: false,
    refs: [{ path, line, digest: lineDigest(row), fileDigest: lineDigest(text) }]
  }
  return {
    answer: say(
      lang,
      path +
        ' ' +
        line +
        '행에서 ‘' +
        before +
        '’ 문구를 확인했습니다. 이 한 곳만 ‘' +
        after +
        '’로 바꾸고 다른 문구는 유지할 수 있습니다. 아직 파일은 수정하지 않았습니다.',
      'Found “' +
        before +
        '” at ' +
        path +
        ':' +
        line +
        '. You can replace this one label with “' +
        after +
        '” while keeping the others unchanged. No files have been edited.'
    ),
    edit: { ...change, path, lead }
  }
}

// Only user-provided wording, a workspace-relative path and fingerprints are
// retained. The planner never receives the declaration or surrounding code.
export function editPlan(base: Plan, edit: QuickEdit, lang: Lang): Plan {
  const { path, before, after, lead } = edit
  const pos = path + ':' + lead.refs[0].line
  const work = say(
    lang,
    pos +
      '에서 ‘' +
      before +
      '’ 문구를 다시 확인하고 ‘' +
      after +
      '’로 바꾸세요. 다른 문구와 기존 동작은 유지하세요.',
    'Check “' +
      before +
      '” at ' +
      pos +
      ' and change it to “' +
      after +
      '”. Preserve other text and behavior.'
  )
  const tests = [
    say(
      lang,
      '수정한 위치의 값이 ‘' + after + '’인지 확인합니다.',
      'Verify the new value is “' + after + '”.'
    ),
    say(
      lang,
      '변경 내역에서 다른 문구와 로직이 그대로인지 확인합니다.',
      'Check the diff for unrelated changes to text or logic.'
    )
  ]
  return {
    ...base,
    brief: work,
    acceptance: tests,
    localCheck: true,
    pieces: [{ title: lead.title, work, files: [path], kind: 'build', tests }]
  }
}
