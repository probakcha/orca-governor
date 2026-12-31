import { basename } from 'node:path'
import { checkCancelled } from './project.ts'
import { localSyntax } from './syntax.ts'
import type { Point, Link, LimitFact } from './syntax.ts'

export type Excerpt = { path: string; start: number; end: number; text: string; numbers?: number[] }
export type Candidate = { snippet: Excerpt; relevance: number; paired?: boolean }
type Target = { from: Point; end: number; extra: Excerpt }
export type ReviewEvidence = {
  analyzed: number
  parsed: number
  limits: LimitFact[]
  links: Link[]
  targets: Target[]
}
export const isTest = (path: string) => /(?:^|\/)(?:tests?\/|[^/]*\.(?:test|spec)\.)/i.test(path)
export const numbered = (f: Excerpt) =>
  f.text.split('\n').map((text, i) => ({ line: f.numbers?.[i] ?? f.start + i, text }))
export function ranges(f: Excerpt) {
  const chunks: { start: number; end: number }[] = []
  for (const { line } of numbered(f)) {
    const last = chunks.at(-1)
    if (last && line === last.end + 1) last.end = line
    else chunks.push({ start: line, end: line })
  }
  return (
    f.path + ':' + chunks.map((c) => (c.start === c.end ? c.start : c.start + '–' + c.end)).join(', ')
  )
}
export const visible = (s?: string) => !!s?.replace(/[\s…]/g, '')
const at = (path: string, line: number) => ({ path, line })
const covers = (p: Point, f: Excerpt) => f.path === p.path && f.start <= p.line && p.line <= f.end
const cut = (path: string, rows: string[], lines: Set<number>): Excerpt => {
  const numbers = [...lines].sort((a, b) => a - b)
  return {
    path,
    start: numbers[0],
    end: numbers[numbers.length - 1],
    text: numbers.map((i) => rows[i - 1]).join('\n'),
    numbers
  }
}

