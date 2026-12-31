'use strict'
const $ = (id) => document.getElementById(id)
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  )
const bridge = window.orca
let lang =
  /^ko/i.test(bridge.locale || navigator.language) || /^ko/i.test(navigator.language) ? 'ko' : 'en'
const t = (kr, en) => (lang === 'ko' ? kr : en)
const items = (xs) => '<ul>' + xs.map((x) => '<li>' + esc(x) + '</li>').join('') + '</ul>'
const msg = (s, bad = false) => `<div class="notice${bad ? ' bad' : ''}">${esc(s)}</div>`
const button = (action, text, style = '') =>
  `<button class="${style}" data-action="${action}">${esc(text)}</button>`
const fold = (label, inside, expanded = false) =>
  `<details${expanded ? ' open' : ''}><summary>${esc(label)}</summary>${inside}</details>`
const tag = (s) => `<span class="tag">${esc(s)}</span>`
const samePolicy = (a, b) =>
  Object.keys(defaults).every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]))
const commands = {
  diff: 'Git diff',
  node: 'node --test',
  npm: 'npm test',
  cargo: 'cargo test',
  go: 'go test ./...',
  pytest: 'python -m pytest -q',
  orca: 'orca plugin test .'
}
const names = { antigravity: 'Antigravity', codex: 'Codex', claude: 'Claude Code' }
const defaults = {
  strategy: 'balanced',
  planner: 'auto',
  limit: 3,
  reserve: 10,
  agent: '',
  model: '',
  effort: '',
  check: 'diff',
  blocked: [],
  knownOnly: false,
  verifyFirst: false
}
let policy = { ...defaults },
  snapshot = null,
  book = {},
  mode = 'auto',
  transient = null,
  busy = false,
  ready = false,
  epoch = 0,
  undo = '',
  controller = null,
  askDelete = false
let changedTimer,
  workspaceEventId,
  refreshSerial = 0
