import { setImmediate as yieldTurn } from 'node:timers/promises'
import { posix } from 'node:path'
import { parse } from '../vendor/babel-parser/index.mjs'
import { checkCancelled } from './project.ts'

// This index lives only until the excerpt set has been assembled. No evaluation,
// project imports, tsconfig, plugins or language server. Follow only local,
// unambiguous bindings from the files already allowed for this question.
type Node = {
  type: string
  loc: { start: { line: number }; end: { line: number } }
  start: number
  end: number
  [key: string]: unknown
}
const node = (v: unknown): Node | undefined =>
  v && typeof v === 'object' && typeof (v as Node).type === 'string' ? (v as Node) : undefined
const children = (n: Node, k: string): Node[] =>
  Array.isArray(n[k]) ? n[k].filter((v): v is Node => !!node(v)) : []
const name = (n?: Node): string => (n?.type === 'Identifier' && typeof n.name === 'string' ? n.name : '')
const lineOf = (n: Node) => n.loc.start.line
const member = (n?: Node) =>
  n?.type === 'MemberExpression' && !n.computed ? name(node(n.property)) : ''
const keyOf = (n?: Node): string =>
  name(n) || (member(n) && name(node(n!.object)) ? name(node(n!.object)) + '.' + member(n) : '')
const isFn = (n: Node) =>
  /^(?:Function(?:Expression|Declaration)|ArrowFunctionExpression|ObjectMethod|ClassMethod)$/.test(
    n.type
  )
const wrap = (n: Node) =>
  ['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'ParenthesizedExpression'].includes(
    n.type
  )
function shape(n?: Node): string {
  if (!n) return ''
  if (n.type === 'TSTypeAnnotation') return shape(node(n.typeAnnotation))
  if (n.type !== 'TSTypeReference') return ''
  const id = name(node(n.typeName))
  return id === 'Promise' ? shape(children(node(n.typeParameters) || n, 'params')[0]) : id
}
export type Point = { path: string; line: number }
export type LimitFact = {
  at: Point
  end: number
  limit: number
  upper: number
  parts: number[]
  via: Point[]
  conditional: boolean
}
type Binding = { value: Node; at: Node; shape: string; constant: boolean }
type Scope = {
  path: string
  name: string
  parent?: Scope
  at: Node
  result: string
  bindings: Map<string, Binding | null>
  writes: Map<string, Binding | null>
  escaped: Set<string>
  unsafe: Set<string>
  returns: Node[]
  calls: { id: string; line: number }[]
  guards: number[]
  slices: Node[]
  imports: Map<string, { from: string; symbol: string }>
  types: Map<string, string>
}
function scope(path: string, n: Node, id = '', parent?: Scope): Scope {
  return {
    path,
    name: id,
    parent,
    at: n,
    result: shape(node(n.returnType)),
    bindings: new Map(),
    writes: new Map(),
    escaped: new Set(),
    unsafe: new Set(),
    returns: [],
    calls: [],
    guards: [],
    slices: [],
    imports: parent?.imports || new Map(),
    types: parent?.types || new Map()
  }
}
function put(m: Map<string, Binding | null>, id: string, b: Binding) {
  if (id) m.set(id, m.has(id) ? null : b)
}
const simpleMethods = new Set([
  'filter',
  'map',
  'slice',
  'includes',
  'some',
  'every',
  'find',
  'indexOf',
  'at',
  'join',
  'reduce',
  'forEach',
  'has',
  'get'
])
function program(path: string, text: string) {
  return node(
    parse(text, {
      sourceType: 'unambiguous',
      attachComment: false,
      plugins: [
        ...(/\.([cm]?ts|tsx)$/i.test(path) ? ['typescript'] : []),
        ...(/\.[cm]?jsx?$|\.tsx$/i.test(path) ? ['jsx'] : [])
      ]
    }).program
  )!
}