// The local inventory can be larger than the material sent to the helper.
// Budget reusable lines, including gaps, by file and keep their true line numbers.
export async function packEvidence(
  goal: string,
  found: Candidate[],
  content: Map<string, string>,
  rows: Map<string, string[]>,
  signal?: AbortSignal
): Promise<{ files: Excerpt[]; evidence: ReviewEvidence }> {
  const selected = new Map<string, Set<number>>()
  const syntax = await localSyntax(content, signal)
  checkCancelled(signal)
  const named = found.filter((h) => goal.toLowerCase().includes(basename(h.snippet.path).toLowerCase()))
  const narrow = named.length === 1
  let remaining = narrow ? 8000 : 12000
  const present = (p: Point) => !!selected.get(p.path)?.has(p.line)
  const valid = (p: Point) => visible(rows.get(p.path)?.[p.line - 1])
  function take(p: Point, allowance = remaining) {
    const text = rows.get(p.path)?.[p.line - 1]
    if (text === undefined || present(p)) return 0
    const bucket = selected.get(p.path)
    if (!bucket && (!visible(text) || selected.size >= 7)) return 0
    const cost = text.length + 1
    if (cost > Math.min(remaining, allowance)) return 0
    if (!bucket) selected.set(p.path, new Set())
    selected.get(p.path)!.add(p.line)
    remaining -= cost
    return cost
  }
  function around(p: Point, allowance: number, before = 5, after = 18) {
    if (!valid(p) || !allowance) return 0
    let used = take(p, allowance)
    if (!present(p)) return 0
    for (let d = 1; d <= Math.max(before, after) && used < allowance && remaining > 0; d++) {
      if (d <= before) used += take(at(p.path, p.line - d), allowance - used)
      if (d <= after) used += take(at(p.path, p.line + d), allowance - used)
    }
    return used
  }
  const code = found.filter((h) => content.has(h.snippet.path) && !isTest(h.snippet.path))
  const leads = (named.length ? named : code).slice(0, 2)
  const points = (h: Candidate) =>
    numbered(h.snippet)
      .filter((r) => visible(r.text))
      .map((r) => at(h.snippet.path, r.line))
  const focused = (p: Point) => leads.some((h) => covers(p, h.snippet))
  const local = syntax.limits
    .filter(
      (l) =>
        (focused(l.at) || (!named.length && l.parts.length > 1 && l.conditional)) &&
        l.parts.length <= 8 &&
        l.via.every(valid)
    )
    .sort((a, b) => Number(focused(b.at)) - Number(focused(a.at)) || b.parts.length - a.parts.length)
  // Never evict a user-pinned line to make room for a structural hint.
  for (const h of leads) for (const p of points(h)) take(p)
  const limits: LimitFact[] = []
  for (const limit of local) {
    if (limits.length === 2) break
    const needed = limit.via.filter((p) => !present(p))
    if (
      new Set([...selected.keys(), ...needed.map((p) => p.path)]).size > 5 ||
      needed.reduce((sum, p) => sum + rows.get(p.path)![p.line - 1].length + 1, 0) >
        Math.min(1900, remaining)
    )
      continue
    for (const p of needed) take(p)
    if (limit.via.every(present)) limits.push(limit)
  }
  const links = syntax.links
    .filter(
      (l) =>
        valid(l.to) &&
        valid(l.from) &&
        (focused(l.from) ||
          present(l.from) ||
          present(l.to) ||
          leads.some(
            (h) => h.snippet.path === l.to.path && h.snippet.start <= l.end && h.snippet.end >= l.to.line
          ))
    )
    .sort(
      (a, b) =>
        Number(present(b.from)) - Number(present(a.from)) ||
        Number(b.to.path !== b.from.path) - Number(a.to.path !== a.from.path)
    )
  // Pair a receiver with a real caller, prefer a related test, and reserve
  // space for guards or producer logic that could disprove the initial claim.
  const test = links.find((l) => isTest(l.from.path))
  const example = found.find(
    (h) =>
      isTest(h.snippet.path) &&
      leads.some(
        (l) => basename(l.snippet.path).split('.')[0] === basename(h.snippet.path).split('.')[0]
      )
  )
  if (test) {
    around(test.from, 900, 7, 9)
    around(test.to, 270, 0, 5)
  } else if (example) for (const p of points(example).slice(0, 18)) if (remaining > 5000) take(p)
  let pairBudget = 3000
  const pairs: Link[] = []
  for (const link of links) {
    if (isTest(link.from.path) || pairBudget <= 0) continue
    if (present(link.from) && present(link.to)) {
      pairs.push(link)
      continue
    }
    const cross = [link.from, link.to].filter((p) => !selected.has(p.path))
    if (selected.size + new Set(cross.map((p) => p.path)).size > 7) continue
    pairBudget -= around(link.from, Math.min(pairBudget, 400), 3, 4)
    pairBudget -= around(link.to, Math.min(pairBudget, 650), 0, 14)
    if (present(link.from) && present(link.to)) pairs.push(link)
  }
  let guards = 2200
  for (const l of limits) {
    for (const p of l.via) guards -= around(p, Math.min(guards, 190), 1, 3)
  }
  for (const link of pairs) {
    for (const line of link.guards.slice(0, 2))
      guards -= around(at(link.to.path, line), Math.min(guards, 365), 1, 5)
  }
  // Redistribute unused space across original matches, prioritizing coverage.
  for (const h of found) {
    if (!remaining) break
    const path = h.snippet.path
    if (!selected.has(path) && (remaining < 240 || (narrow && !h.paired))) continue
    if (isTest(path) && !named.includes(h)) continue
    if (!selected.has(path) && selected.size >= 7) continue
    const lines = numbered(h.snippet)
    if (!lines.some((r) => visible(r.text))) continue
    for (const row of lines) {
      if (remaining < row.text.length + 1) break
      take(at(path, row.line))
    }
  }
  const files = [...selected].map(([p, lines]) => cut(p, rows.get(p)!, lines))
  const shown = links.filter((l) => present(l.from) && present(l.to)).slice(0, 24)
  const targets: Target[] = []
  // A recheck can only see a previously unsent guard, test or caller in an
  // already selected file. The reply supplies no filesystem paths or queries.
  function target(from: Point, end: number, p: Point) {
    if (
      targets.length >= 24 ||
      !selected.has(p.path) ||
      present(p) ||
      !valid(p) ||
      targets.some((t) => covers(p, t.extra))
    )
      return
    const all = rows.get(p.path)!,
      lines = new Set<number>()
    let left = 1150
    for (const i of [
      p.line,
      p.line - 1,
      p.line - 2,
      ...Array.from({ length: 12 }, (_, i) => p.line + 1 + i)
    ]) {
      if (!selected.get(p.path)?.has(i) && all[i - 1] !== undefined && all[i - 1].length < left) {
        left -= all[i - 1].length + 1
        lines.add(i)
      }
    }
    if (lines.has(p.line)) targets.push({ from, end, extra: cut(p.path, all, lines) })
  }
  for (const link of links) {
    if (present(link.to)) target(link.to, link.end, link.from)
    for (const n of link.guards) {
      if (present(link.from)) target(link.from, link.from.line, at(link.to.path, n))
      if (present(link.to)) target(link.to, link.end, at(link.to.path, n))
    }
  }
  checkCancelled(signal)
  return {
    files,
    evidence: { limits, analyzed: found.length, parsed: syntax.parsed, links: shown, targets }
  }
}
