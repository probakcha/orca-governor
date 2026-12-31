// The panel stores text and display links only. Plans, agent sessions and
// verified suggestions are owned and revalidated by the worker.
window.createGovernorTasks = ({ t, esc, button, fold, send, warn }) => {
  const empty = () => ({ v: 1, mode: 'auto', last: { ask: '', plan: '', auto: '' }, items: [] })
  const fresh = () => window.crypto.randomUUID()
  const bytes = (x) => new Blob([JSON.stringify(x)]).size
  const pending = new Set()
  let doc = empty(),
    lease,
    warning = '',
    loading = false
  let listing = false,
    remove = ''
  const live = new Map()
  const find = (id) => doc.items.find((r) => r.id === id)
  const current = (tab = doc.mode) => find(doc.last[tab])
  const modeName = (mode) =>
    mode === 'ask' ? t('질문', 'Ask') : mode === 'plan' ? t('계획', 'Plan') : t('자동', 'Auto')
  const kindName = (r) =>
    r.kind === 'draft'
      ? t('초안', 'Draft')
      : r.kind === 'answer'
        ? t('답변', 'Answer')
        : r.kind === 'run'
          ? t('실행', 'Run')
          : t('계획', 'Plan')
  const byTime = (a, b) => b.at - a.at
  const groups = () => {
    const grouped = new Map()
    for (const r of [...doc.items].sort(byTime)) {
      if (!grouped.has(r.group)) grouped.set(r.group, [])
      grouped.get(r.group).push(r)
    }
    return grouped
  }
  function prune(ids) {
    for (const id of ids) live.delete(id)
    doc.items = doc.items.filter((row) => !ids.has(row.id))
    for (const mode of Object.keys(doc.last)) if (ids.has(doc.last[mode])) doc.last[mode] = ''
    for (const r of doc.items) if (ids.has(r.replaced)) delete r.replaced
  }
  // Drop old groups as a unit. The currently open inputs and their original
  // questions take precedence, including during a transfer that can be undone.
  function compact() {
    const tooLarge = () => doc.items.length > 36 || bytes(doc) > 190 * 1024
    if (!tooLarge()) return
    const pinned = new Set(Object.values(doc.last).filter(Boolean))
    for (const id of [...pinned]) {
      const prior = find(id)?.replaced
      if (prior) pinned.add(prior)
    }
    for (const id of pinned) {
      const r = find(id)
      if (r?.parent) pinned.add(r.parent)
      if (r) pinned.add(r.group)
    }
    for (const rows of [...groups().values()].reverse()) {
      if (rows.some((r) => pinned.has(r.id))) continue
      prune(new Set(rows.map((r) => r.id)))
      doc.trimmed = true
      if (!tooLarge()) return
    }
    for (const row of [...doc.items].sort(byTime).reverse()) {
      if (pinned.has(row.id)) continue
      for (const child of doc.items) if (child.parent === row.id) child.parent = child.group
      prune(new Set([row.id]))
      doc.trimmed = true
      if (!tooLarge()) return
    }
    for (const r of [...doc.items].sort(byTime).reverse()) {
      if (r.output?.length > 3500) {
        r.output = r.output.slice(0, 3500)
        r.trimmed = doc.trimmed = true
        if (!tooLarge()) return
      }
    }
  }
  function notify(message = '') {
    warning = message
    warn(message)
  }
  function reset() {
    lease = null
    doc = empty()
    live.clear()
    loading = listing = false
    remove = ''
    notify()
  }
  async function open(workspace, valid) {
    reset()
    loading = true
    const target = { workspace: workspace.id, branch: workspace.branch || '' }
    try {
      // Fast tab changes can race a final save sent just before unmount.
      await Promise.allSettled([...pending])
      if (!valid()) return
      const data = await send('taskOpen', target)
      if (!valid()) return
      if (!data?.session) throw Error('TASKS_INVALID')
      lease = { ...target, session: data.session, revision: data.revision, stored: data.stored }
      if (data.state) doc = data.state
    } catch (e) {
      if (!valid()) return
      if (e.message === 'FOCUS_CHANGED') throw e
      notify(e.message || 'TASKS_INVALID')
    } finally {
      if (valid()) loading = false
    }
  }
  // At most one worker write is in flight per panel lease. Keystrokes
  // arriving while it is pending are condensed into the newest snapshot.
  function save(store) {
    if (loading || !lease) return
    compact()
    const l = lease
    if (typeof store === 'boolean') l.preference = store
    l.dirty = true
    if (l.writing) return l.writing
    async function flush() {
      while (l.dirty) {
        l.dirty = false
        const preference = l.preference
        delete l.preference
        const { workspace, branch, session, revision } = l
        try {
          const saved = await send('taskSave', {
            workspace,
            branch,
            session,
            revision,
            ...(preference !== undefined ? { store: preference } : {}),
            state: JSON.parse(JSON.stringify(l.state))
          })
          l.revision = saved.revision
          l.stored = saved.stored
          if (l === lease && warning) notify()
        } catch (e) {
          if (l === lease) notify(e.message || 'TASKS_SAVE')
        }
      }
    }
    l.state = doc
    const writing = flush().finally(() => {
      l.writing = null
      pending.delete(writing)
      if (l === lease && l.dirty) save()
    })
    l.writing = writing
    pending.add(writing)
    return writing
  }
  function select(mode, id = doc.last[mode]) {
    doc.mode = mode
    doc.last[mode] = id || ''
    listing = false
    remove = ''
    return current()
  }
  function create(mode, input, fields = {}) {
    const id = fresh()
    const row = { id, mode, input, at: Date.now(), kind: 'draft', group: id, ...fields }
    doc.items.push(row)
    return select(mode, id)
  }
  function edit(mode, input, undo, expanded, force = false) {
    let row = current(mode)
    if (
      !force &&
      row &&
      row.input === input &&
      (row.undo || '') === undo &&
      (row.expanded || '') === expanded
    )
      return row
    if (!input && !undo && !force && !row?.linked) {
      if (row?.kind === 'draft' && !row.parent) prune(new Set([row.id]))
      select(mode, '')
      return
    }
    if (!row || row.kind !== 'draft') {
      const source = row?.linked && find(row.parent)
      row = create(
        mode,
        input,
        source
          ? {
              group: row.group,
              parent: source.id,
              linked: true,
              instruction: row.instruction,
              selected: row.selected,
              scope: row.scope,
              restricted: row.restricted
            }
          : {}
      )
    }
    row.input = input
    row.at = Date.now()
    row.undo = undo || undefined
    row.expanded = expanded || undefined
    return row
  }
  function recordInfo(row, p) {
    const r = p.plan.plannerRoute
    row.meta = [r?.name, r?.model, r?.effort].filter(Boolean).join(' · ').slice(0, 1000)
    row.trace = p.plan.followUp?.flow || p.plan.traceId || undefined
    row.tokens = p.plan.measuredTokens || undefined
    row.local = !!p.plan.localCheck
  }
  function answer(mode, input, undo, expanded, p, trace, next) {
    const row = edit(mode, input, undo, expanded, true)
    row.kind = 'answer'
    row.at = Date.now()
    row.output = (p.plan.note || p.plan.answer || p.plan.question || '').slice(0, 48000)
    row.trimmed = row.output.length < (p.plan.note || p.plan.answer || '').length
    recordInfo(row, p)
    if (next) {
      row.suggested = true
      row.ticket = next.token
      row.selected = next.leads.map((_, i) => i)
      row.instruction = next.instruction
    }
    live.set(row.id, { p, trace, next })
    save()
    return row
  }
  function suggestion(step, details) {
    const row = current()
    if (row?.kind !== 'answer' || row.ticket !== step.next.token) return
    row.selected = [...step.selected]
    row.instruction = step.instruction
    row.details = details
    save()
  }
  function transfer(mode, step) {
    const from = current()
    if (!from?.ticket || from.ticket !== step.next.token || from.input !== step.input)
      throw Error('STALE_NEXT')
    const old = current(mode)
    const { instruction, selected, next } = step
    const same = doc.items
      .filter(
        (r) =>
          r.mode === mode &&
          r.linked &&
          r.parent === from.id &&
          r.instruction === instruction &&
          JSON.stringify(r.selected) === JSON.stringify(selected) &&
          (r.kind === 'draft' || (r.kind === 'plan' && r.ref === doc.seenPlan))
      )
      .sort(byTime)[0]
    if (same) {
      select(mode, same.id)
      same.fold = false
      if (old && old.id !== same.id) same.replaced = old.id
    } else {
      create(mode, instruction, {
        parent: from.id,
        group: from.group,
        linked: true,
        selected: [...selected],
        instruction,
        scope: selected
          .map((i) => next.leads[i].title + ' · ' + next.leads[i].refs.join(', '))
          .join('\n')
          .slice(0, 2000),
        restricted: next.readOnly,
        replaced: old?.id
      })
    }
    save()
  }
  function planText(p) {
    const lines = [
      p.plan.brief,
      p.plan.question,
      ...(p.tasks || []).map((part, i) =>
        [
          i + 1 + '. ' + part.title,
          part.work,
          [part.route?.name, part.route?.model, part.route?.effort].filter(Boolean).join(' · '),
          ...(part.files || []),
          ...(part.tests || [])
        ]
          .filter(Boolean)
          .join('\n')
      ),
      ...(p.plan.acceptance || []),
      ...(p.reviews || []),
      ...(p.blocks || [])
    ]
    return lines.filter(Boolean).join('\n\n')
  }
  function plan(p, mode, input, undo, expanded, origin, adopt = true) {
    const prior = current(mode)
    const previousMode = doc.mode
    const row = origin
      ? create(mode, input, { group: origin.group, parent: origin.id })
      : !adopt
        ? create(mode, input)
        : edit(mode, input, undo, expanded, true)
    row.kind = 'plan'
    row.at = Date.now()
    row.ref = p.key
    const body = planText(p)
    row.output = body.slice(0, 48000)
    row.trimmed = body.length > row.output.length
    delete row.replaced
    recordInfo(row, p)
    doc.seenPlan = p.key
    if (!adopt) {
      doc.last[mode] = prior?.id || row.id
      doc.mode = previousMode
    }
    save()
    return row
  }
  function sync(book, workspace, focusRun = false) {
    if (!workspace || book.damage || loading) return false
    const p = book.preview,
      r = book.run
    let changed = false
    if (p && p.key !== doc.seenPlan && (p.branch === undefined || p.branch === workspace.branch)) {
      const first = doc.items.length === 0 && !doc.seenPlan && !doc.seenRun
      const tab = p.mode === 'auto' ? 'auto' : 'plan'
      plan(p, tab, p.plan.goal, '', '', null, first)
      changed = first
    }
    if (!r || (r.preview?.branch !== undefined && r.preview.branch !== workspace.branch)) return changed
    let row = doc.items.find((item) => item.kind === 'run' && item.ref === r.id)
    if (!row && (doc.seenRun !== r.id || focusRun || r.recovery)) {
      const origin = doc.items.find((item) => item.kind === 'plan' && item.ref === r.preview?.key)
      const oldMode = doc.mode,
        old = doc.last.auto
      const first = !doc.items.length && !doc.seenRun
      row = create('auto', r.preview.plan.goal, {
        ...(origin ? { group: origin.group, parent: origin.id } : {}),
        ...(old && origin?.id !== old && find(old)?.kind === 'draft' ? { replaced: old } : {}),
        kind: 'run',
        ref: r.id
      })
      doc.seenRun = r.id
      if (focusRun || first || r.recovery) changed = true
      else {
        doc.mode = oldMode
        doc.last.auto = old || row.id
      }
    }
    if (!row) return changed
    if (focusRun && current() !== row) {
      select('auto', row.id)
      changed = true
    }
    const body = [
      r.status,
      ...(r.results || []).map((result) =>
        [
          result.summary,
          ...(result.evidence || []).map((c) => (c.ok ? '✓ ' : '× ') + c.name),
          ...(result.decisions || []),
          result.next
        ]
          .filter(Boolean)
          .join('\n')
      )
    ]
      .filter(Boolean)
      .join('\n\n')
    if (row.phase !== r.phase || row.output !== body.slice(0, 48000) || changed) {
      row.at = Date.now()
      row.phase = r.phase
      row.output = body.slice(0, 48000)
      row.trimmed = body.length > row.output.length
      row.meta = [r.route?.name, r.route?.model, r.route?.effort]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 1000)
      row.trace = r.preview.plan.followUp?.flow || r.preview.plan.traceId || r.id
      save()
    }
    return changed
  }
  function listHtml(book) {
    const html = []
    const currentId = current()?.id
    for (const [group, rows] of groups()) {
      const title = (find(group)?.input || rows[0].input || '').split('\n')[0]
      const stamp = new Date(rows[0].at).toLocaleString(t('ko-KR', 'en-US'), {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
      const locked = rows.some((r) => r.kind === 'run' && r.ref === book.run?.id && !!book.run?.recovery)
      const deleteBar =
        remove === group
          ? '<div class="erase-confirm"><p class="muted note">' +
            t(
              '이 묶음의 입력과 결과, 대기 중인 계획을 삭제합니다. 실행·사용량 기록은 별도로 유지됩니다.',
              'Remove these inputs, results and any pending plan. Execution and usage records are kept separately.'
            ) +
            '</p><div class="line end">' +
            button('task-keep', t('취소', 'Cancel'), 'bare') +
            button('task-confirm', t('기록 삭제', 'Delete group'), 'danger') +
            '</div></div>'
          : ''
      html.push(
        '<article class="journal-group"><div class="line spread"><time>' +
          esc(stamp) +
          '</time>' +
          (locked
            ? ''
            : '<button class="bare delete-task" data-erase="' +
              esc(group) +
              '">' +
              t('삭제', 'Delete') +
              '</button>') +
          '</div><h3>' +
          esc(title.slice(0, 115)) +
          '</h3>' +
          rows
            .slice()
            .reverse()
            .map((r) => {
              const route = [
                r.meta,
                r.local
                  ? t('로컬', 'Local')
                  : r.tokens
                    ? Number(r.tokens).toLocaleString() + t(' 토큰', ' tokens')
                    : ''
              ]
                .filter(Boolean)
                .join(' · ')
              const name =
                r.kind === 'draft'
                  ? modeName(r.mode) + ' · ' + kindName(r)
                  : r.kind === 'plan' && r.mode === 'auto'
                    ? t('자동 · 계획', 'Auto · Plan')
                    : kindName(r)
              return (
                '<button class="journal-step" data-entry="' +
                esc(r.id) +
                '" aria-current="' +
                (r.id === currentId) +
                '">' +
                '<span class="step-name">' +
                esc(name) +
                '</span><span class="step-body"><span class="clip">' +
                esc(
                  (r.kind === 'draft' && rows.length === 1
                    ? t('이어서 작성', 'Continue writing')
                    : r.kind === 'draft'
                      ? r.input
                      : r.output || r.input
                  ).slice(0, 180)
                ) +
                '</span>' +
                (route ? '<small class="clip">' + esc(route) + '</small>' : '') +
                '</span><span aria-hidden="true">›</span></button>'
              )
            })
            .join('') +
          deleteBar +
          '</article>'
      )
    }
    const title = t('작업 기록', 'Task history')
    const storeHelp = t(
      '현재 작업 공간과 브랜치의 입력·답변·계획·실행 요약을 로컬에 저장합니다. 민감한 내용은 제외하세요. 끄면 이 보관본을 삭제합니다.',
      'Save drafts, answers, plans and run summaries locally for this workspace and branch. Avoid sensitive text. Turning this off deletes this copy.'
    )
    return (
      '<div class="line spread"><h1>' +
      title +
      '</h1>' +
      button('task-history', t('편집기로', 'To editor'), 'bare') +
      '</div>' +
      '<p class="muted note">' +
      t('기록을 열어도 모델을 호출하지 않습니다.', 'Opening a record uses no model calls.') +
      '</p>' +
      (lease
        ? '<details class="journal-prefs"><summary>' +
          (lease.stored
            ? t('이 브랜치에 로컬 저장 중', 'Saved locally for this branch')
            : t('임시 보관 · 로컬 저장 설정', 'Temporary · Storage options')) +
          '</summary><p class="muted note">' +
          t(
            '기본은 워커 메모리에 최대 30분간 임시 보관합니다. Orca를 종료하면 사라집니다.',
            'By default, the worker keeps a temporary copy for up to 30 minutes of inactivity. It is lost on exit.'
          ) +
          '</p><p class="muted note">' +
          storeHelp +
          '</p><label class="line"><input type="checkbox" id="keepTasks"' +
          (lease.stored ? ' checked' : '') +
          '>' +
          t('다음에 Orca를 열 때도 유지', 'Keep across Orca restarts') +
          '</label></details>'
        : '') +
      (doc.trimmed
        ? '<p class="notice">' +
          t(
            '용량 한도로 일부 이전 기록을 줄였습니다.',
            'Some older history was shortened to fit the storage limit.'
          ) +
          '</p>'
        : '') +
      (html.join('') ||
        '<p class="journal-empty">' +
          t('여기에 초안과 완료한 작업이 쌓입니다.', 'Drafts and completed work will appear here.') +
          '</p>')
    )
  }
  function connection(row, expired) {
    if (!row) return ''
    const parts = []
    if (row.linked) {
      const root = find(row.parent)
      const original = root?.undo && root.input === root.expanded ? root.undo : root?.input
      parts.push(
        '<div class="line spread wrap">' +
          fold(
            t('질문에서 이어짐', 'From Ask'),
            '<p class="pre">' +
              esc(original) +
              '</p>' +
              (row.scope ? '<p class="pre">' + esc(row.scope) + '</p>' : '')
          ) +
          button('task-detach', t('연결 해제', 'Detach'), 'bare') +
          '</div>'
      )
      if (expired)
        parts.push(
          '<p class="muted note">' +
            t(
              '연결이 만료되었습니다. 다시 질문하거나 연결을 해제하고 새 요청을 작성하세요.',
              'Link expired. Ask again, or detach and write an independent request.'
            ) +
            '</p>'
        )
      else if (row.restricted && row.kind === 'draft')
        parts.push(
          '<p class="muted note">' +
            t(
              '점검 전용 질문입니다. 수정 전 승인이 필요합니다.',
              'Read-only question. Changes require approval.'
            ) +
            '</p>'
        )
    }
    if (row.replaced && find(row.replaced)) {
      parts.push(
        '<div class="line spread wrap"><span>' +
          t('기존 내용은 기록에 있습니다.', 'Previous text kept in history.') +
          '</span>' +
          button('task-undo', t('되돌리기', 'Undo'), 'bare') +
          '</div>'
      )
    }
    return parts.join('')
  }
  function archive(row) {
    const title = kindName(row)
    return (
      '<div class="box"><div class="line spread"><h2>' +
      esc(title) +
      '</h2>' +
      button('task-fold', t('접기', 'Collapse'), 'bare') +
      '</div>' +
      (row.kind === 'plan'
        ? '<p class="muted note">' +
          t(
            '보관된 계획입니다. 실행하려면 새 계획을 확인하세요.',
            'Archived plan. Review a fresh plan before running.'
          ) +
          '</p>'
        : '') +
      (row.meta ? '<p class="muted note">' + esc(row.meta) + '</p>' : '') +
      '<p class="pre">' +
      esc(row.output || row.phase) +
      '</p>' +
      (row.trimmed
        ? '<p class="muted note">' + t('일부만 보관했습니다.', 'Shortened for storage.') + '</p>'
        : '') +
      (row.trace
        ? '<button class="bare ig-link" data-usage="' +
          esc(row.trace) +
          '">' +
          t('사용량 보기', 'View usage') +
          '</button>'
        : '') +
      '</div>'
    )
  }
  return {
    reset,
    open,
    save,
    select,
    current,
    find,
    create,
    edit,
    answer,
    suggestion,
    transfer,
    plan,
    sync,
    live,
    listHtml,
    connection,
    archive,
    kindName,
    get mode() {
      return doc.mode
    },
    get warning() {
      return warning
    },
    get listing() {
      return listing
    },
    get stored() {
      return !!lease?.stored
    },
    get removing() {
      return remove
    },
    get rows() {
      return doc.items
    },
    toggle() {
      listing = !listing
      remove = ''
    },
    confirm(id) {
      remove = id
    },
    forget(group) {
      prune(new Set(doc.items.filter((r) => r.group === group).map((r) => r.id)))
      remove = ''
      return save()
    }
  }
}