// Resolve only a unique, single-line UI constant. Comments, computed values,
// nested declarations and duplicated labels cannot establish this fact.
export function labelLine(path: string, text: string, value: string): number | undefined {
  if (!/\.[cm]?[jt]sx?$/i.test(path) || !text || text.indexOf(value) !== text.lastIndexOf(value)) return
  try {
    for (const statement of children(program(path, text), 'body')) {
      const decl = statement.type === 'ExportNamedDeclaration' ? node(statement.declaration) : statement
      if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue
      const vars = children(decl, 'declarations')
      if (
        vars.length !== 1 ||
        !/(?:label|caption|title|message|text|placeholder|copy|button)$/i.test(name(node(vars[0].id)))
      )
        continue
      const literal = node(vars[0].init)
      if (
        literal?.type === 'StringLiteral' &&
        literal.value === value &&
        literal.loc.start.line === literal.loc.end.line &&
        text.slice(literal.start + 1, literal.end - 1) === value
      )
        return lineOf(literal)
    }
  } catch {
    // Let the normal question path handle unsupported syntax.
  }
}
function index(path: string, text: string) {
  const tree = program(path, text)
  const root = scope(path, tree),
    scopes = [root]
  let count = 0
  function visit(n: Node, s: Scope, parent?: Node, depth = 0) {
    if (++count > 42000 || depth > 140 || scopes.length > 1500) throw Error('COMPLEX')
    const t = n.type
    if (t.startsWith('TS') && !wrap(n)) return
    if (t === 'ImportDeclaration') {
      const spec = node(n.source)?.value
      if (typeof spec === 'string' && spec.startsWith('.')) {
        const from = posix.normalize(posix.join(posix.dirname(path), spec))
        for (const sp of children(n, 'specifiers')) {
          const local = name(node(sp.local)),
            symbol = name(node(sp.imported)) || 'default'
          s.types.set(local, stem(from) + '#' + symbol)
          if (sp.importKind !== 'type' && n.importKind !== 'type') s.imports.set(local, { from, symbol })
        }
      }
    }
    if (isFn(n)) {
      const id =
        name(node(n.id)) ||
        name(node(n.key)) ||
        (parent?.type === 'VariableDeclarator' ? name(node(parent.id)) : '')
      s = scope(path, n, id, s)
      scopes.push(s)
      for (const p of children(n, 'params')) {
        const param = p.type === 'AssignmentPattern' ? node(p.left)! : p
        put(s.bindings, name(param), {
          at: param,
          value: param,
          constant: false,
          shape: shape(node(param.typeAnnotation))
        })
      }
      const body = node(n.body)
      if (body && body.type !== 'BlockStatement') s.returns.push(body)
    }
    const at = lineOf(n)
    if (t === 'VariableDeclarator') {
      const id = node(n.id),
        init = node(n.init)
      // Aliases can mutate a value without writing to the original binding.
      if (init && (init.type === 'Identifier' || init.type === 'MemberExpression') && keyOf(init))
        s.escaped.add(keyOf(init))
      if (init && id)
        put(s.bindings, name(id), {
          value: init,
          at: n,
          shape: shape(node(id.typeAnnotation)),
          constant: parent?.kind === 'const'
        })
      else if (name(id)) s.unsafe.add(name(id))
    } else if (
      t === 'AssignmentExpression' ||
      t === 'UpdateExpression' ||
      (t === 'UnaryExpression' && n.operator === 'delete')
    ) {
      const left = node(n.left) || node(n.argument),
        id = keyOf(left),
        right = node(n.right)
      if (member(left) && id && n.operator === '=' && right)
        put(s.writes, id, { value: right, at: n, shape: '', constant: true })
      else if (id) s.unsafe.add(id)
      if (left?.type === 'MemberExpression') {
        const object = keyOf(node(left.object))
        if (object && (!member(left) || member(left) === 'length')) s.unsafe.add(object)
      }
    } else if (t === 'ReturnStatement' && node(n.argument)) {
      s.returns.push(node(n.argument)!)
    } else if (t === 'CallExpression' || t === 'OptionalCallExpression' || t === 'NewExpression') {
      const callee = node(n.callee),
        id = name(callee),
        method = member(callee)
      if (id) s.calls.push({ id, line: at })
      if (method === 'slice' && t === 'CallExpression') s.slices.push(n)
      const target = keyOf(node(callee?.object))
      if (target && !simpleMethods.has(method)) s.unsafe.add(target)
      for (const arg of children(n, 'arguments')) {
        const ref = keyOf(arg)
        if (ref && !simpleMethods.has(method) && id !== 'Set') s.escaped.add(ref)
      }
    }
    if (
      t === 'IfStatement' ||
      t === 'ThrowStatement' ||
      t === 'ConditionalExpression' ||
      t === 'SwitchCase'
    )
      s.guards.push(at)
    for (const k in n) {
      if (
        /^(?:loc|leadingComments|innerComments|trailingComments|extra|typeAnnotation|returnType|typeParameters)$/.test(
          k
        )
      )
        continue
      const v = n[k]
      if (Array.isArray(v)) {
        for (const c of v) if (node(c)) visit(c, s, n, depth + 1)
      } else if (node(v)) visit(v as Node, s, n, depth + 1)
    }
  }
  visit(tree, root)
  // A write in a nested callback can invalidate an outer value too.
  for (const s of scopes) {
    for (const id of [...s.unsafe, ...s.escaped, ...s.writes.keys()]) {
      const root = id.split('.')[0]
      for (let p = s.parent; p && !s.bindings.has(root); p = p.parent) {
        if (s.escaped.has(id)) p.escaped.add(id)
        else p.unsafe.add(id)
        if (p.bindings.has(root)) break
      }
    }
  }
  return scopes
}
function lookup(s: Scope, id: string): { scope: Scope; binding: Binding } | undefined {
  for (let cur: Scope | undefined = s; cur; cur = cur.parent) {
    if (cur.unsafe.has(id)) return
    if (cur.bindings.has(id)) {
      const binding = cur.bindings.get(id)
      return binding ? { scope: cur, binding } : undefined
    }
  }
}
type Bound = { upper: number; via: Point[]; parts: number[]; conditional: boolean }
const point = (s: Scope, n: Node): Point => ({ path: s.path, line: lineOf(n) })
const bounded = (upper: number, s: Scope, n: Node, conditional = false): Bound => ({
  upper,
  via: [point(s, n)],
  parts: [upper],
  conditional
})
function add(b: Bound | undefined, s: Scope, n: Node, conditional = false): Bound | undefined {
  return b && { ...b, via: [point(s, n), ...b.via], conditional: b.conditional || conditional }
}
function uniquePoints(items: Point[]) {
  const seen = new Set<string>()
  return items.filter((p) => {
    const key = p.path + ':' + p.line
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
export type Link = { from: Point; to: Point; end: number; guards: number[] }
export type Syntax = { parsed: number; limits: LimitFact[]; links: Link[] }
const stem = (p: string) => p.replace(/\.[cm]?[jt]sx?$/i, '')
export async function localSyntax(inputs: Map<string, string>, signal?: AbortSignal): Promise<Syntax> {
  const typeKey = (s: Scope, id: string) => s.types.get(id) || stem(s.path) + '#' + id
  const scopes: Scope[] = []
  let parsed = 0,
    bytes = 0
  for (const [path, text] of inputs) {
    checkCancelled(signal)
    if (!/\.[cm]?[jt]sx?$/i.test(path) || text.length > 160000 || bytes + text.length > 1600000) continue
    if (parsed % 4 === 0) await yieldTurn()
    checkCancelled(signal)
    bytes += text.length
    try {
      scopes.push(...index(path, text))
      parsed++
    } catch {
      /* Unsupported syntax stays eligible for sanitized text excerpts. */
    }
    checkCancelled(signal)
  }
  const functions = new Map<string, Scope[]>(),
    outputs = new Map<string, Scope[]>()
  for (const s of scopes) {
    if (s.name) {
      if (!functions.has(s.name)) functions.set(s.name, [])
      functions.get(s.name)!.push(s)
    }
    if (s.result) {
      const key = typeKey(s, s.result)
      if (!outputs.has(key)) outputs.set(key, [])
      outputs.get(key)!.push(s)
    }
  }
  const resolve = (s: Scope, id: string) => {
    if (!id) return
    const ref = s.imports.get(id)
    for (let p: Scope | undefined = s; p; p = p.parent) {
      const local = p.bindings.get(id)
      if (p.bindings.has(id) && (ref || !local || !isFn(local.value))) return
    }
    const matches = (functions.get(ref?.symbol || id) || []).filter((f) =>
      ref
        ? stem(f.path) === stem(ref.from) || stem(f.path) === stem(ref.from) + '/index'
        : f.path === s.path
    )
    return matches.length === 1 ? matches[0] : undefined
  }
  const links: Link[] = [],
    limits: LimitFact[] = []
  let fuel = 15000
  function cap(s: Scope, n: Node | undefined, d: number): Bound | undefined {
    if (!n || --fuel < 0 || d > 12) return
    if (n.type === 'NumericLiteral' && Number.isSafeInteger(n.value) && Number(n.value) >= 0)
      return bounded(Number(n.value), s, n)
    if (n.type === 'Identifier') {
      const ref = lookup(s, name(n))
      if (ref?.binding.constant && ref.binding.at.start < n.start)
        return add(cap(ref.scope, ref.binding.value, d + 1), ref.scope, ref.binding.at)
    }
    if (n.type === 'ConditionalExpression') {
      const a = cap(s, node(n.consequent), d + 1),
        b = cap(s, node(n.alternate), d + 1)
      if (a && b)
        return { ...bounded(Math.max(a.upper, b.upper), s, n), via: [point(s, n), ...a.via, ...b.via] }
    }
  }
  function field(s: Scope, prop: string, d: number): Bound | undefined {
    if (--fuel < 0 || d > 16) return
    // Only use the observed property on a producer's return. A separate
    // return path or other callers are never certified by this inference.
    const candidates: Bound[] = []
    for (const ret of s.returns) {
      const id = name(ret)
      const obj = id ? s.bindings.get(id)?.value : ret
      const value =
        obj?.type === 'ObjectExpression'
          ? children(obj, 'properties').find((p) => !p.computed && name(node(p.key)) === prop)
          : undefined
      const write = id ? s.writes.get(id + '.' + prop) : undefined
      if (value && obj && !write) {
        const items = children(obj, 'properties')
        if (
          items.some((p) => p.type === 'SpreadElement' || p.computed) ||
          items.filter((p) => name(node(p.key)) === prop).length !== 1
        )
          return
      }
      if (id && (s.unsafe.has(id) || s.unsafe.has(id + '.' + prop) || s.escaped.has(id + '.' + prop)))
        return
      if (id && s.writes.has(id + '.' + prop) && !write) return
      if (!write && !value) continue
      if (write) {
        const body = node(s.at.body)
        // A conditional or loop can leave the initial value intact.
        if (
          !body ||
          write.at.start >= ret.start ||
          !children(body, 'body').some(
            (st) => st.type === 'ExpressionStatement' && st.expression === write.at
          )
        )
          return
      }
      const v = write?.value || node(value?.value)
      if (!v) return
      const b = add(bound(s, v, d + 1), s, write?.at || value!, true)
      if (!b) return
      candidates.push(b)
    }
    return candidates.length === 1 ? candidates[0] : undefined
  }
  function bound(s: Scope, n: Node | undefined, d: number): Bound | undefined {
    if (!n || --fuel < 0 || d > 16) return
    if (wrap(n)) return bound(s, node(n.expression), d + 1)
    if (n.type === 'ArrayExpression') {
      const items = children(n, 'elements')
      if (!Array.isArray(n.elements) || items.length !== n.elements.length) return
      const terms: Bound[] = []
      let normal = 0
      for (const item of items) {
        if (item.type !== 'SpreadElement') {
          normal++
          continue
        }
        const b = bound(s, node(item.argument), d + 1)
        if (!b) return
        terms.push(b)
      }
      if (normal || !terms.length) terms.push(bounded(normal, s, n))
      const upper = terms.reduce((a, b) => a + b.upper, 0)
      if (!Number.isSafeInteger(upper)) return
      return {
        upper,
        via: [point(s, n), { path: s.path, line: n.loc.end.line }, ...terms.flatMap((b) => b.via)],
        parts: terms.flatMap((t) => t.parts),
        conditional: terms.some((t) => t.conditional)
      }
    }
    if (n.type === 'Identifier') {
      const ref = lookup(s, name(n))
      if (!ref?.binding.constant || ref.scope.escaped.has(name(n)) || ref.binding.at.start >= n.start)
        return
      return add(bound(ref.scope, ref.binding.value, d + 1), ref.scope, ref.binding.at, ref.scope !== s)
    }
    if (n.type === 'NewExpression' && name(node(n.callee)) === 'Set' && !lookup(s, 'Set')) {
      return bound(s, children(n, 'arguments')[0], d + 1)
    }
    if (n.type === 'CallExpression') {
      const f = node(n.callee),
        method = member(f),
        args = children(n, 'arguments')
      if (method === 'slice' && args.length === 2 && node(args[0])?.value === 0) {
        const size = cap(s, args[1], 0)
        return size && { ...size, conditional: true, via: [point(s, n), ...size.via] }
      }
      if (method === 'filter' || method === 'map')
        return add(bound(s, node(f?.object), d + 1), s, n, true)
    }
    if (n.type === 'MemberExpression' && member(n)) {
      const id = name(node(n.object)),
        prop = member(n)
      if (
        !id ||
        s.unsafe.has(id + '.' + prop) ||
        s.escaped.has(id + '.' + prop) ||
        s.writes.has(id + '.' + prop)
      )
        return
      const ref = lookup(s, id)
      if (!ref) return
      let init = ref.binding.value
      if (init.type === 'AwaitExpression') init = node(init.argument)!
      const producer = init.type === 'CallExpression' ? resolve(s, name(node(init.callee))) : undefined
      if (producer) return add(field(producer, prop, d + 1), s, ref.binding.at, true)
      if (ref.binding.shape && !ref.binding.constant) {
        const sources = outputs.get(typeKey(ref.scope, ref.binding.shape))
        if (sources?.length === 1) return add(field(sources[0], prop, d + 1), s, ref.binding.at, true)
      }
    }
  }
  for (const s of scopes) {
    checkCancelled(signal)
    for (const call of s.calls) {
      if (links.length >= 5000) break
      const f = resolve(s, call.id)
      if (f && f !== s)
        links.push({
          from: { path: s.path, line: call.line },
          to: point(f, f.at),
          end: f.at.loc.end.line,
          guards: f.guards.slice(0, 30)
        })
    }
    const slicePoint = (n: Node) => point(s, node(node(n.callee)?.property) || n)
    const times = new Map<number, number>()
    for (const n of s.slices) {
      const at = slicePoint(n).line
      times.set(at, (times.get(at) || 0) + 1)
    }
    for (const n of s.slices) {
      const at = slicePoint(n)
      if (times.get(at.line) !== 1) continue
      if (limits.length >= 100 || fuel <= 0) break
      const args = children(n, 'arguments')
      if (
        args.length !== 2 ||
        args[1].type !== 'NumericLiteral' ||
        args[0].type !== 'NumericLiteral' ||
        args[0].value !== 0
      )
        continue
      const size = cap(s, args[1], 0)
      if (!size) continue
      const input = bound(s, node(node(n.callee)?.object), 0)
      if (!input) continue
      const via = uniquePoints([...input.via, ...size.via])
      if (via.length > 20) continue
      limits.push({
        at,
        end: at.line,
        limit: size.upper,
        upper: input.upper,
        parts: input.parts,
        via,
        conditional: input.conditional
      })
    }
  }
  return { parsed, links, limits }
}