function errorText(code) {
  const map = {
    NO_WORKSPACE: ['프로젝트나 폴더를 먼저 열어주세요.', 'Open a project or folder in Orca first.'],
    NOT_LOCAL: ['현재 버전은 로컬 프로젝트를 지원합니다.', 'This version supports local workspaces.'],
    NOT_PROJECT: ['프로젝트 전용 폴더를 선택하세요.', 'Select a project folder.'],
    FOCUS_CHANGED: [
      '작업 공간이 바뀌었습니다. 새로고침하세요.',
      'Workspace changed. Refresh before continuing.'
    ],
    ASK_UNAVAILABLE: [
      '답변을 받을 수 없습니다. 설정에서 로그인된 계획용 CLI를 선택하세요.',
      'No answer available. Choose a signed-in planner CLI in Settings.'
    ],
    INVALID_GOAL: ['2자 이상 6,000자 이하로 입력하세요.', 'Enter between 2 and 6,000 characters.'],
    SECRET: [
      '민감한 키로 보이는 문자열을 지운 뒤 다시 시도하세요.',
      'Remove the apparent credential from your goal.'
    ],
    ALREADY_ACTIVE: ['이미 이 공간에서 실행 중입니다.', 'This workspace already has a run.'],
    CHANGED: [
      '계획 후 작업 공간이 바뀌었습니다. 계획을 갱신하세요.',
      'Workspace changed. Rebuild the plan.'
    ],
    BUSY: [
      '다른 에이전트가 작업 중이거나 변경 경로가 겹쳐요. 다시 계획하세요.',
      'Another agent or a shared file is active. Re-plan after resolving it.'
    ],
    STALE_PLAN: [
      '계획이 만료되었거나 이미 사용됐어요. 새 계획을 확인하세요.',
      'Plan expired or already used. Generate a new plan.'
    ],
    NO_ROUTE: [
      '모델 또는 잔여량이 달라졌어요. 목록을 갱신하고 다시 계획하세요.',
      'Model or quota changed. Refresh and re-plan.'
    ],
    IN_PROGRESS: [
      '작업을 마치는 중입니다. 잠시 후 다시 시도하세요.',
      'An operation is in progress. Try again shortly.'
    ],
    ABORTED: ['요청을 취소했습니다.', 'Request cancelled.'],
    ACCESS: ['에이전트 실행 권한이 필요합니다.', 'Agent launch access is required.'],
    PLAN_BLOCKED: ['확인이 필요한 항목이 남아 있어요.', 'Resolve the remaining issues first.'],
    TOO_LARGE: [
      '6,000자 이내의 .md 또는 .txt 파일을 사용하세요.',
      'Choose an .md or .txt file up to 6,000 characters.'
    ]
  }
  return map[code]
    ? t(...map[code])
    : t(
        '처리 결과를 확인하지 못했습니다. 다시 실행하기 전에 새로고침해 주세요.',
        'Unable to confirm the result. Refresh before starting again.'
      ) +
        ' (' +
        String(code || 'error').slice(0, 72) +
        ')'
}
function error(e) {
  const box = $('error')
  box.hidden = !e
  box.textContent = e ? errorText(e.name === 'AbortError' ? 'ABORTED' : e.code || e.message) : ''
}
async function request(name, data = {}, signal) {
  const reply = await bridge.plugin.request(
    name,
    { workspace: snapshot?.workspace.id || '', ...data },
    { timeoutMs: 120000, ...(signal ? { signal } : {}) }
  )
  if (!reply?.ok) throw new Error(reply?.code || 'WORKER')
  return reply.data
}
function active() {
  return ['running', 'waiting', 'launching', 'checking'].includes(book.run?.phase)
}
function updateControls() {
  const count = $('goal').value.trim().length
  $('count').textContent = count ? count.toLocaleString() + ' / 6,000' : ''
  $('submit').disabled = $('enhance').disabled = !ready || busy || active() || count < 2
  $('goal').readOnly = busy
  $('attach').disabled = $('undo').disabled = busy || active()
  $('undo').hidden = !undo
  $('reload').disabled = busy
  $('settings')
    .querySelectorAll('select,input')
    .forEach((a) => (a.disabled = busy || active()))
  $('work')
    .querySelectorAll('button:not([data-action="stop"])')
    .forEach((a) => (a.disabled = busy))
  $('modes')
    .querySelectorAll('button')
    .forEach((a) => (a.disabled = busy))
}
function renderBase() {
  document.documentElement.lang = lang
  $('locale').textContent = t('EN', '한국어')
  for (const [id, title] of [
    ['reload', t('새로고침', 'Refresh')],
    ['options', t('실행 설정', 'Settings')],
    ['attach', t('요구 명세 가져오기 (.md, .txt)', 'Import a brief (.md, .txt)')]
  ]) {
    $(id).title = title
    $(id).setAttribute('aria-label', title)
  }
  $('heading').textContent =
    mode === 'ask'
      ? t('무엇이 궁금하세요?', 'What would you like to know?')
      : t('무엇을 만들고 싶으세요?', 'What would you like to build?')
  $('goal').setAttribute('aria-label', $('heading').textContent)
  $('goal').placeholder =
    mode === 'ask'
      ? t('예시  이 구조에서 페이지 속도를 높이려면?', 'How could I speed up this project?')
      : t(
          '예시  검색한 주문을 엑셀로 내려받고 싶어.',
          'Let me download filtered orders as an Excel file.'
        )
  $('enhance').querySelector('span').textContent = t('프롬프트 향상', 'Enhance')
  $('undo').textContent = t('원문 복원', 'Undo')
  $('cancel').textContent = t('취소', 'Cancel')
  $('modes').setAttribute('aria-label', t('실행 모드', 'Mode'))
  $('modes').innerHTML = ['ask', 'plan', 'auto']
    .map(
      (m, i) =>
        `<button data-mode="${m}" aria-pressed="${mode === m}">${t(['질문', '계획', '자동'][i], ['Ask', 'Plan', 'Auto'][i])}</button>`
    )
    .join('')
  $('submit').querySelector('span').textContent =
    mode === 'auto' ? t('실행', 'Run') : mode === 'plan' ? t('계획 보기', 'Plan') : t('질문하기', 'Ask')
  const assistant = plannerName()
  $('hint').textContent =
    mode === 'ask'
      ? t('코드 변경 없이 계획 도우미에 질문합니다.', 'Ask the planner without editing project code.')
      : mode === 'plan'
        ? t(
            '검토 후 실행합니다. 계획 단계에서는 코드를 바꾸지 않아요.',
            'Review before running. Planning leaves project code untouched.'
          )
        : t(
            '모델과 추론 수준을 자동으로 선택해요. 중요한 결정이 있을 때만 멈춥니다.',
            'Automatically select a model and reasoning level. Pause for decisions that affect the result.'
          )
  const w = snapshot?.workspace
  $('workspace').innerHTML =
    `<svg class="glyph" viewBox="0 0 24 24"><path d="M3 6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg><span class="clip">${esc(w ? w.label + (w.branch ? '  /  ' + w.branch : '') : t('작업 공간', 'Workspace'))}</span>`
  $('privacy').innerHTML = fold(
    t('계획 도우미 및 데이터 범위', 'Planner & data use'),
    `<p class="note">${esc(t('계획 도우미', 'Planner'))} · ${esc(assistant)}</p><p>${esc(t('향상·질문·계획·자동 요청 시 계획용 CLI에 목표, 기술 스택, 관련 파일 이름을 보낼 수 있습니다. 로컬 규칙 모드는 모델을 호출하지 않고 초안을 만듭니다. 실행 시 선택된 Orca 에이전트가 프로젝트에 접근하며 사용량이 차감될 수 있습니다.', 'Enhance, Ask, Plan and Auto may send the goal, stack and file names to a planner CLI. Local rules draft offline. Running uses your chosen Orca agent with project access and may use your quota.'))}</p><p class="note">${esc(t('계획과 검증 결과는 이 기기의 플러그인 저장소에 남습니다. 설정에서 삭제할 수 있어요.', 'Plans and results stay in local plugin storage. Clear them in Settings.'))}</p>`
  )
  renderInventory()
  renderWork()
  renderSettings()
  updateControls()
}
function plannerName() {
  if (policy.planner === 'local') return t('로컬 규칙', 'Local rules')
  if (policy.planner !== 'auto') return names[policy.planner] || policy.planner
  const eligible = (snapshot?.providers || []).filter(
    (p) =>
      snapshot.planners.includes(p.id) &&
      !policy.blocked.includes(p.id) &&
      !p.unavailable &&
      p.remaining > policy.reserve
  )
  return eligible.sort((a, b) => b.remaining - a.remaining)[0]?.name || t('로컬 규칙', 'Local rules')
}

