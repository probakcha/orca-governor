import { createHash } from 'node:crypto'
import { dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cli, contextFor } from './local.ts'
import {
  allowedPaths,
  checkCancelled,
  governorQuestion,
  governorVersion,
  manifest,
  projectFile,
  terms
} from './project.ts'
import { checkNames, list, object, say, str } from './types.ts'
import type { Context, Lang, Source, Material, Lead } from './types.ts'

import { isReview } from './intent.ts'
import { compactQuestion } from './router.ts'
import { packEvidence, ranges, numbered } from './evidence.ts'
import type { Assessment } from './findings.ts'
import type { Candidate, Excerpt, ReviewEvidence } from './evidence.ts'
type Health = { version: string; status: string; restarts: number; consent: boolean }
export type Review = {
  evidence?: ReviewEvidence
  assessment?: Assessment
  verify?: (extra?: Excerpt) => Promise<void>
  recheck?: { range: string; model: string; effort: string }
  material?: Material
  files: Excerpt[]
  origin: 'workspace' | 'plugin' | 'unavailable'
  health?: Health
  enabled: boolean
}

export function checksFound(c: Context) {
  return [...c.checks.filter((k) => k !== 'diff' || c.git).map((k) => checkNames[k]), ...(c.tools || [])]
}

export function healthFrom(data: unknown): Health | undefined {
  const item = list(object(data).plugins)
    .map(object)
    .find((p) => p.pluginKey === 'probakcha.governor')
  if (!item) return
  const version = str(item.version, 32)
  return {
    version: /^\d+\.\d+\.\d+$/.test(version) ? version : '',
    status: ['running', 'stopped', 'disabled', 'failed', 'error', 'starting'].includes(
      String(item.status)
    )
      ? String(item.status)
      : 'unknown',
    restarts: Number.isSafeInteger(item.restarts) ? Number(item.restarts) : 0,
    consent: item.needsReconsent === true
  }
}

// Resolve only the code that shipped with this module. Never look up a different
// user workspace, a checkout in the home directory or a remote copy.
export async function ownPackage() {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 3; depth++) {
      const info = await manifest(dir, 'orca-plugin.json')
      if (
        governorVersion(info) &&
        info.main === 'src/worker.ts' &&
        info.repository === 'https://github.com/probakcha/orca-governor'
      )
        return dir
      dir = dirname(dir)
    }
  } catch {
    /* Hosts with virtual modules may not expose a package on disk. */
  }
  return ''
}

const sensitive =
  /(?:\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|glpat-)[\w-]{8,}|\beyJ[\w-]{10,}\.[\w-]+\.|(?:[\w+.-]+):\/\/[^\s/]+@|\bbearer\s+[\w.-]{6,}|(?:token|pass(?:word|wd)|secret|api[_-]?key|authorization|cookie|access[_-]?key|database[_-]?url|connection[_-]?string|private[_-]?key)["']?\s*[:=]\s*["'\x60]?[^\s;,]{2,}|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b[A-Za-z0-9+/=_-]{48,}\b|(?:[A-Z]:[\\/]+Users[\\/]|\/(?:home|Users)\/)[\w.-]+)/i
export const privateBlock =
  /-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|OPENSSH|PGP|CERTIFICATE)|"type"\s*:\s*"service_account"/i