function renderSettings() {
  if (!snapshot) return
  const sel = (key, label, values, full = false) =>
    `<label class="${full ? 'full' : ''}">${esc(label)}<select data-setting="${key}">${values.map(([id, text]) => `<option value="${esc(id)}" ${policy[key] === id ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select></label>`
  const automatic = ['', t('자동', 'Auto')]
  const provider = snapshot.providers.find((a) => a.id === policy.agent)
  const model = provider?.models.find((m) => m.id === policy.model)
  const levels = model?.efforts?.filter((e) => e !== 'none') || []
  const fields = [
    sel('strategy', t('우선순위', 'Preference'), [
      ['economy', t('절약', 'Economy')],
      ['balanced', t('균형', 'Balanced')],
      ['quality', t('품질', 'Quality')]
    ]),
    sel('planner', t('계획 도우미', 'Planner'), [
      ['auto', automatic[1]],
      ['local', t('로컬 규칙', 'Local rules')],
      ...snapshot.planners.map((id) => [id, names[id] || id])
    ]),
    `<label>${t('예비 사용량 (%)', 'Reserve (%)')}<input data-setting="reserve" min="0" max="95" type="number" value="${esc(policy.reserve)}"></label>`,
    `<label>${t('최대 실행 횟수', 'Max launches')}<input data-setting="limit" min="1" max="6" type="number" value="${esc(policy.limit)}"></label>`,
    sel(
      'check',
      t('로컬 검증', 'Local verification'),
      snapshot.context.checks.map((k) => [
        k,
        k === 'diff'
          ? snapshot.context.git
            ? 'Git diff'
            : t('에이전트 보고만', 'Agent report only')
          : commands[k]
      ]),
      true
    ),
    sel(
      'agent',
      t('실행 에이전트', 'Execution agent'),
      [automatic, ...snapshot.providers.map((a) => [a.id, a.name])],
      true
    ),
    provider
      ? sel(
          'model',
          t('모델', 'Model'),
          [automatic, ...provider.models.map((m) => [m.id, m.label])],
          true
        )
      : '',
    levels.length
      ? sel(
          'effort',
          t('추론 수준', 'Reasoning effort'),
          [automatic, ...levels.map((m) => [m, m])],
          true
        )
      : ''
  ].join('')
  const pick = snapshot.providers
    .map(
      (a) =>
        `<label class="line"><input data-provider="${esc(a.id)}" type="checkbox" ${policy.blocked.includes(a.id) ? '' : 'checked'}>${esc(a.name)}</label>`
    )
    .join('')
  $('settings').innerHTML =
    `<div class="line spread"><h2>${t('실행 설정', 'Run settings')}</h2>${button('reset', t('기본값', 'Defaults'), 'bare')}</div><div class="fields">${fields}</div>
 <label class="line"><input type="checkbox" data-setting="knownOnly" ${policy.knownOnly ? 'checked' : ''}>${t('잔여량이 확인된 에이전트만 사용', 'Require known quota')}</label>
 ${policy.check !== 'diff' ? `<label class="line space"><input type="checkbox" data-setting="verifyFirst" ${policy.verifyFirst ? 'checked' : ''}>${t('버그 재현 우선 · 테스트가 통과하면 실행 생략', 'Reproduce first · skip if tests pass')}</label>` : ''}
 ${fold(t('사용할 에이전트', 'Allowed agents'), pick)}
 <p class="muted note">${t('예비분은 새 실행 전에 확인합니다. 실행 횟수는 계획 요청을 제외한 단계와 재시도를 합산해요.', 'Reserve applies before launch. The limit includes steps and retries, excluding planning calls.')}</p>
 <p class="muted note">${t('계획용 CLI는 시스템 로그인과 기본 모델을 사용합니다. Orca 계정과 다를 수 있어요.', 'Planner CLIs use their own login and model defaults, which may differ from Orca.')}</p>
 <div class="line wrap spread">${button('clear', askDelete ? t('삭제 확인', 'Confirm clear') : t('저장된 기록 지우기', 'Clear local history'), 'bare danger')}${button('close', t('닫기', 'Done'))}</div>`
}
function meter(value, warn = false) {
  return `<div class="meter ${value === null ? 'unknown' : ''}"><i class="${warn ? 'warn' : ''}" style="width:${Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0}%"></i></div>`
}
function renderInventory() {
  if (!snapshot) {
    $('inventory').hidden = true
    return
  }
  $('inventory').hidden = false
  let html = `<div class="line spread"><h2>${t('남은 사용량', 'Remaining quota')}</h2><small>${t('예비', 'Reserve')} ${esc(policy.reserve)}%</small></div>`
  if (!ready)
    html += `<p class="muted note">${t('Orca에서 모델을 확인하고 있어요…', 'Checking Orca models…')}</p>`
  else if (!snapshot.providers.length)
    html += msg(
      t(
        'Orca CLI에서 사용 가능한 에이전트를 찾지 못했어요. 새로고침하거나 설치 상태를 확인하세요.',
        'No agents were returned by the Orca CLI. Refresh or check installation.'
      )
    )
  for (const a of snapshot.providers) {
    const off = a.unavailable || policy.blocked.includes(a.id)
    const q = off ? null : a.remaining
    html += `<div class="provider" title="${esc(a.models.length + ' ' + t('개 모델', 'models') + (a.reset ? ' · ' + new Date(a.reset).toLocaleString() : ''))}"><span class="clip">${esc(a.name)}</span>${meter(q, q !== null && q <= policy.reserve)}<div class="num">${off ? t('제외', 'Off') : q === null ? t('미확인', 'N/A') : q + '%'}</div></div>`
  }
  const c = snapshot.context
  html += `<div class="line spread space wrap"><small>${esc(plannerName())} · ${t('계획', 'Planner')}</small><small>${t('최대 ', 'Up to ')}${esc(policy.limit)}${t('회 실행', ' launches')}</small></div>`
  if (c.stack.length || c.dirty.length || c.hints.length) {
    html += fold(
      t('프로젝트 정보', 'Project context'),
      `<div class="tags">${[...c.stack, ...c.hints].map(tag).join('')}</div><p class="muted note">${t('기존 변경 파일', 'Existing changes')} · ${c.dirty.length}</p>`
    )
  }
  $('inventory').innerHTML = html
}
function drawRoute(r) {
  if (!r) return msg(t('경로 없음', 'No route'), true)
  return `<div class="tags">${[r.name, r.model || t('기본 모델', 'Default model'), r.effort].filter(Boolean).map(tag).join('')}</div><small>${esc(r.reason)}</small>`
}
function tasks(p, done = 0) {
  return p.tasks
    .map(
      (step, i) =>
        `<div class="task"><span class="idx">${i < done ? '✓' : i + 1}</span><div><h3>${esc(step.title)}</h3><p class="pre">${esc(step.work)}</p>${drawRoute(step.route)}${step.tests.length || step.files.length ? fold(t('대상과 검증 항목', 'Files and checks'), items([...step.files, ...step.tests])) : ''}</div></div>`
    )
    .join('')
}
function renderPreview(p) {
  const locked = p.blocks.length > 0 || p.plan.question
  const q = p.plan.question
  return `<div class="box"><div class="line wrap spread"><h2>${q ? t('결정이 필요해요', 'One decision') : t('실행 계획', 'Execution plan')}</h2>${tag(p.plan.source === 'local' ? t('로컬 규칙', 'Local rules') : names[p.plan.source] || p.plan.source)}</div>
 <p class="pre">${esc(p.plan.brief)}</p>
 ${q ? `<div class="notice">${esc(q)}</div><textarea id="answer" rows="2" placeholder="${t('원하는 결과를 적어주세요.', 'Specify the outcome.')}"></textarea>` : ''}
 ${p.reviews.map((x) => msg(x)).join('')}${p.blocks.map((x) => msg(x, true)).join('')}
 ${q ? '' : tasks(p) + fold(t('완료 조건', 'Acceptance checks'), items(p.plan.acceptance), true)}
 <p class="muted note">${t('순차 실행', 'Sequential')} · ${esc(p.policy.limit)}${t('회 한도', ' launch limit')} · ${esc(p.policy.check === 'diff' && !p.context.git ? t('보고 검토', 'Review report') : commands[p.policy.check])}</p>
 ${fold(t('계획 수정', 'Revise plan'), `<textarea id="revision" rows="3" placeholder="${t('유지하거나 바꿀 내용을 적어주세요.', 'Describe changes to the plan.')}"></textarea><div class="line end">${button('revise', t('반영하기', 'Revise'), 'bare')}</div>`)}
 <div class="line spread wrap section">${button('discard', t('닫기', 'Dismiss'), 'bare')}${button('export', t('저장', 'Save'), 'bare')}
 ${button(locked ? 'revise' : 'execute', q ? t('답변 반영', 'Apply answer') : locked ? t('다시 계획', 'Re-plan') : t('이 계획 실행', 'Run plan'), 'primary')}</div></div>`
}

function renderRun(r) {
  const p = r.preview
  const titles = {
    launching: ['보내는 중', 'Launching'],
    running: ['실행 중', 'Running'],
    checking: ['검증 중', 'Verifying'],
    waiting: ['응답 대기', 'Waiting'],
    paused: ['보류', 'Paused'],
    review: ['검토 필요', 'Review'],
    passed: ['검사 통과', 'Checks passed'],
    failed: ['검사 실패', 'Failed'],
    unknown: ['확인 필요', 'Unconfirmed'],
    stopped: ['대기열 중단', 'Queue stopped']
  }
  const n =
    r.index +
    Number(
      !active() &&
        r.results.at(-1)?.outcome === 'done' &&
        r.results.at(-1).number === r.index + 1 &&
        r.results.at(-1).evidence.every((e) => e.ok)
    )
  const log = r.events
    .map(
      (e) =>
        `<div class="log"><span class="stamp">${new Date(e.at).toLocaleTimeString()}</span>${esc(e.text)}</div>`
    )
    .join('')
  const evidence = r.results
    .map(
      (v) =>
        `<div class="section"><h3>${v.number} · ${esc(v.route.name)} · ${esc(v.outcome)}</h3><p class="pre note">${esc(v.summary)}</p><small>${t('에이전트 보고', 'Agent report')}</small>${items(v.claims)}${v.evidence.map((e) => `<div class="log ${e.ok ? 'good' : 'bad'}">${e.ok ? '✓' : '×'} ${esc(e.name)} · ${esc(e.info)}</div>`).join('')}</div>`
    )
    .join('')
  return `<div class="box"><div class="line spread"><span class="status">${t(...titles[r.phase])}</span><small>${r.launches} / ${p.policy.limit} ${t('회 실행', 'launches')}</small></div>
 <p>${esc(p.plan.goal.slice(0, 250))}</p>
 <div class="runmeter">${meter((n / p.tasks.length) * 100)}</div>
 <h3>${r.index + 1} / ${p.tasks.length} · ${esc(p.tasks[r.index].title)}</h3>${drawRoute(r.route)}
 <p class="note">${esc(r.status)}</p>
 ${evidence}${fold(t('단계와 완료 조건', 'Steps & acceptance'), tasks(p, n) + items(p.plan.acceptance))}
 ${fold(t('실행 기록', 'Activity'), log + `<small>${esc(r.session || r.handle)}</small>`)}
 <div class="line wrap end section">${button('report', t('보고서 저장', 'Save report'), 'bare')}
 ${active() ? button('stop', t('후속 실행 중단', 'Stop queue'), 'danger') : (r.session ? button('answer', t('응답 확인', 'Read reply')) : '') + button('again', t('목표 불러오기', 'Reuse goal'))}</div>
 ${active() ? `<p class="muted note">${t('현재 에이전트는 Orca 대화에서 중지할 수 있어요.', 'Stop the current agent in its Orca chat.')}</p>` : ''}</div>`
}
function renderWork() {
  const current = book.preview
  const r = book.run
  $('composer').hidden = !!active()
  $('work').innerHTML =
    (current ? renderPreview(current) : '') +
    (r ? (current ? fold(t('이전 실행', 'Previous run'), renderRun(r)) : renderRun(r)) : '')
  const previous = (book.history || [])
    .map(
      (h) =>
        `<p class="log"><span class="stamp">${new Date(h.when).toLocaleDateString()}</span>${esc(h.title)} · ${esc(h.agent)} · ${esc(h.phase)}</p>`
    )
    .join('')
  const metrics = (book.stats || [])
    .map(
      (a) =>
        `<p class="log">${esc(a.key.split('|').filter(Boolean).join(' · '))} · ${a.passed}/${a.counts}</p>`
    )
    .join('')
  $('history').innerHTML =
    (previous ? fold(t('이전 목표', 'Earlier goals'), previous) : '') +
    (metrics ? fold(t('라우팅별 검사 통과', 'Checks by route'), metrics) : '')
  updateControls()
}
function showExtra(type, text) {
  $('transient').hidden = !text
  $('transient').innerHTML = text
    ? `<div class="box"><div class="line spread"><h2>${esc(type)}</h2>${button('dismiss', '×', 'bare')}</div><p class="pre">${esc(text)}</p></div>`
    : ''
}
function setBusy(text = '', cancel = false) {
  busy = !!text
  $('busy').hidden = !busy
  $('busy').querySelector('span').textContent = text
  $('cancel').hidden = !cancel
  updateControls()
}
async function handle(fn) {
  if (busy) return
  error()
  try {
    await fn()
  } catch (e) {
    error(e)
  } finally {
    controller = null
    setBusy()
  }
}
async function refresh(fresh = false) {
  const id = ++epoch
  error()
  ready = false
  setBusy(t('작업 공간 확인 중', 'Checking workspace'))
  try {
    const s = await request('overview', { fast: true })
    if (id !== epoch) return
    if (s.workspace.id !== snapshot?.workspace.id) {
      $('goal').value = s.book.preview?.plan.goal || ''
      askDelete = false
      undo = ''
      showExtra()
      transient = null
      policy = { ...defaults, ...(await bridge.storage.get('prefs.' + s.workspace.id)) }
    }
    snapshot = s
    book = s.book
    renderBase()
    setBusy(t('모델 및 잔여량 확인 중', 'Checking models and quota'))
    const data = await request('catalog', { fresh })
    if (id !== epoch) return
    snapshot.providers = data
    ready = true
    renderBase()
  } catch (e) {
    if (id === epoch) {
      error(e)
      renderBase()
    }
  } finally {
    if (id === epoch) setBusy()
  }
}
async function readBook() {
  if (!snapshot) return
  const id = ++refreshSerial
  const w = snapshot.workspace.id
  const b = await request('book')
  if (id === refreshSerial && w === snapshot?.workspace.id) {
    if (b.preview && !$('goal').value.trim() && !busy) $('goal').value = b.preview.plan.goal
    book = b
    renderWork()
  }
}
async function runPreview(p, reviewed) {
  if (reviewed && (effectiveGoal() !== p.plan.goal || !samePolicy(policy, p.policy))) {
    // Never send a draft with different text or execution settings.
    return compose('plan')
  }
  setBusy(t('경로와 예비 사용량 재확인 중', 'Rechecking route and reserve'))
  book = await request('start', { key: p.key, reviewed })
  renderWork()
}
function effectiveGoal() {
  const text = $('goal').value.trim()
  if (!transient || !undo) return text
  if (text === transient.expanded) return undo
  return text.startsWith(undo) ? text : undo + '\n' + t('수정한 요구사항', 'Edited brief') + '\n' + text
}
async function compose(type) {
  const goal = effectiveGoal()
  if (goal.length < 2 || goal.length > 6000) throw new Error('INVALID_GOAL')
  const id = epoch
  showExtra()
  controller = new AbortController()
  setBusy(t('요청을 분석하고 있어요', 'Analyzing the request'), true)
  const { preview: p } = await request('draft', { mode: type, lang, goal, policy }, controller.signal)
  if (id !== epoch || controller.signal.aborted) return
  if (type === 'ask') {
    showExtra(t('답변', 'Answer'), p.plan.answer)
    return
  }
  if (type === 'enhance') {
    const full = [
      p.plan.brief,
      t('완료 조건', 'Acceptance criteria'),
      ...p.plan.acceptance.map((x) => '• ' + x)
    ].join('\n')
    if (full.length > 6000) throw new Error('TOO_LARGE')
    transient = { expanded: full }
    undo = goal
    $('goal').value = full
    showExtra(t('향상 결과', 'Enhanced'), [p.plan.note, p.plan.question].filter(Boolean).join('\n'))
    updateControls()
    return
  }
  book.preview = p
  renderWork()
  if (type === 'auto' && !p.blocks.length && !p.reviews.length && !p.plan.question)
    await runPreview(p, false)
}
async function exportFile(r) {
  const p = r ? r.preview : book.preview
  const parts = [
    '# Governor',
    p.plan.goal,
    '## ' + t('요구사항', 'Brief'),
    p.plan.brief,
    '## ' + t('단계', 'Steps'),
    ...p.tasks.map(
      (x, i) =>
        `${i + 1}. ${x.title}\n   ${x.work}\n   ${x.route?.agent || ''} ${x.route?.model || ''} ${x.route?.effort || ''}`
    ),
    '## ' + t('완료 조건', 'Acceptance'),
    ...p.plan.acceptance.map((v) => '- ' + v)
  ]
  if (r)
    parts.push(
      '## ' + t('실행 기록', 'Evidence'),
      r.phase,
      r.status,
      ...r.results.map((v) =>
        [
          v.number + '. ' + v.summary,
          ...v.claims,
          ...v.evidence.map((e) => `${e.ok ? 'PASS' : 'FAIL'} ${e.name} ${e.info}`)
        ].join('\n')
      )
    )
  await bridge.files.saveAs({
    suggestedName: 'governor-' + (r ? 'report' : 'plan') + '.md',
    mimeType: 'text/markdown',
    data: parts.join('\n\n')
  })
}

async function savePolicy() {
  await bridge.storage.set('prefs.' + snapshot.workspace.id, policy)
  renderBase()
}
function toggleSettings() {
  $('settings').hidden = !$('settings').hidden
  $('options').setAttribute('aria-expanded', String(!$('settings').hidden))
}
async function action(a) {
  switch (a) {
    case 'dismiss':
      showExtra()
      break
    case 'reset':
      policy = { ...defaults }
      await savePolicy()
      break
    case 'close':
      toggleSettings()
      break
    case 'clear':
      if (!askDelete) {
        askDelete = true
        renderSettings()
        return
      }
      await request('clear', { history: true })
      askDelete = false
      undo = ''
      $('goal').value = ''
      showExtra()
      await readBook()
      renderSettings()
      break
    case 'discard':
      await request('clear', { history: false })
      await readBook()
      break
    case 'revise': {
      const answer = $('answer')?.value?.trim() || $('revision')?.value?.trim()
      const p = book.preview.plan
      if (p.question && !answer) {
        $('answer').focus()
        return
      }
      const next = answer
        ? `${p.goal}\n${p.question || t('추가 요구사항', 'Revision')}\n${answer}`
        : effectiveGoal() || p.goal
      if (next.length > 6000) throw new Error('TOO_LARGE')
      undo = ''
      transient = null
      $('goal').value = next
      await compose('plan')
      break
    }
    case 'execute':
      await runPreview(book.preview, true)
      break
    case 'again':
      $('goal').value = book.run.preview.plan.goal
      undo = ''
      $('goal').focus()
      break
    case 'answer': {
      const r = await request('recheck', { run: book.run.id })
      showExtra(t('최근 응답', 'Latest reply'), r.answer || r.state)
      break
    }
    case 'export':
      await exportFile(null)
      break
    case 'report':
      await exportFile(book.run)
      break
    case 'stop':
      await request('stop', { run: book.run.id })
      showExtra(
        t('후속 실행 중단', 'Queue stop requested'),
        t('이미 시작한 작업은 Orca 대화에서 중지하세요.', 'Stop the active turn in its Orca chat.')
      )
      await readBook()
      break
  }
}
document.addEventListener('click', (event) => {
  const btn = event.target.closest('button')
  if (!btn || btn.disabled) return
  const a = btn.dataset.action
  if (a) void handle(() => action(a))
  else if (btn.dataset.mode) {
    mode = btn.dataset.mode
    renderBase()
  }
})
$('goal').addEventListener('input', updateControls)
$('goal').addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !ev.isComposing) {
    ev.preventDefault()
    $('submit').click()
  }
})
$('enhance').onclick = () => handle(() => compose('enhance'))
$('undo').onclick = () => {
  $('goal').value = undo
  undo = ''
  transient = null
  showExtra()
  updateControls()
}
$('submit').onclick = () => handle(() => compose(mode))
$('cancel').onclick = () => controller?.abort()
$('locale').onclick = () => {
  lang = t('en', 'ko')
  renderBase()
  void bridge.storage.set('language', lang).catch(error)
}
$('options').onclick = toggleSettings
$('reload').onclick = () => void refresh(true)
$('attach').onclick = () => $('source').click()
$('source').onchange = () =>
  handle(async () => {
    const f = $('source').files?.[0]
    if (!f) return
    $('source').value = ''
    if (f.size > 24000 || !/\.(md|txt)$/i.test(f.name)) throw new Error('TOO_LARGE')
    const goal = [$('goal').value, (await f.text()).trim()].filter(Boolean).join('\n')
    if (goal.length > 6000) throw new Error('TOO_LARGE')
    $('goal').value = goal
    updateControls()
  })
$('settings').onchange = (e) =>
  handle(async () => {
    const field = e.target,
      k = field.dataset.setting,
      provider = field.dataset.provider
    if (k)
      policy[k] =
        field.type === 'checkbox'
          ? field.checked
          : field.type === 'number'
            ? Math.max(+field.min, Math.min(+field.max, Math.round(+field.value)))
            : field.value
    if (k === 'agent') {
      policy.model = ''
      policy.effort = ''
    }
    if (k === 'model') policy.effort = ''
    if (k === 'check') policy.verifyFirst = false
    if (provider)
      policy.blocked = field.checked
        ? policy.blocked.filter((v) => v !== provider)
        : [...new Set([...policy.blocked, provider])]
    await savePolicy()
  })
bridge.plugin.on('governor.update', (event) => {
  if (event.workspace !== snapshot?.workspace.id) return
  clearTimeout(changedTimer)
  changedTimer = setTimeout(() => readBook().catch(error), 180)
})
bridge.on('workspace.changed', (event) => {
  const key = event.context?.workspaceId || ''
  if (key !== workspaceEventId && workspaceEventId !== undefined) {
    controller?.abort()
    ++epoch
    snapshot = null
    book = {}
    $('goal').value = ''
    undo = ''
    showExtra()
    renderBase()
    void refresh()
  }
  workspaceEventId = key
})
async function init() {
  const saved = await bridge.storage.get('language')
  if (['ko', 'en'].includes(saved)) lang = saved
  renderBase()
  await refresh()
}
init().catch(error)