const unsafeLine = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u
const testFile = /(?:^|\/)(?:tests?\/|[^/]*\.(?:test|spec)\.)/i
const implementation =
  /(?:\b(?:function|class|def|func|fn|interface|throw|catch|return|if|await)\b|=>|\b(?:describe|test)\()/
function relevant(goal: string, c: Context) {
  // General definitions should not disclose code just because a term
  // like "security" is present. Explicit project/file questions still win.
  const general =
    /^(?:(?:(?:what (?:is|are)|define|explain|tell me about)\s+(?:an?\s+)?(?:security|features?|debug(?:ging)?|refactor(?:ing)?)|what does (?:security|feature|debug(?:ging)?|refactor(?:ing)?) mean)(?:\s+in general)?|(?:보안|기능|디버그|디버깅|리팩토링|리팩터링)(?:이란|란|이|가|의)?\s*(?:뭐(?:야|예요|죠|지)?|무슨\s*뜻(?:이야|인가요)?|뜻|정의))(?:[.?!。！？\s]*)$/i.test(
      goal.trim()
    )
  if (general) return false
  if (
    governorQuestion(goal) ||
    /이 (?:구조|서비스|앱)|코드|프로젝트|구조|기능|점검|오류|버그|느려|개선|보완|리뷰|검토|저장소|구현|수정|작동|동작|디버그|디버깅|리팩터링|리팩토링|함수|모듈|클래스|보안|로직|파일|개발|테스트|품질|배포|화면|사용량|계정|설치|라우팅|설정|모델|빌드|성능|통합|연동|로딩|로그인|검색|주문|버튼|\b(?:code|review|repo|project|app|workspace|bug|improve|optimi[sz]e|diagnose|fix|architecture|logic|audit|function|module|class|files?|tests?|build|errors?|implementation|performance|enhance|issues?|security|vulnerabilit(?:y|ies)|features?|debug(?:ging|ged|s)?|refactor(?:ing|ed|s)?)\b/i.test(
      goal
    )
  )
    return true
  const words = terms(goal)
  return c.paths.some((f) => words.some((w) => basename(f).toLowerCase().includes(w)))
}

export function redactedRows(text: string) {
  const rows = text
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .slice(0, 5000)
    .map((line) =>
      line.length > 550 || sensitive.test(line) || unsafeLine.test(line) ? '…' : line.trimEnd()
    )
  return rows
}

// Recheck access and exact visible lines at the send boundary. The helper
// cannot name any new files, even in a follow-up response.
async function verifyExcerpts(base: string, files: Excerpt[], signal?: AbortSignal) {
  const paths = [...new Set(files.map((f) => f.path))]
  const allowed = await allowedPaths(base, paths, paths.length, signal)
  if (allowed.length !== paths.length) throw Error('CHANGED')
  for (const path of paths) {
    const text = await projectFile(base, path, 160000, signal)
    checkCancelled(signal)
    if (!text || privateBlock.test(text)) throw Error('CHANGED')
    const rows = redactedRows(text)
    for (const f of files.filter((f) => f.path === path)) {
      if (numbered(f).some((r) => rows[r.line - 1] !== r.text)) throw Error('CHANGED')
    }
  }
}

export const lineDigest = (text: string) => createHash('sha256').update(text).digest('hex')

// A suggestion carries fingerprints of cited lines, never source excerpts.
// Check access again both before planning and at the first write boundary.
export async function verifyLeads(base: string, leads: Lead[], signal?: AbortSignal) {
  const refs = leads.flatMap((x) => x.refs)
  if (!refs.length) return
  const paths = [...new Set(refs.map((r) => r.path))]
  if ((await allowedPaths(base, paths, paths.length, signal)).length !== paths.length)
    throw Error('CHANGED')
  for (const path of paths) {
    const text = await projectFile(base, path, 160000, signal)
    checkCancelled(signal)
    if (!text || privateBlock.test(text)) throw Error('CHANGED')
    const rows = redactedRows(text)
    for (const r of refs.filter((r) => r.path === path)) {
      if (r.fileDigest && r.fileDigest !== lineDigest(text)) throw Error('CHANGED')
      const row = rows[r.line - 1]
      if (!row || row === '…' || lineDigest(row) !== r.digest) throw Error('CHANGED')
    }
  }
}
function excerpt(
  path: string,
  text: string,
  words: string[],
  budget: number,
  position: number,
  goal: string,
  redacted?: Map<string, string[]>
) {
  if (!text || privateBlock.test(text)) return
  const rows = redactedRows(text)
  redacted?.set(path, rows)
  const scores = rows.map((s) => {
    const lower = s.toLowerCase()
    const hits = words.reduce((n, w) => n + Number(lower.includes(w)), 0)
    return hits * 12 + Number(implementation.test(s)) * 2 + Number(/^#{1,3} /.test(s))
  })
  let start = 0,
    best = 0,
    window = 0
  for (let i = 0; i < rows.length; i++) {
    window += scores[i] - (scores[i - 16] || 0)
    if (window > best) {
      best = window
      start = Math.max(0, i - 17)
    }
  }
  const offset = goal.toLowerCase().indexOf(basename(path).toLowerCase())
  const line =
    offset < 0
      ? 0
      : Number(goal.slice(offset + basename(path).length).match(/^\s*(?:[:#]|line\s*)L?(\d+)/i)?.[1])
  const pinned = line > 0 && line <= rows.length
  if (pinned) start = Math.max(0, line - 8)
  else {
    // Prefer the nearest function signature over the end of its predecessor.
    const boundary = rows.slice(Math.max(0, start - 6), start + 5)
    const at = boundary.findIndex((row) =>
      /^(?:export )?(?:default )?(?:async )?(?:function |def |fn |class |func |const \w+\s*=\s*(?:async )?\()/.test(
        row
      )
    )
    if (at >= 0) start = Math.max(0, start - 6) + at
  }
  if (text.length <= budget && rows.length <= 55) start = 0
  const anchor = pinned
    ? line - 1
    : start + scores.slice(start, start + 18).indexOf(Math.max(...scores.slice(start, start + 18)))
  while (start < anchor && rows.slice(start, anchor + 1).join('\n').length >= budget) start++
  let end = start,
    chunk = ''
  while (end < rows.length && chunk.length + rows[end].length + 1 <= budget && end - start < 55) {
    chunk += rows[end++] + '\n'
  }
  if (!chunk.replace(/[\s…]/g, '')) return
  return {
    snippet: { path, start: start + 1, end, text: chunk.trimEnd() },
    relevance: Math.max(...scores) + Math.min(70, best / 5) - position * 2
  }
}

// Pair a call site with a definition (or vice versa) in the local candidate
// set. This improves context without giving the helper filesystem access.
function relatedSymbols(text: string) {
  const declared = new Set<string>()
  for (const match of text.matchAll(
    /\b(?:function|def|fn|func|class)\s+(\w{4,})|\b(?:const|let)\s+(\w{4,})\s*=\s*(?:async )?\([^)]*\)\s*=>/g
  ))
    declared.add(match[1] || match[2])
  const calls = new Set<string>()
  for (const match of text.matchAll(/(?:^|[^.\w])(\w{4,})\s*\(/gm)) {
    const name = match[1]
    if (
      !declared.has(name) &&
      !/^(?:catch|while|switch|return|throw|Error|Number|String|Boolean|Array|Promise|require|import|function|typeof|Object)$/.test(
        name
      )
    )
      calls.add(name)
  }
  return { declared, calls }
}

// Code stays in this request. Preview, storage, cache, account data and logs
// contain neither the excerpt text nor the absolute path it came from.
export async function excerpts(
  base: string,
  goal: string,
  c: Context,
  signal?: AbortSignal,
  planning = false,
  review?: Review
) {
  if (c.choices?.length || (!planning && !relevant(goal, c))) return []
  const words = terms(goal)
  const paths = [...new Set([...c.hints, ...c.paths])].slice(0, 38)
  const detailed = !planning && !!review && isReview(goal)
  const compact = !planning && !detailed && !governorQuestion(goal) && compactQuestion(goal)
  const redacted = detailed ? new Map<string, string[]>() : undefined
  const found: Candidate[] = []
  const content = new Map<string, string>()
  const self = governorQuestion(goal)
  for (const [i, path] of paths.entries()) {
    if (signal?.aborted) throw Error('ABORTED')
    const input = await projectFile(base, path, 160000, signal)
    checkCancelled(signal)
    const hit = excerpt(
      path,
      input,
      words,
      /\.md$/i.test(path) ? 1100 : compact ? 1250 : 1800,
      i,
      goal,
      redacted
    )
    checkCancelled(signal)
    if (!hit) continue
    if (goal.toLowerCase().includes(basename(path).toLowerCase())) hit.relevance += 1000
    if (compact && goal.toLowerCase().includes(path.toLowerCase())) hit.relevance += 1000
    if (words.some((w) => basename(path).toLowerCase().includes(w))) hit.relevance += 110
    if (self && /(?:worker|planning|engine|project|review|router|app|local)\.[jt]s$/.test(path))
      hit.relevance += 20
    if (testFile.test(path) && !/테스트|test/i.test(goal)) hit.relevance -= 35
    if (goal.match(/[가-힣]/) && path.endsWith('README.ko.md')) hit.relevance += 15
    if (!/\.(?:md|css|html|json)$/i.test(path)) content.set(path, input)
    found.push(hit)
  }
  found.sort((a, b) => b.relevance - a.relevance)
  if (compact) {
    const named = found.filter((hit) =>
      goal.toLowerCase().includes(basename(hit.snippet.path).toLowerCase())
    )
    return (named.length ? named : found).slice(0, 2).map((hit) => hit.snippet)
  }
  const candidates = found.filter((h) => content.has(h.snippet.path))
  const named = detailed
    ? candidates.filter((h) => goal.toLowerCase().includes(basename(h.snippet.path).toLowerCase()))
    : []
  const primary = (named.length ? named : candidates).slice(0, 2)
  for (const lead of primary) {
    checkCancelled(signal)
    const focus = relatedSymbols(lead.snippet.text)
    for (const hit of found) {
      if (primary.includes(hit) || testFile.test(hit.snippet.path)) continue
      const code = content.get(hit.snippet.path)
      if (!code) continue
      const other = relatedSymbols(code)
      const paired = [
        ...[...focus.calls].filter((name) => other.declared.has(name)),
        ...[...focus.declared].filter((name) => other.calls.has(name))
      ]
      if (!paired.length) continue
      const related = excerpt(
        hit.snippet.path,
        code,
        paired.slice(0, 6).map((w) => w.toLowerCase()),
        1800,
        0,
        goal
      )
      if (related && hit.relevance < 850) {
        hit.paired = true
        hit.snippet = related.snippet
        hit.relevance += 70
      }
    }
  }
  if (planning) {
    const test = found.find((f) => testFile.test(f.snippet.path))
    const rule = found.find(
      (f) =>
        c.hints.includes(f.snippet.path) &&
        /(?:^|\/)(?:AGENTS|CLAUDE|CONTRIBUTING|GEMINI)\.md$/i.test(f.snippet.path)
    )
    if (test) test.relevance += 200
    if (rule) rule.relevance += 250
    for (const hit of found) if (c.dirty.includes(hit.snippet.path)) hit.relevance += 90
  }
  found.sort((a, b) => b.relevance - a.relevance)
  if (review && redacted && content.size) {
    const pack = await packEvidence(goal, found, content, redacted, signal)
    review.evidence = pack.evidence
    return pack.files
  }
  const files: Excerpt[] = []
  const doc = found.find((x) => /\.md$/i.test(x.snippet.path))
  let left = 12000
  for (const hit of found) {
    const f = hit.snippet
    if (files.length >= (doc && !files.includes(doc.snippet) ? 6 : 7)) break
    if (/\.md$/i.test(f.path) && hit !== doc) continue
    if (
      f.text.length >
      left - (doc && hit !== doc && !files.includes(doc.snippet) ? doc.snippet.text.length : 0)
    )
      continue
    files.push(f)
    left -= f.text.length
  }
  if (doc && !files.includes(doc.snippet) && doc.snippet.text.length <= left) files.push(doc.snippet)
  return files
}

export async function reviewFor(
  s: Source,
  context: Context,
  goal: string,
  enabled: boolean,
  signal?: AbortSignal,
  installed = ownPackage,
  state = async () => healthFrom(await cli(s.path, ['plugin', 'list'], 5000, signal))
) {
  checkCancelled(signal)
  const review: Review = { enabled, files: [], origin: 'workspace' }
  let base = s.path
  if (governorQuestion(goal) && !(context.choices?.length && context.governorVersion)) {
    review.health = await state().catch(() => undefined)
    checkCancelled(signal)
    if (!context.governorVersion || /설치(?:된|한|본)|installed (?:orca )?governor/i.test(goal)) {
      base = await installed()
      const own =
        base &&
        (await contextFor({ ...s, path: base, project: null }, [], 0, goal, true, signal).catch(
          () => null
        ))
      checkCancelled(signal)
      if (own && own.governorVersion) {
        context = own
        review.origin = 'plugin'
      } else if (!context.governorVersion) {
        // No substitute from the user's unrelated active project.
        review.origin = 'unavailable'
        context = {
          stack: [],
          hints: [],
          paths: [],
          checks: [],
          git: false,
          revision: '',
          dirty: [],
          overlap: [],
          concurrent: 0,
          incomplete: false
        }
      } else base = s.path
    }
  }
  if (enabled && review.origin !== 'unavailable')
    review.files = await excerpts(base, goal, context, signal, false, review)
  checkCancelled(signal)
  if (review.files.length)
    review.verify = async (extra) => {
      if (extra && !review.evidence?.targets.some((t) => t.extra === extra)) throw Error('CHANGED')
      await verifyExcerpts(base, extra ? [...review.files, extra] : review.files, signal)
    }
  return { review, context }
}

export function reviewTrace(review: Review) {
  return {
    origin: review.origin,
    enabled: review.enabled,
    health: review.health,
    stats: review.assessment?.stats,
    recheck: review.recheck,
    files: review.files.map(ranges),
    analyzed: review.evidence?.analyzed,
    parsed: review.evidence?.parsed
  }
}
export function plainAnswer(answer: string, lang: Lang) {
  const names: Record<string, string> = {
    stack: say(lang, '기술 스택', 'technologies'),
    projectGuides: say(lang, '프로젝트 문서', 'project guides'),
    possibleRelatedFiles: say(lang, '관련 파일', 'related files'),
    availableChecks: say(lang, '검증 수단', 'checks')
  }
  return answer
    .replace(
      /\s*[(（]\s*[\x60'"]?(?:stack|projectGuides|possibleRelatedFiles|availableChecks)[\x60'"]?\s*[)）]/g,
      ''
    )
    .replace(
      /[\x60'"]?\b(projectGuides|possibleRelatedFiles|availableChecks)\b[\x60'"]?|\x60(stack)\x60/g,
      (_, key, stack) => names[key || stack]
    )
    .replace(/^\s*#{1,4}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .trim()
    .slice(0, 5400)
}
