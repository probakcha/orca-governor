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
  Object.keys(defaults).every(
    (key) =>
      (a.autoCheck && ['check', 'verifyFirst'].includes(key)) ||
      JSON.stringify(a[key] ?? defaults[key]) === JSON.stringify(b[key] ?? defaults[key])
  )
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
  verifyFirst: false,
  autoCheck: false,
  askCode: true,
  planCode: false,
  allowUltra: false,
  allowPersistent: false
}
let policy = { ...defaults },
  snapshot = null,
  book = {},
  mode = 'auto',
  transient = null,
  retryToken = '',
  busy = false,
  ready = false,
  epoch = 0,
  undo = '',
  controller = null,
  askDelete = false
let changedTimer,
  workspaceEventId,
  activitySerial = 0,
  occupied = false,
  refreshSerial = 0
const activityHint = () =>
  t(
    '다른 에이전트가 작업 중입니다. 지금은 계획을 세우고, 작업이 끝나면 직접 실행하세요.',
    'Another agent is working here. You can plan now and run when it finishes.'
  )
// Treat status events as hints only. A terminal completing does not mean
// the other writers have finished. The worker checks again before launch.
async function updateActivity() {
  const current = snapshot
  if (!current) return
  const id = ++activitySerial
  try {
    const state = await request('workspaceActivity')
    if (current !== snapshot || id !== activitySerial || !Number.isInteger(state?.concurrent)) return
    occupied = state.concurrent > 0
    updateControls()
  } catch {
    // Keep the last known state. A refresh or the next event can retry.
  }
}
function errorText(code) {
  const map = {
    TASKS_FULL: [
      '작업 기록의 보관 한도를 넘었습니다. 이전 기록을 정리해 주세요.',
      'Task storage is full. Remove some older history.'
    ],
    TASKS_CHANGED: [
      '기록 보관 시간이 만료되었거나 다른 패널에서 변경했습니다. 지금 입력은 이 화면에만 남습니다. 필요하면 복사 후 패널을 다시 여세요.',
      'The temporary copy expired or changed in another panel. Copy your edits before reopening the panel.'
    ],
    TASKS_INVALID: [
      '기존 기록을 열지 못했습니다. 원본을 보존하고 이 화면에서만 작업합니다.',
      'History unavailable. Original retained. Changes stay in this panel.'
    ],
    TASKS_SAVE: [
      '기록을 저장하지 못했습니다. 입력을 복사한 뒤 저장 공간을 확인하세요.',
      'Could not save history. Copy this draft and check storage.'
    ],
    TASKS_SECRET: [
      '비밀값으로 보이는 내용이 있어 로컬 보관본을 갱신하지 않았습니다. 민감한 내용을 제거해 주세요.',
      'Local copy not updated. Remove possible secrets first.'
    ],
    RECORDS_UNAVAILABLE: [
      '작업 기록을 읽을 수 없어 실행을 멈췄습니다. 저장소를 확인하고 새로고침하세요.',
      'Could not read work records. Check local storage and refresh before continuing.'
    ],
    DAMAGED_BOOK: [
      '작업 기록이 손상되었습니다. 새로고침 후 복구하세요.',
      'Work records are damaged. Refresh to recover.'
    ],
    BACKUP_FAILED: [
      '백업을 확인할 수 없습니다. 원본은 그대로 유지합니다.',
      'Backup could not be verified. The original is intact.'
    ],
    STALE_NEXT: [
      '이 제안은 만료되었거나 작업 범위가 바뀌었습니다. 다시 질문하세요.',
      'This suggestion expired or the scope changed. Ask again.'
    ],
    SESSION_CONSENT: [
      '현재 작업 공간에서 기록 조회를 허용해 주세요.',
      'Allow local session details for this workspace.'
    ],
    PRIVATE_LABEL: [
      '이름에는 경로, 계정, 키를 넣지 마세요.',
      'Keep paths, accounts and keys out of names.'
    ],
    NO_INSIGHTS: [
      '선택한 범위에서 분석할 호출을 찾지 못했습니다.',
      'No calls to analyze in this selection.'
    ],
    NO_HISTORY: [
      'Orca가 세션 기록을 제공하지 않았습니다. 권한과 연결을 확인하세요.',
      'Session history is unavailable. Check the connection and permission.'
    ],
    INSIGHTS_STORAGE: [
      '기록을 읽거나 저장하지 못했습니다. 저장 공간을 확인하세요.',
      'Could not access records. Check storage space.'
    ],
    RECORD_CHANGED: [
      '기록이 변경되었습니다. 새로고침하세요.',
      'This record changed. Refresh and try again.'
    ],
    NO_ANALYST: [
      '사용 가능한 계획 도우미가 없습니다. 실행 설정과 한도를 확인하세요.',
      'No planner is available. Check your settings and reserve.'
    ],
    GROUP_CHANGED: [
      '계정 설정이 변경됐어요. 새로고침하고 다시 계획하세요.',
      'Account settings changed. Refresh and re-plan.'
    ],
    INVALID_POOL: [
      '각 그룹에 이름과 계정이 하나 이상 필요해요. 최대 12개 그룹을 만들 수 있습니다.',
      'Give each group a name and at least one account. Up to 12 groups.'
    ],
    SWITCH_CONSENT: ['계정 전환을 허용하고 그룹을 저장하세요.', 'Allow switching and save the group.'],
    REVIEW_REQUIRED: [
      '저장된 실행 권한을 확인한 뒤 다시 계획하세요.',
      'Check saved permissions and re-plan.'
    ],
    NOT_CONFIRMED: [
      '작업 완료 기록을 확인할 수 없습니다. 원래 대화를 확인하세요.',
      'No matching record. Check the original conversation.'
    ],
    NO_WORKSPACE: ['프로젝트나 폴더를 먼저 열어주세요.', 'Open a project or folder in Orca first.'],
    WORKSPACE_ADDRESS: [
      'Orca가 작업 공간 주소를 찾지 못했습니다. 해당 작업 공간을 다시 열고 새로고침하세요.',
      'Orca could not resolve this workspace. Reopen the workspace and refresh the panel.'
    ],
    NOT_LOCAL: ['현재 버전은 로컬 프로젝트를 지원합니다.', 'This version supports local workspaces.'],
    NOT_PROJECT: ['프로젝트 전용 폴더를 선택하세요.', 'Select a project folder.'],
    FOCUS_CHANGED: [
      '작업 공간이 바뀌었습니다. 새로고침하세요.',
      'Workspace changed. Refresh before continuing.'
    ],
    ASK_UNAVAILABLE: [
      '답변을 받을 수 없습니다. Orca 계정과 계획 도우미 설정을 확인하세요.',
      'No answer available. Check your Orca accounts and planner settings.'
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
      '다른 에이전트가 작업 중이거나 변경 경로가 겹칩니다. 작업이 끝나고 충돌이 해소되면 다시 시도하세요.',
      'Another agent is active or files overlap. Try again once the workspace is clear.'
    ],
    STALE_RETRY: [
      '재시도 기한이 지났거나 자료·모델·설정이 변경되어 보내지 않았어요. 질문을 다시 확인해 주세요.',
      'The retry expired or its evidence, model or settings changed. Nothing was sent. Review the question again.'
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
    PLANNER_EXPIRED: [
      '백그라운드 작업과 연결이 끊겼습니다. 요청을 다시 보내지 않았습니다.',
      'The background job is no longer available. Your request was not resent.'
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
  if (e?.message === 'STALE_REPLY') return
  const box = $('error')
  box.hidden = !e
  box.textContent = e ? errorText(e.name === 'AbortError' ? 'ABORTED' : e.code || e.message) : ''
}
async function request(name, data = {}, signal) {
  const id = epoch
  const reply = await bridge.plugin.request(
    name,
    { workspace: snapshot?.workspace.id || '', ...data },
    { timeoutMs: 120000, ...(signal ? { signal } : {}) }
  )
  if (id !== epoch) throw Error('STALE_REPLY')
  if (!reply?.ok) throw new Error(reply?.code || 'WORKER')
  return reply.data
}
function active() {
  return ['running', 'waiting', 'launching', 'checking'].includes(book.run?.phase)
}
const insights = window.createGovernorInsights({
  t,
  esc,
  request,
  errorText,
  analyze,
  locked: () => busy || !ready || !!groupEdit || active()
})
function updateControls() {
  insights.controls()
  syncNext()
  const count = $('goal').value.trim().length
  $('submit').disabled = $('enhance').disabled =
    !ready || busy || !!groupEdit || active() || !!book.damage || count < 2
  const hold = occupied && mode === 'auto'
  if (hold) $('submit').disabled = true
  $('autoHold').hidden = !hold
  $('autoHold').textContent = hold ? activityHint() : ''
  $('options').disabled = !!groupEdit || !snapshot || busy
  $('groups')
    .querySelectorAll('button,select,input')
    .forEach((a) => (a.disabled = busy || active()))
  document
    .querySelectorAll(
      '[data-action="groups"],[data-action="reset"],[data-action="clear"],[data-action="retry"]'
    )
    .forEach((a) => (a.disabled = busy || !ready || !!groupEdit || active()))
  if (book.damage)
    document
      .querySelectorAll('[data-action="retry"],[data-action="clear"]')
      .forEach((a) => (a.disabled = true))
  $('goal').readOnly = busy || !ready
  $('attach').disabled = $('undo').disabled = busy || active()
  $('undo').hidden = !undo
  $('reload').disabled = busy || !!groupEdit
  $('settings')
    .querySelectorAll('select,input')
    .forEach((a) => (a.disabled = busy || active() || a.hasAttribute('data-unavailable')))
  $('work')
    .querySelectorAll('button:not([data-action="stop"])')
    .forEach((a) => (a.disabled = busy || !!groupEdit || (occupied && a.dataset.action === 'execute')))
  const note = $('work').querySelector('[data-activity-note]')
  if (note) {
    note.hidden = !occupied
    note.textContent = occupied
      ? t(
          '다른 에이전트가 작업 중입니다. 작업이 끝나면 이 계획으로 실행을 요청할 수 있습니다.',
          'Another agent is working here. You can run this plan when it finishes.'
        )
      : ''
  }
  $('modes')
    .querySelectorAll('button')
    .forEach((a) => (a.disabled = busy || active() || !ready))
  taskControls()
}
function renderBase() {
  document.documentElement.lang = lang
  insights.bind(snapshot?.workspace.id || '', lang)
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
  $('cancel').title = t(
    '백그라운드 요청을 중지합니다. 이미 처리된 사용량은 차감될 수 있습니다.',
    'Stop the background request. Usage already incurred may still count.'
  )
  $('modes').setAttribute('aria-label', t('실행 모드', 'Mode'))
  $('modes').innerHTML = ['ask', 'plan', 'auto']
    .map(
      (m, i) =>
        `<button data-mode="${m}" aria-pressed="${mode === m}">${t(['질문', '계획', '자동'][i], ['Ask', 'Plan', 'Auto'][i])}</button>`
    )
    .join('')
  $('submit').querySelector('span').textContent =
    mode === 'auto'
      ? t('자동 실행', 'Run Auto')
      : mode === 'plan'
        ? t('계획 보기', 'View plan')
        : t('질문하기', 'Ask')
  const assistant = plannerName()
  $('hint').textContent =
    mode === 'ask'
      ? policy.planner === 'local'
        ? t('로컬에서 프로젝트 정보만 확인합니다.', 'Only local project details will be shown.')
        : assistant +
          ' · ' +
          (policy.askCode
            ? policy.strategy === 'quality' && policy.limit >= 2
              ? t(
                  '읽기 전용 검토 · 영향이 큰 쟁점은 새 근거가 있을 때만 한 번 더 확인합니다.',
                  'Read-only review. One extra check only for a high-impact issue with new evidence.'
                )
              : t(
                  '필요할 때 관련 발췌를 백그라운드에서 읽기 전용으로 검토합니다.',
                  'When needed, reviews relevant excerpts in the background with read-only access.'
                )
            : t('파일 내용은 제외하고 질문합니다.', 'Asks without file contents.'))
      : assistant +
        ' · ' +
        (mode === 'plan'
          ? t(
              '백그라운드에서 계획을 세웁니다. 확인 후 실행하세요.',
              'Plans in the background. Review before running.'
            )
          : t('계획부터 실행과 검증까지 맡기세요.', 'Plan, run and verify the work.'))
  if (mode !== 'ask' && policy.planCode && policy.planner !== 'local')
    $('hint').textContent += t(' · 코드 일부 포함', ' · Includes excerpts')
  const w = snapshot?.workspace
  $('workspace').innerHTML =
    `<svg class="glyph" viewBox="0 0 24 24"><path d="M3 6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg><span class="clip">${esc(w ? w.label + (snapshot.context.root ? '  /  ' + snapshot.context.root : '') + (w.branch ? '  /  ' + w.branch : '') : t('작업 공간', 'Workspace'))}</span>`
  $('privacy').innerHTML = fold(
    t('계획 도우미 및 데이터 범위', 'Planner & data use'),
    '<p class="note">' +
      esc(assistant + ' · ' + groupName()) +
      '</p>' +
      '<p>' +
      t(
        '질문, 프롬프트 향상, 계획은 새 Orca 채팅 없이 처리합니다. 실제 구현을 시작하면 Orca에 작업 대화가 열립니다.',
        'Ask, Enhance and planning run in the background without opening an Orca chat. Implementation opens its own work chat.'
      ) +
      '</p>' +
      '<p>' +
      t(
        'Orca 계정과 연결된 도구에 목표, 프로젝트 정보와 파일 이름을 보냅니다. 질문과 계획은 각각 허용한 경우에만 파일 일부를 보냅니다. 담기는 초안만 작성합니다. 연결한 초안을 전송하면 원래 질문, 선택한 항목의 제목과 근거 위치를 함께 보냅니다. 비밀값은 제외하세요.',
        'The tool linked to your Orca account receives your goal, project details, file names and excerpts enabled separately for Ask and planning. A follow-up includes your original question, selected titles and references. Omit secrets.'
      ) +
      '</p>' +
      '<p class="muted note">' +
      t(
        '계획과 실행에 사용량이 차감될 수 있어요. 공급자와 도구의 자체 기록은 별도로 남을 수 있습니다.',
        'Planning and execution can consume quota. Providers and their tools may keep separate records.'
      ) +
      '</p>'
  )
  renderInventory()
  renderWork()
  renderSettings()
  if (groupEdit) renderGroups()
  updateControls()
}
function plannerName() {
  if (policy.planner === 'local') return t('로컬 규칙', 'Local rules')
  return policy.planner === 'auto'
    ? t('Orca 자동 선택', 'Orca Auto')
    : names[policy.planner] || policy.planner
}

function plannerOptions() {
  const available = snapshot.providers.filter(
    (p) => Object.hasOwn(names, p.id) && p.accounts?.length && p.models?.length
  )
  const rows = available.map((p) => [p.id, names[p.id]])
  if (Object.hasOwn(names, policy.planner) && !available.some((p) => p.id === policy.planner))
    rows.push([policy.planner, names[policy.planner] + t(' · 사용 불가', ' · unavailable')])
  return [['auto', t('Orca 자동 선택', 'Orca Auto')], ['local', t('로컬 규칙', 'Local rules')], ...rows]
}

// Keep the user's last manual priority across reloads, including v4 settings.
function applyPriority() {
  if (policy.allowUltra || policy.allowPersistent) {
    if (!['balanced', 'economy', 'quality'].includes(policy.priorStrategy))
      policy.priorStrategy = policy.strategy
    policy.strategy = 'quality'
  } else if (policy.priorStrategy) {
    if (['balanced', 'economy', 'quality'].includes(policy.priorStrategy))
      policy.strategy = policy.priorStrategy
    delete policy.priorStrategy
  }
}
function tokenBadge(conditional = false) {
  const label = conditional
    ? t('AI 재시도 시 토큰 사용량이 늘 수 있습니다', 'An AI retry can use more tokens')
    : t('토큰 사용량이 늘 수 있습니다', 'May use more tokens')
  return (
    '<span class="token-badge" title="' +
    label +
    '" aria-label="' +
    label +
    '">' +
    (conditional ? t('재시도 시 ↑', 'Retry ↑') : t('토큰 ↑', 'Tokens ↑')) +
    '</span>'
  )
}
function renderSettings() {
  if (!snapshot) return
  const sel = (key, label, values, full = false) =>
    `<label class="${full ? 'full' : ''}">${esc(label)}<select data-setting="${key}"${key === 'strategy' && (policy.allowUltra || policy.allowPersistent) ? ' disabled data-unavailable' : ''}>${values.map(([id, text]) => `<option value="${esc(id)}" ${policy[key] === id ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select></label>`
  const automatic = ['', t('자동', 'Auto')]
  const provider = snapshot.providers.find((a) => a.id === policy.agent)
  const model = provider?.models.find((m) => m.id === policy.model)
  const special = ['ultra', 'persistent']
  const allowed = (e) =>
    e === 'ultra' ? policy.allowUltra : e === 'persistent' ? policy.allowPersistent : true
  const optionsFor = (id) =>
    snapshot.providers
      .filter(
        (a) =>
          a.id === 'codex' && (!policy.agent || policy.agent === a.id) && !policy.blocked.includes(a.id)
      )
      .flatMap((a) => a.models)
      .filter((m) => (!policy.model || policy.model === m.id) && m.efforts?.includes(id))
  const extended = special.filter((e) => allowed(e) && optionsFor(e).length)
  const levels = [
    ...new Set([
      ...(model?.efforts || []).filter((e) => e !== 'none' && !special.includes(e)),
      ...extended
    ])
  ]
  const missing = policy.effort && !levels.includes(policy.effort)
  const named = (e) => (e === 'ultra' ? 'Ultra' : e === 'persistent' ? 'Persistent' : e)
  const extra = (id, field, label) => {
    const eligible = optionsFor(id).length
    const locked = !eligible && !policy[field]
    return (
      '<label class="line extended-choice"><input type="checkbox" data-setting="' +
      field +
      '" ' +
      (policy[field] ? 'checked ' : '') +
      (locked ? 'disabled data-unavailable ' : '') +
      '><span><b>' +
      named(id) +
      '</b> · ' +
      esc(label) +
      (eligible
        ? ''
        : '<small>' +
          t('현재 선택에서 지원 모델 없음', 'No supported model in this selection') +
          '</small>') +
      '</span>' +
      tokenBadge() +
      '</label>'
    )
  }
  const advanced = extended.length > 0 || special.includes(policy.effort)
  const effortControl =
    (levels.length || missing
      ? sel(
          'effort',
          t('추론 수준', 'Reasoning effort'),
          [
            automatic,
            ...levels.map((m) => [m, named(m)]),
            ...(missing
              ? [[policy.effort, named(policy.effort) + t(' · 사용 불가', ' · unavailable')]]
              : [])
          ],
          true
        )
      : '') +
    (missing
      ? '<p class="bad note">' +
        t(
          '고정한 추론 수준을 지원하지 않습니다. 모델을 바꾸거나 자동을 선택하세요.',
          'Pinned effort unavailable. Change model or select Auto.'
        ) +
        '</p>'
      : '')
  const routingOptions =
    '<fieldset class="extended"><legend>' +
    t('Codex 실행 옵션', 'Codex execution') +
    '</legend>' +
    extra('ultra', 'allowUltra', t('여러 에이전트에 작업 위임', 'Delegate to other agents')) +
    extra('persistent', 'allowPersistent', t('장시간 작업 지속', 'Keep working on longer tasks')) +
    '<p class="muted note">' +
    t(
      '하나라도 켜면 품질 우선입니다. 작업 위임이나 장시간 실행으로 토큰 사용량이 크게 늘 수 있어요. 둘 다 끄면 이전 우선순위로 돌아갑니다.',
      'Either option sets Quality. Delegation or longer runs can use many more tokens. Turn both off to restore your previous preference.'
    ) +
    '</p>' +
    (advanced ? effortControl : '') +
    '</fieldset>'
  const fields = [
    sel('strategy', t('우선순위', 'Preference'), [
      ['economy', t('절약', 'Economy')],
      ['balanced', t('균형', 'Balanced')],
      ['quality', t('품질', 'Quality')]
    ]),
    sel('planner', t('계획 도우미', 'Planner'), plannerOptions()),
    `<label>${t('예비 사용량 (%)', 'Reserve (%)')}<input data-setting="reserve" min="0" max="95" type="number" value="${esc(policy.reserve)}"></label>`,
    `<label>${t('최대 실행 횟수', 'Max launches')}<input data-setting="limit" min="1" max="6" type="number" value="${esc(policy.limit)}"></label>`,
    policy.autoCheck
      ? ''
      : sel(
          'check',
          t('로컬 검증', 'Local verification'),
          ['diff', ...snapshot.context.checks.filter((k) => k !== 'diff')].map((k) => [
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
    !advanced ? effortControl : ''
  ].join('')
  const pick = snapshot.providers
    .map(
      (a) =>
        `<label class="line"><input data-provider="${esc(a.id)}" type="checkbox" ${policy.blocked.includes(a.id) ? '' : 'checked'}>${esc(a.name)}</label>`
    )
    .join('')
  const testOptions =
    '<label class="line space cost-choice"><input type="checkbox" data-setting="autoCheck" ' +
    (policy.autoCheck ? 'checked' : '') +
    '><span>' +
    t('테스트 자동 선택·실행 허용', 'Allow automatic local tests') +
    '</span>' +
    tokenBadge(true) +
    '</label>' +
    '<p class="muted note">' +
    t(
      '신뢰하는 작업 공간에서만 켜세요. 검사는 로컬에서 실행하며, 실패 후 AI가 수정을 재시도할 때 토큰을 더 씁니다.',
      'Runs project code locally. Enable only in a trusted workspace. An AI retry after a failed test uses more tokens.'
    ) +
    '</p>'
  const verify =
    !policy.autoCheck && policy.check !== 'diff'
      ? '<label class="line space"><input type="checkbox" data-setting="verifyFirst" ' +
        (policy.verifyFirst ? 'checked' : '') +
        '>' +
        t('버그 재현 우선 · 통과하면 실행 생략', 'Reproduce first · skip if green') +
        '</label>'
      : ''
  const expanded = !!$('settings').querySelector('details[open]')
  $('settings').innerHTML =
    '<div class="line spread"><h2>' +
    t('실행 설정', 'Settings') +
    '</h2>' +
    button('close', t('닫기', 'Done'), 'bare') +
    '</div>' +
    '<div class="line wrap spread space"><span class="clip">' +
    esc(groupName()) +
    '</span>' +
    button('groups', t('계정 관리', 'Manage accounts')) +
    '</div>' +
    '<label class="line space cost-choice"><input type="checkbox" data-setting="askCode" ' +
    (policy.askCode ? 'checked' : '') +
    '><span>' +
    t('질문에 코드·문서 일부 포함', 'Include excerpts in Ask') +
    '</span>' +
    tokenBadge() +
    '</label>' +
    '<label class="line space cost-choice"><input type="checkbox" data-setting="planCode" ' +
    (policy.planCode ? 'checked' : '') +
    '><span>' +
    t('프롬프트 향상·계획에 코드 일부 포함', 'Include excerpts in Enhance and planning') +
    '</span>' +
    tokenBadge() +
    '</label>' +
    '<p class="muted note">' +
    t(
      '켜면 도우미에게 최대 7개 파일의 일부를 보내 입력 토큰이 늘 수 있어요. 계획 설정은 자동 실행에도 적용됩니다.',
      'Sending excerpts from up to 7 files can increase input tokens. The planning option also applies to Auto.'
    ) +
    '</p>' +
    testOptions +
    fold(
      t('모델·한도·검증 설정', 'Models, limits & verification'),
      routingOptions +
        '<div class="fields">' +
        fields +
        '</div>' +
        verify +
        '<label class="line"><input type="checkbox" data-setting="knownOnly" ' +
        (policy.knownOnly ? 'checked' : '') +
        '>' +
        t('잔여량이 확인된 에이전트만 사용', 'Require known quota') +
        '</label>' +
        '<p class="muted note">' +
        t(
          '실행 한도에는 재시도를 포함합니다. 예비분은 새 작업을 보내기 전에 검사합니다.',
          'Retries count toward the limit. The reserve is checked before launch.'
        ) +
        '</p>' +
        '<p class="muted note">' +
        t(
          '계획 도우미는 실행 설정과 별도로 모델과 추론 수준을 선택합니다. 계정 그룹과 예비분은 함께 적용됩니다.',
          'The planner selects its own model and effort. Both stages respect your group and reserve.'
        ) +
        '</p>' +
        fold(t('사용할 에이전트', 'Allowed agents'), pick),
      expanded
    ) +
    (askDelete
      ? msg(
          t(
            '이 작업 공간의 모든 브랜치에서 초안과 답변, 로컬 보관 설정, 계획, 실행 기록, 복구용 백업, 모델 성과와 평가를 삭제합니다. Orca 세션은 유지됩니다.',
            'Clears drafts, answers, history storage choices, plans, runs, recovery backups, performance and ratings across all branches of this workspace. Orca sessions are kept.'
          ),
          true
        )
      : '') +
    '<div class="line wrap spread section">' +
    button(
      'clear',
      askDelete ? t('삭제 확인', 'Confirm clear') : t('저장된 기록 지우기', 'Clear history'),
      'bare danger'
    ) +
    button('reset', t('실행 기본값', 'Reset preferences'), 'bare') +
    '</div>'
}
function meter(value, warn = false) {
  return `<div class="meter ${value === null ? 'unknown' : ''}"><i class="${warn ? 'warn' : ''}" style="width:${Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0}%"></i></div>`
}
const emptyGroups = () => ({ pools: [], selected: '', revision: '' })
let groupEdit = null
const pool = () => snapshot?.groups?.pools.find((p) => p.id === snapshot.groups.selected)
const accounts = () =>
  (snapshot?.providers || []).flatMap((a) =>
    (a.accounts || []).map((row) => ({ ...row, provider: a.name, id: a.id }))
  )
const groupName = () => pool()?.name || t('현재 계정', 'Current logins')
const strategies = () => [
  ['auto', t('자동 · 작업에 맞게', 'Auto · adapt to the task')],
  ['economy', t('절약 · 초기화 임박 순', 'Economy · nearest reset')],
  ['balanced', t('균형 · 잔여량이 많은 순', 'Balance · most remaining')],
  ['performance', t('성능 · 작업 여유와 속도', 'Performance · headroom & speed')],
  ['priority', t('지정한 순서', 'Priority order')],
  ['reserve', t('예비분 보존', 'Protect reserves')],
  ['custom', t('직접 정한 규칙', 'Custom rules')]
]
const rules = () => [
  ['reset', t('한도 초기화가 가까운 순', 'Soonest limiting reset')],
  ['weekly', t('주간 초기화가 가까운 순', 'Soonest weekly reset')],
  ['remaining', t('잔여량이 많은 순', 'Most remaining')],
  ['session', t('단기 한도만 있는 계정 우선', 'Short window only first')],
  ['active', t('현재 계정 우선', 'Prefer active')],
  ['order', t('내가 정한 순서', 'My order')]
]
const optionList = (choices, selected) =>
  choices
    .map(
      ([key, label]) =>
        '<option value="' +
        esc(key) +
        '" ' +
        (key === selected ? 'selected' : '') +
        '>' +
        esc(label) +
        '</option>'
    )
    .join('')
const dateTime = (ms) =>
  ms
    ? new Date(ms).toLocaleString(lang === 'ko' ? 'ko-KR' : 'en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      })
    : ''
function accountCard(row, suggested) {
  const limit = Math.max(policy.reserve, pool()?.floors[row.key] || 0)
  const disabled = !!(
    row.unavailable ||
    policy.blocked.includes(row.id) ||
    (pool() && !pool().members.includes(row.key))
  )
  const badge = row.duplicate
    ? t('중복', 'Duplicate')
    : disabled
      ? t('제외', 'Off')
      : row.active
        ? t('사용 중', 'Active')
        : row.key === suggested
          ? t('추천', 'Suggested')
          : ''
  const title =
    '<div class="line spread wrap"><b>' +
    esc(row.provider) +
    ' <span class="muted">' +
    esc(row.label) +
    '</span></b>' +
    (badge ? tag(badge) : '') +
    '</div>'
  const labels = {
    session: t('세션', 'Session'),
    weekly: t('주간', 'Weekly'),
    monthly: t('월간', 'Monthly')
  }
  const windows = ['session', 'weekly', 'monthly']
    .map((k) => row.windows.find((w) => w.name === k))
    .filter(Boolean)
    .map(
      (w) =>
        '<div class="window"><span>' +
        labels[w.name] +
        '</span>' +
        meter(w.left, w.left <= limit) +
        '<span class="num">' +
        w.left +
        '%</span></div>' +
        (w.reset
          ? '<small class="when">' + t('초기화 ', 'Resets ') + esc(dateTime(w.reset)) + '</small>'
          : '')
    )
    .join('')
  return (
    '<details class="account"><summary>' +
    title +
    '<span class="num">' +
    (row.remaining === null ? '—' : row.remaining + '%') +
    '</span></summary>' +
    (windows || '<small>' + t('최신 사용량을 확인할 수 없어요.', 'No current reading.') + '</small>') +
    '<div class="line spread wrap"><small>' +
    t('예비 ', 'Reserve ') +
    esc(limit) +
    '%' +
    (row.held ? ' · ' + t('작업 중 ', 'In flight ') + esc(row.held) + '%p' : '') +
    '</small><small>' +
    esc(row.updated ? dateTime(row.updated) + t(' 기준', ' observed') : '') +
    '</small></div></details>'
  )
}
function renderInventory() {
  const el = $('inventory')
  if (!snapshot) {
    el.hidden = true
    el.innerHTML = ''
    return
  }
  el.hidden = false
  const rows = accounts()
  const c = snapshot.context
  const open = !!el.querySelector(':scope > details:first-child[open]')
  let inside = ''
  if (!ready)
    inside = '<p class="muted note">' + t('사용량을 확인하고 있어요…', 'Reading quota…') + '</p>'
  else if (!snapshot.providers.length)
    inside = msg(
      t(
        '에이전트를 찾을 수 없어요. Orca 설치와 로그인을 확인하세요.',
        'No agents found. Check installation and sign-in in Orca.'
      )
    )
  for (const a of snapshot.providers) {
    const selected = rows.filter((v) => v.id === a.id)
    if (selected.length) {
      const current = selected.find((v) => v.active)
      const alt = selected
        .filter(
          (row) =>
            !row.unavailable &&
            row.canSwitch &&
            !row.active &&
            (!pool() || pool().members.includes(row.key)) &&
            row.remaining > Math.max(policy.reserve, pool()?.floors[row.key] || 0)
        )
        .sort((a, b) => b.remaining - a.remaining)[0]
      const suggested =
        current &&
        current.remaining !== null &&
        current.remaining <= Math.max(policy.reserve, pool()?.floors[current.key] || 0) + 5
          ? alt?.key
          : ''
      inside += selected.map((v) => accountCard(v, suggested)).join('')
    } else {
      const off = a.unavailable || policy.blocked.includes(a.id) || !!pool()
      const q = off ? null : a.remaining
      inside +=
        '<div class="provider"><span class="clip">' +
        esc(a.name) +
        '</span>' +
        meter(q, q !== null && q <= policy.reserve) +
        '<span class="num">' +
        (off ? t('제외', 'Off') : q === null ? t('미확인', 'N/A') : q + '%') +
        '</span></div>'
    }
  }

  const details = t('계정과 사용량', 'Accounts & usage') + (rows.length ? ' · ' + rows.length : '')
  el.innerHTML = fold(
    details,
    '<div class="line spread wrap space"><small>' +
      esc(groupName()) +
      (pool()?.switching ? ' · ' + t('자동 전환', 'Auto-switch') : '') +
      '</small>' +
      (rows.length ? button('groups', t('계정 관리', 'Manage accounts'), 'bare') : '') +
      '</div>' +
      (rows.length
        ? '<p class="muted note">' +
          t(
            '잔여량이 가장 적은 구간을 표시해요. 계정을 눌러 자세히 보세요.',
            'Shows the tightest remaining limit. Select a login for details.'
          ) +
          '</p>'
        : '') +
      inside,
    open
  )
  if (c.stack.length || c.dirty.length || c.hints.length || c.checks.length || c.choices?.length)
    el.innerHTML += fold(
      t('프로젝트 정보', 'Project context'),
      '<div class="tags">' +
        [
          ...c.stack,
          ...c.hints,
          ...(c.choices || []),
          ...c.checks.map((k) => commands[k]),
          ...(c.tools || [])
        ]
          .map(tag)
          .join('') +
        '</div><p class="muted note">' +
        t('기존 변경 파일', 'Existing changes') +
        ' · ' +
        c.dirty.length +
        '</p>'
    )
}
function beginGroups() {
  dropRetry()
  groupEdit = JSON.parse(JSON.stringify(snapshot.groups || emptyGroups()))
  $('settings').hidden = true
  $('options').setAttribute('aria-expanded', 'false')
  renderGroups()
  $('groups').scrollIntoView?.({ block: 'nearest' })
}
function endGroups() {
  groupEdit = null
  $('groups').innerHTML = ''
  $('groups').hidden = true
  $('composer').hidden = !!active()
  updateControls()
}
const pickedGroup = () => groupEdit.pools.find((p) => p.id === groupEdit.selected)
function renderGroups() {
  if (!groupEdit) return
  const box = $('groups'),
    group = pickedGroup()
  box.hidden = false
  $('composer').hidden = true
  const choices = [
    ['', t('현재 계정 유지', 'Use current logins')],
    ...groupEdit.pools.map((p) => [p.id, p.name])
  ]
  let html =
    '<div class="line spread wrap"><h2>' +
    t('프로젝트 계정', 'Project accounts') +
    '</h2>' +
    button('group-add', t('그룹 추가', 'New group'), 'bare') +
    '</div>' +
    '<label class="space">' +
    t('사용할 그룹', 'Use group') +
    '<select data-group="selected">' +
    optionList(choices, groupEdit.selected) +
    '</select></label>'
  if (group) {
    const rows = accounts().filter((r) => !r.duplicate)
    const byKey = (key) => rows.find((a) => a.key === key)
    const member = (key) => {
      const a = byKey(key)
      const caption = a
        ? a.provider + ' ' + a.label + (a.active ? t(' · 사용 중', ' · Active') : '')
        : t('연결 끊김', 'Disconnected') + ' #' + key.slice(0, 4)
      const checked = group.members.includes(key)
      return (
        '<label class="line member"><input type="checkbox" data-member="' +
        esc(key) +
        '" ' +
        (checked ? 'checked' : '') +
        '><span>' +
        esc(caption) +
        '</span><small>' +
        (a?.remaining != null ? esc(a.remaining) + '%' : '—') +
        '</small></label>'
      )
    }
    const order = group.members
      .map((key, i) => {
        const a = byKey(key)
        return (
          '<div class="quotaRow"><span>' +
          esc(a ? a.provider + ' ' + a.label : '#' + key.slice(0, 4)) +
          '</span>' +
          '<input aria-label="' +
          esc(t('예비 사용량', 'Reserve') + ' ' + (a?.label || key.slice(0, 4))) +
          '" data-floor="' +
          esc(key) +
          '" type="number" min="0" max="95" placeholder="' +
          policy.reserve +
          '" value="' +
          esc(group.floors[key] ?? '') +
          '">' +
          (i
            ? '<button class="bare" data-action="move-' +
              i +
              '" aria-label="' +
              esc(t('위로 이동', 'Move up') + ' ' + (a?.label || i)) +
              '">↑</button>'
            : '') +
          '</div>'
        )
      })
      .join('')
    const priorities =
      group.strategy === 'custom'
        ? '<p class="muted note">' +
          t('같은 조건이면 다음 규칙을 적용합니다.', 'Resolve ties with the next rule.') +
          '</p>' +
          [0, 1, 2]
            .map(
              (i) =>
                '<label class="space">' +
                t('규칙 ', 'Rule ') +
                (i + 1) +
                '<select data-rule="' +
                i +
                '">' +
                optionList([['', t('없음', 'None')], ...rules()], group.rules[i] || '') +
                '</select></label>'
            )
            .join('')
        : ''
    html +=
      '<label>' +
      t('그룹 이름', 'Group name') +
      '<input type="text" data-group="name" maxlength="40" value="' +
      esc(group.name) +
      '"></label>' +
      '<p class="muted note">' +
      t(
        '이 프로젝트의 목표와 코드를 공유할 수 있는 계정만 선택하세요. 같은 프로젝트의 워크트리에 함께 적용됩니다.',
        'Choose only accounts allowed to process this project. This applies across its worktrees.'
      ) +
      '</p>' +
      [...new Set([...rows.map((a) => a.key), ...group.members])].map(member).join('') +
      '<label class="line space"><input type="checkbox" data-group="switching" ' +
      (group.switching ? 'checked' : '') +
      '>' +
      t('계획과 실행에 자동 계정 전환 허용', 'Allow account switching for planning and execution') +
      '</label>' +
      (group.switching
        ? msg(
            t(
              'Codex·Claude의 이 기기 기본 계정도 바뀌며, 다른 대화의 다음 메시지에 영향을 줄 수 있습니다. 현재 계정도 그룹에 포함하세요.',
              'Switching Codex or Claude changes the login on this machine. Other chats may use it on their next turn. Include the current login.'
            )
          )
        : '') +
      (group.switching
        ? '<label>' +
          t('전환 방식', 'Strategy') +
          '<select data-group="strategy">' +
          optionList(strategies(), group.strategy) +
          '</select></label>' +
          priorities
        : '') +
      (order
        ? fold(
            t('계정 순서와 예비 사용량 (%)', 'Order & reserve (%)'),
            '<p class="muted note">' +
              t(
                '공통 예비분보다 높은 값만 적용됩니다.',
                'Only reserves above the shared minimum take effect.'
              ) +
              '</p>' +
              order,
            group.strategy === 'priority' || group.strategy === 'reserve'
          )
        : '') +
      '<p class="muted note">' +
      t(
        '질문·계획·실행에는 그룹에 포함한 계정만 사용합니다. Antigravity는 현재 계정만 지원합니다.',
        'Ask, planning and execution use only group members. Antigravity uses the active login only.'
      ) +
      '</p>' +
      button('group-remove', t('그룹 삭제', 'Delete group'), 'bare danger')
  } else
    html +=
      '<p class="muted note">' +
      t(
        'Orca에 로그인된 현재 계정으로 작업합니다. 그룹을 만들면 사용할 계정과 전환 방식을 지정할 수 있어요.',
        'Use the current Orca logins. Create a group to restrict accounts or allow automatic switching.'
      ) +
      '</p>'
  box.innerHTML =
    html +
    '<div class="line end wrap section">' +
    button('group-cancel', t('취소', 'Cancel'), 'bare') +
    button(
      'group-save',
      group?.switching ? t('전환 허용 및 저장', 'Allow switching & save') : t('적용', 'Apply'),
      'primary'
    ) +
    '</div>'
  updateControls()
}
async function groupAction(a) {
  if (a === 'groups') {
    beginGroups()
    return
  }
  if (!groupEdit) return
  const g = pickedGroup()
  if (a === 'group-cancel') {
    endGroups()
    return
  }
  if (a === 'group-add') {
    if (groupEdit.pools.length >= 12) throw Error('INVALID_POOL')
    const id = 'g' + Date.now().toString(36)
    groupEdit.pools.push({
      id,
      name: t('내 그룹 ', 'My group ') + (groupEdit.pools.length + 1),
      members: [],
      floors: {},
      strategy: 'auto',
      switching: false,
      rules: ['reset', 'remaining', 'order']
    })
    groupEdit.selected = id
  } else if (a === 'group-remove' && g) {
    groupEdit.pools = groupEdit.pools.filter((p) => p.id !== g.id)
    groupEdit.selected = ''
  } else if (a.startsWith('move-') && g) {
    const i = Number(a.slice(5))
    if (i > 0 && i < g.members.length) g.members.splice(i - 1, 0, g.members.splice(i, 1)[0])
    renderGroups()
    const d = $('groups').querySelector('details')
    if (d) d.open = true
    return
  } else if (a === 'group-save') {
    if (groupEdit.pools.some((p) => !p.name.trim() || !p.members.length)) throw Error('INVALID_POOL')
    setBusy(t('계정 설정 저장 중', 'Saving preferences'))
    const w = snapshot.workspace.id
    const saved = await request('setGroups', { groups: groupEdit, consent: !!g?.switching })
    if (snapshot?.workspace.id !== w) return
    snapshot.groups = saved
    endGroups()
    if (book.preview) {
      await request('clear', { history: false })
      book.preview = null
    }
    renderBase()
    return
  }
  renderGroups()
}
$('groups').oninput = (e) => {
  const el = e.target
  if (el.dataset.group === 'name') pickedGroup().name = el.value
}
$('groups').onchange = (e) => {
  const field = e.target,
    { group, member, floor, rule } = field.dataset
  const g = pickedGroup()
  if (group === 'name') return
  if (group === 'selected') groupEdit.selected = field.value
  else if (group === 'switching') g.switching = field.checked
  else if (group === 'strategy') g.strategy = field.value
  else if (member) {
    g.members = g.members.filter((k) => k !== member)
    if (field.checked) g.members.push(member)
    else delete g.floors[member]
  } else if (floor) {
    if (field.value === '') delete g.floors[floor]
    else {
      g.floors[floor] = Math.min(95, Math.max(0, Math.round(+field.value)))
      field.value = g.floors[floor]
    }
    return
  } else if (rule != null) {
    g.rules[+rule] = field.value
    g.rules = [...new Set(g.rules.filter(Boolean))]
  }
  renderGroups()
}
function drawRoute(r, background = false) {
  if (!r) return msg(t('경로 없음', 'No route'), true)
  const a = r.account,
    e = a?.estimate
  const forecast = e
    ? [
        e.samples >= 3
          ? t('관측 ' + e.samples + '건 기준', 'Based on ' + e.samples + ' observations')
          : t('난이도 기준', 'Complexity estimate'),
        t('예상 약 ', 'About ') + e.cost + t('%p', ' pp'),
        e.seconds
          ? t('평균 ' + Math.ceil(e.seconds / 60) + '분', 'Avg ' + Math.ceil(e.seconds / 60) + ' min')
          : ''
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  const detail = [
    background ? t('백그라운드', 'Background') : '',
    r.rerouted === 'health' ? t('전송 전 도우미 변경', 'Planner changed before send') : '',
    r.reason,
    r.prior ? t('이전 경로 ', 'Previous route ') + r.prior : '',
    a?.change ? t('선택 계정으로 전환', 'Account switch') : '',
    forecast
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    '<div class="tags">' +
    [r.name, a?.label, r.model || t('기본 모델', 'Default model'), r.effort]
      .filter(Boolean)
      .map(tag)
      .join('') +
    '</div><small>' +
    esc(detail) +
    '</small>'
  )
}
const nextView = window.createGovernorNext({ t, esc, button, fold, msg })
let answerStep = null
const recentKey = (w) => JSON.stringify([w.id, w.branch || ''])
const desk = window.createGovernorTasks({
  t,
  esc,
  button,
  fold,
  async send(name, data) {
    const reply = await bridge.plugin.request(name, data, { timeoutMs: 15000 })
    if (!reply?.ok) throw Error(reply?.code || 'TASKS_SAVE')
    return reply.data
  },
  warn(code) {
    $('taskWarning').hidden = !code
    $('taskWarning').textContent = code ? errorText(code) : ''
  }
})
let expiredLink = false
let restoring = 0
function rememberDraft() {
  if (!snapshot) return
  if (answerStep) desk.suggestion(answerStep, !!$('transient').querySelector('.next-step details')?.open)
  else desk.save()
}
function edited(force = false) {
  const before = desk.current()
  const row = desk.edit(mode, $('goal').value, undo, transient?.expanded || '', force)
  if (row !== before || answerStep || retryToken) {
    ++restoring
    showExtra()
    expiredLink = !!row?.linked && !desk.find(row.parent)?.ticket
    renderWork()
  }
  desk.save()
  updateControls()
}
function isLivePlan(row = desk.current(), p = book.preview) {
  return !!(
    p &&
    row?.kind === 'plan' &&
    row.ref === p.key &&
    (row.linked
      ? p.plan.followUp && p.plan.goal.startsWith(row.input.trim() + '\n')
      : row.undo && row.expanded
        ? p.plan.goal === row.undo ||
          p.plan.goal === row.input.trim() ||
          (p.plan.goal.startsWith(row.undo + '\n') && p.plan.goal.endsWith('\n' + row.input.trim()))
        : p.plan.goal === row.input.trim()) &&
    (p.branch === undefined || p.branch === snapshot?.workspace.branch) &&
    p.context &&
    p.tasks &&
    Date.now() - p.created <= 60 * 60000
  )
}
function sameSettings(p) {
  return (
    samePolicy(policy, p.policy) && (snapshot.groups?.revision || '') === (p.policy.groupRevision || '')
  )
}
function savedPreview(row) {
  return {
    plan: {
      answer: row.output,
      traceId: row.trace,
      measuredTokens: row.tokens,
      localCheck: row.local
    },
    context: {}
  }
}
function renderEditor() {
  ++restoring
  mode = desk.mode
  const row = desk.current()
  showExtra()
  $('goal').value = row?.input || ''
  undo = row?.undo || ''
  transient = row?.expanded ? { expanded: row.expanded } : null
  expiredLink = !!row?.linked && !isLivePlan(row) && !desk.find(row.parent)?.ticket
}
async function resumeEditor() {
  renderEditor()
  const serial = restoring
  const row = desk.current()
  const source = row?.linked ? desk.find(row.parent) : row
  const ticket = source?.ticket
  if (!row || book.damage || active()) return
  let next
  if (ticket && (row.kind === 'answer' || (row.linked && !isLivePlan(row)))) {
    next = await request('canContinue', { token: ticket, details: true }).catch(() => false)
    if (serial !== restoring || desk.current() !== row || active() || book.damage) return
    if (row.linked) expiredLink = !next
  }
  if (row.kind !== 'answer') return
  const live = desk.live.get(row.id)
  const p = live?.p || savedPreview(row)
  const trace = live?.trace
  if (next?.token && next.token === ticket) {
    showAnswer({
      p,
      trace,
      next,
      selected: row.selected || [],
      instruction: row.instruction ?? next.instruction,
      input: row.input,
      stage: 'answer'
    })
    const details = $('transient').querySelector('.next-step details')
    if (details) details.open = !!row.details
  } else {
    showPlainAnswer(p, trace, undefined, !!row.suggested)
    if (!live && row.meta)
      $('transient')
        .querySelector('.box')
        ?.insertAdjacentHTML('beforeend', '<small class="muted">' + esc(row.meta) + '</small>')
    if (row.suggested && row.instruction)
      $('transient')
        .querySelector('.box')
        ?.insertAdjacentHTML(
          'beforeend',
          fold(
            t('이전 추천 문구', 'Previous suggestion'),
            '<p class="pre">' + esc(row.instruction) + '</p>'
          )
        )
  }
}
async function restoreDraft(id, s) {
  await desk.open(s.workspace, () => id === epoch && snapshot === s)
  if (id !== epoch || snapshot !== s) return
  desk.sync(book, s.workspace, active())
  await resumeEditor()
}
async function chooseTask(tab, id) {
  const owner = snapshot
  desk.select(tab, id)
  desk.save()
  const loading = resumeEditor()
  renderBase()
  await loading
  if (snapshot === owner) renderBase()
}
function taskControls() {
  const locked = busy || !ready || !!groupEdit || active() || !!book.damage
  const row = desk.current()
  const historyButton = $('taskHistory')
  historyButton.disabled = locked
  $('newTask').disabled = locked
  $('connection')
    .querySelectorAll('button')
    .forEach((el) => (el.disabled = locked))
  $('taskList')
    .querySelectorAll('button,input')
    .forEach((el) => (el.disabled = locked))
  $('resumeTask')
    .querySelectorAll('button')
    .forEach((el) => (el.disabled = locked))
  $('folded')
    .querySelectorAll('button')
    .forEach((el) => (el.disabled = locked))
  $('transient')
    .querySelectorAll('[data-action="task-fold"]')
    .forEach((el) => (el.disabled = locked))
  const linked = !!row?.linked
  const stale = linked && expiredLink && !isLivePlan(row)
  const limit = linked ? 1200 : 6000
  $('goal').maxLength = limit
  if (linked) {
    $('enhance').disabled = true
    $('attach').disabled = true
    if (stale || $('goal').value.length > limit) $('submit').disabled = true
  }
  if (row?.kind === 'run') $('submit').disabled = true
  const existing = isLivePlan(row)
  const revisit = existing && sameSettings(book.preview)
  $('submit').querySelector('span').textContent = revisit
    ? t('계획 확인', 'Show plan')
    : existing
      ? t('다시 계획', 'Re-plan')
      : mode === 'auto'
        ? t('자동 실행', 'Run Auto')
        : mode === 'plan'
          ? t('계획 보기', 'View plan')
          : t('질문하기', 'Ask')
  if (revisit) $('submit').disabled = locked
  if (existing && !revisit) {
    const launch = $('work').querySelector('[data-action="execute"]')
    if (launch) launch.disabled = true
  }
  $('enhance').hidden = linked
  $('attach').hidden = linked
  $('count').textContent = $('goal').value.length
    ? $('goal').value.length.toLocaleString() + ' / ' + limit.toLocaleString()
    : ''
  $('draftStatus').textContent =
    row?.kind === 'draft' && row.input.trim() && !desk.warning
      ? desk.stored
        ? t('로컬 보관', 'Local draft')
        : t('임시 보관', 'Temporary draft')
      : ''
  $('modes')
    .querySelectorAll('[data-mode]')
    .forEach((el) => {
      const r = desk.current(el.dataset.mode)
      const dot = el.dataset.mode !== mode && r?.kind === 'draft' && !!r.input.trim()
      el.classList.toggle('has-draft', !!dot)
      el.setAttribute('aria-label', el.textContent + (dot ? t(' · 작성 중', ' · Draft') : ''))
    })
}
function renderTasks() {
  const row = desk.current()
  const paused = book.run?.recovery && desk.rows.find((r) => r.kind === 'run' && r.ref === book.run.id)
  $('resumeTask').hidden = !paused || row === paused || active() || desk.listing || !!book.damage
  $('resumeTask').innerHTML = $('resumeTask').hidden
    ? ''
    : button('task-open-run', t('보류한 실행 보기', 'View paused run'), 'bare')
  $('taskHistory').textContent = t('작업 기록', 'History')
  $('taskHistory').setAttribute('aria-expanded', String(desk.listing))
  $('newTask').textContent = t('＋ 새 작업', '＋ New task')
  $('taskList').hidden = !desk.listing
  $('taskList').innerHTML = desk.listing ? desk.listHtml(book) : ''
  $('connection').innerHTML = desk.connection(row, expiredLink)
  $('connection').hidden = !$('connection').innerHTML
  const folded = !!row?.fold && !active() && !book.damage && !groupEdit && !desk.listing
  $('folded').hidden = !folded
  $('folded').innerHTML = folded
    ? button('task-fold', desk.kindName(row) + t(' 펼치기', ' · Expand'), 'bare')
    : ''
  $('transient').hidden =
    folded || active() || !!book.damage || !!groupEdit || desk.listing || !$('transient').innerHTML
}
async function taskAction(a) {
  if (!ready || active() || book.damage || groupEdit) return
  const row = desk.current()
  if (a === 'task-history') {
    desk.toggle()
    if (desk.listing) {
      $('settings').hidden = true
      $('options').setAttribute('aria-expanded', 'false')
    }
    renderWork()
  } else if (a === 'task-new') {
    await chooseTask(mode, '')
    $('goal').focus()
  } else if (a === 'task-open-run') {
    const paused = desk.rows.find((r) => r.kind === 'run' && r.ref === book.run?.id)
    if (paused) await chooseTask(paused.mode, paused.id)
  } else if (a === 'task-fold' && row) {
    row.fold = !row.fold
    desk.save()
    renderWork()
  } else if (a === 'task-detach' && row?.linked) {
    const draft = desk.create(mode, row.input)
    await chooseTask(mode, draft.id)
    $('goal').focus()
  } else if (a === 'task-undo' && row?.replaced) {
    const old = desk.find(row.replaced)
    delete row.replaced
    if (old?.mode === mode) await chooseTask(mode, old.id)
  } else if (a === 'task-keep') {
    desk.confirm('')
    renderWork()
  } else if (a === 'task-confirm' && desk.removing) {
    const group = desk.removing
    const rows = desk.rows.filter((v) => v.group === group)
    if (rows.some((r) => r.kind === 'run' && r.ref === book.run?.id && book.run?.recovery))
      throw Error('ALREADY_ACTIVE')
    const pending = rows.find((r) => r.kind === 'plan' && r.ref === book.preview?.key)
    const old = snapshot
    setBusy(t('기록 정리 중', 'Removing records'))
    if (pending) {
      await request('clear', { history: false, key: pending.ref })
      book.preview = null
    }
    await desk.forget(group)
    if (old !== snapshot) return
    if (row?.group === group) renderEditor()
    renderBase()
  }
}
$('taskList').addEventListener('change', (ev) => {
  if (ev.target.id !== 'keepTasks') return
  void handle(async () => {
    const on = ev.target.checked
    const owner = snapshot
    setBusy(t('보관 설정 변경 중', 'Updating storage'))
    await desk.save(on)
    if (owner === snapshot) renderWork()
  })
})
$('work').addEventListener('input', (e) => {
  if (!['revision', 'answer'].includes(e.target.id)) return
  const row = desk.current()
  if (!isLivePlan(row)) return
  row[e.target.id === 'answer' ? 'decision' : 'revision'] = e.target.value
  desk.save()
})
$('transient').addEventListener(
  'toggle',
  (e) => {
    if (e.target.closest?.('.next-step') && answerStep) desk.suggestion(answerStep, e.target.open)
  },
  true
)
const showingAnswer = () => answerStep?.stage === 'answer'
function syncNext() {
  if (showingAnswer())
    nextView.sync(
      answerStep,
      busy || !ready || !!groupEdit || active() || !!book.damage || answerStep.input !== $('goal').value,
      occupied
    )
}
function showAnswer(step) {
  const { p, trace } = step
  showExtra(
    t('답변', 'Answer'),
    p.plan.answer,
    (p.context.inventoryLimited
      ? msg(t('일부 파일은 목록에 포함되지 않았습니다.', 'File discovery was incomplete.'))
      : '') +
      nextView.render(step) +
      reviewDetails(p, trace) +
      usageLink(p)
  )
  answerStep = step
  renderWork()
  syncNext()
}
async function nextAction(type) {
  const step = answerStep
  if (
    !showingAnswer() ||
    step.input !== $('goal').value ||
    active() ||
    book.damage ||
    !ready ||
    groupEdit
  )
    throw Error('STALE_NEXT')
  desk.transfer(type, step)
  // Moving a suggestion is entirely local. No draft request, launch or retry.
  renderEditor()
  renderBase()
  $('goal').focus()
  $('goal').setSelectionRange(0, 0)
}
$('transient').addEventListener('input', (event) => {
  if (!showingAnswer() || busy) return
  const el = event.target
  if (el.id === 'nextPrompt') answerStep.instruction = el.value
  else if (el.dataset.lead !== undefined)
    answerStep.selected = Array.from($('transient').querySelectorAll('[data-lead]:checked'), (input) =>
      Number(input.dataset.lead)
    )
  else return
  desk.suggestion(answerStep, !!$('transient').querySelector('.next-step details')?.open)
  syncNext()
})
function usageLink(p) {
  if (p.plan.localCheck || (p.plan.followUp?.localOrigin && !p.plan.traceId))
    return (
      '<small class="muted">' +
      t('로컬 확인 · 모델 호출 0회', 'Checked locally · 0 model calls') +
      '</small>'
    )
  return stageLink(p)
}
function stageLink(p) {
  const id = p.plan.followUp?.flow || p.plan.traceId
  return id
    ? '<button class="bare ig-link" data-usage="' +
        esc(id) +
        '">' +
        (p.plan.followUp
          ? t('단계별 사용량', 'Usage by stage')
          : p.plan.reused
            ? t('응답 재사용', 'Reused reply')
            : p.plan.measuredTokens
              ? Number(p.plan.measuredTokens).toLocaleString(lang) + t(' 토큰', ' tokens')
              : t('사용량 보기', 'View usage')) +
        ' · #' +
        esc(id.slice(0, 6)) +
        '</button>'
    : ''
}
function projectNotes(p) {
  const m = p.plan.material
  if (!m?.sources.length) return []
  const roles = {
    rule: t('지침', 'Guide'),
    source: t('구현', 'Source'),
    test: t('검사', 'Test'),
    change: t('변경 파일', 'Changed')
  }
  return m.sources.map((f) => roles[f.purpose] + ' · ' + f.path + ':' + f.start + '–' + f.end)
}
function revisionNotes(run) {
  return (run?.revisions || []).map((v) =>
    [
      t(v.step + '단계', 'Step ' + v.step) + ' · ' + v.reason,
      v.guidance,
      [...v.focus, ...v.checks].join(' · ')
    ]
      .filter(Boolean)
      .join('\n')
  )
}
function plannerDetails(p, includeUsage = true) {
  const r = p.plan.plannerRoute
  const usage = includeUsage ? usageLink(p) : ''
  if (!r) return usage
  const title = [t('계획 도우미', 'Planner'), r.name, r.model, r.effort].filter(Boolean).join(' · ')
  const notes = projectNotes(p)
  const meta = notes.length
    ? '<h3>' + t('참고한 코드와 문서', 'Referenced excerpts') + '</h3>' + items(notes)
    : p.plan.material
      ? '<p class="muted note">' + t('파일 본문 제외', 'No file contents included') + '</p>'
      : ''
  return fold(title, drawRoute(r, p.plan.background) + meta) + usage
}
function tasks(p, done = 0) {
  return p.tasks
    .map(
      (step, i) =>
        `<div class="task"><span class="idx">${i < done ? '✓' : i + 1}</span><div><h3>${esc(step.title)}</h3><p class="pre">${esc(step.work)}</p>${drawRoute(step.route)}${step.tests.length || step.files.length ? fold(t('대상과 검증 항목', 'Files and checks'), items([...step.files, ...step.tests])) : ''}</div></div>`
    )
    .join('')
}
const selectedScope = (p) =>
  (p.plan.followUp?.leads || []).map(
    (x) => x.title + ' · ' + x.refs.map((r) => r.path + ':' + r.line).join(', ')
  )
function renderPreview(p) {
  if (!p.context || !p.tasks)
    return (
      '<div class="box">' +
      msg(t('이전 계획을 다시 만들어 주세요.', 'Regenerate this older plan.')) +
      button('task-fold', t('접기', 'Collapse'), 'bare') +
      '</div>'
    )
  const locked = p.blocks.length > 0 || p.plan.question
  const q = p.plan.question
  const follow = p.plan.followUp
  const original =
    follow && p.plan.source !== 'local' && !p.plan.brief.includes(p.plan.goal)
      ? '<p class="pre">' + esc(p.plan.goal) + '</p>'
      : ''
  const scope =
    follow?.leads.length && !p.plan.localCheck
      ? fold(
          t('선택한 작업', 'Selected scope') + ' · ' + follow.leads.length,
          items(selectedScope(p)) + original
        )
      : original
        ? fold(t('원래 요청과 조건', 'Original request and constraints'), original)
        : ''
  return `<div class="box"><div class="line wrap spread"><h2>${q ? t('결정이 필요해요', 'One decision') : t('실행 계획', 'Execution plan')}</h2>${tag(p.plan.source === 'local' ? t('로컬 규칙', 'Local rules') : names[p.plan.source] || p.plan.source)}</div>
 ${p.context.root ? '<p class="muted note">' + esc(t('대상 폴더 · ', 'Target folder · ') + p.context.root) + '</p>' : ''}
 ${plannerDetails(p)}${scope}
 ${p.plan.localCheck && p.tasks.length === 1 && p.plan.brief === p.tasks[0].work ? '' : '<p class="pre">' + esc(p.plan.brief) + '</p>'}
 ${q ? `<div class="notice">${esc(q)}</div><textarea id="answer" maxlength="6000" rows="2" placeholder="${t('원하는 결과를 적어주세요.', 'Specify the outcome.')}"></textarea>` : ''}
  ${p.reviews.map((x) => msg(x)).join('')}${p.blocks.map((x) => msg(x, true)).join('')}
  <p data-activity-note role="status" class="muted note" hidden></p>
 ${q ? '' : tasks(p) + fold(t('완료 조건', 'Acceptance checks'), items(p.plan.acceptance), true)}
 <p class="muted note">${t('순차 실행', 'Sequential')} · ${esc(p.policy.limit)}${t('회 한도', ' launch limit')} · ${esc(p.policy.check === 'diff' && !p.context.git ? t('보고 검토', 'Review report') : commands[p.policy.check])}</p>
 ${fold(t('계획 수정', 'Revise plan'), `<textarea id="revision" maxlength="6000" rows="3" placeholder="${t('유지하거나 바꿀 내용을 적어주세요.', 'Describe changes to the plan.')}"></textarea><div class="line end">${button('revise', t('반영하기', 'Revise'), 'bare')}</div>`)}
 <div class="line spread wrap section">${button('task-fold', t('접기', 'Collapse'), 'bare')}${button('export', t('저장', 'Save'), 'bare')}
 ${button(locked ? 'revise' : 'execute', q ? t('답변 반영', 'Apply answer') : locked ? t('다시 계획', 'Re-plan') : follow?.readOnly ? t('수정 허용 후 자동 실행', 'Allow edits and run') : t('이 계획으로 자동 실행', 'Run this plan'), 'primary')}</div></div>`
}

function renderRun(r) {
  const p = r.preview
  if (!p.tasks || !r.results)
    return (
      '<div class="box">' +
      msg(t('이전 버전의 실행은 Orca 대화에서 확인하세요.', 'Check this older run in its Orca chat.')) +
      '<small>' +
      esc(r.session) +
      '</small></div>'
    )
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
  const canResume =
    !active() &&
    !book.preview &&
    r.recovery &&
    (r.recovery === 'session' || (r.checkpoint && p.context.git && r.launches < p.policy.limit))
  const resume = canResume
    ? button(
        'recover',
        r.recovery === 'session' ? t('기존 대화 연결', 'Reconnect') : t('이어서 실행', 'Continue'),
        'primary'
      )
    : ''
  const pt = r.checkpoint
  const checkpoint = pt
    ? fold(
        t('저장된 작업', 'Saved progress'),
        '<p class="note">' +
          esc([dateTime(pt.at), pt.branch, pt.revision.slice(0, 8)].filter(Boolean).join(' · ')) +
          '</p>' +
          (pt.dirty.length ? items(pt.dirty.slice(0, 35)) : '') +
          (pt.next < p.tasks.length
            ? '<p>' + esc(t('다음 단계 · ', 'Next · ') + p.tasks[pt.next].title) + '</p>'
            : '')
      )
    : ''
  const adjustments = revisionNotes(r)
  const revised = adjustments.length
    ? fold(
        t('계획 조정', 'Plan adjustments') + ' · ' + adjustments.length,
        adjustments.map((v) => '<p class="pre note">' + esc(v) + '</p>').join('')
      )
    : ''
  const evidence = r.results
    .map(
      (v) =>
        `<div class="section"><h3>${v.number} · ${esc(v.route.name)} · ${esc(v.outcome)}</h3><p class="pre note">${esc(v.summary)}</p>${v.decisions?.length ? items(v.decisions) : ''}${v.next ? '<p class="note">' + esc(v.next) + '</p>' : ''}${v.observed ? '<small>' + esc(t('관측된 사용량 변화 ', 'Observed quota change ') + v.observed + '%p') + '</small><br>' : ''}<small>${t('에이전트 보고', 'Agent report')}</small>${items(v.claims)}${v.evidence.map((e) => `<div class="log ${e.ok ? 'good' : 'bad'}">${e.ok ? '✓' : '×'} ${esc(e.name)} · ${esc(e.info)}</div>`).join('')}</div>`
    )
    .join('')
  return `<div class="box"><div class="line spread"><span class="status">${t(...titles[r.phase])}</span><small>${r.launches} / ${p.policy.limit} ${t('회 실행', 'launches')}</small></div>
 <p>${esc((p.plan.followUp?.leads.map((l) => l.title).join(' · ') || (p.plan.followUp && p.plan.source !== 'local' ? p.plan.brief : p.plan.goal)).slice(0, 250))}</p>
 <div class="runmeter">${meter((n / p.tasks.length) * 100)}</div>
 <h3>${r.index + 1} / ${p.tasks.length} · ${esc(p.tasks[r.index].title)}</h3>${drawRoute(r.route)}
 <p class="note">${esc(r.status)}</p>
 ${p.plan.followUp ? (r.launches ? stageLink(p) : usageLink(p)) : ''}
 ${revised}${evidence ? fold(t('결과와 검증', 'Evidence'), evidence, !active() && !canResume) : ''}${checkpoint}${fold(t('단계와 완료 조건', 'Steps & acceptance'), plannerDetails(p, !p.plan.followUp) + tasks(p, n) + items(p.plan.acceptance))}
 ${fold(t('실행 기록', 'Activity'), log + `<small>${esc(r.session || r.handle)}</small>`)}
 ${!book.preview && book.remainingChecks?.length && r.phase === 'failed' && !r.recovery ? '<div class="section"><p class="note">' + esc(t('새 계획의 실행 한도로 실패한 검사만 다시 다룹니다. ', 'A new plan and launch budget will cover only failed checks. ') + book.remainingChecks.join(', ')) + '</p>' + button('fix-remaining', t('보완 계획 세우기', 'Plan remaining fixes'), 'primary') + '</div>' : ''}
 <div class="line wrap end section">${!active() && !r.recovery ? button('task-fold', t('접기', 'Collapse'), 'bare') : ''}${button('report', t('보고서 저장', 'Save report'), 'bare')}
 ${active() ? button('stop', t('후속 실행 중단', 'Stop queue'), 'danger') : (r.session ? button('answer', t('응답 확인', 'Read reply')) : '') + button('again', t('목표 불러오기', 'Reuse goal'), 'bare') + resume}</div>
 ${active() ? `<p class="muted note">${t('현재 에이전트는 Orca 대화에서 중지할 수 있어요.', 'Stop the current agent in its Orca chat.')}</p>` : ''}</div>`
}
function renderWork() {
  const row = desk.current()
  if ((active() || book.damage) && desk.listing) desk.toggle()
  if ((book.damage || active()) && answerStep) showExtra()
  $('composer').hidden = !!active() || !!groupEdit || !!book.damage || desk.listing
  renderTasks()
  const live = isLivePlan(row)
  const run = book.run
  const isRun = row?.kind === 'run' && row.ref === run?.id
  let html = ''
  if (book.damage) html = nextView.damage(book.damage)
  else if (active()) html = renderRun(run)
  else if (!desk.listing && !groupEdit && !row?.fold) {
    if (live) html = renderPreview(book.preview)
    else if (isRun) html = renderRun(run)
    else if (row?.kind === 'plan' || row?.kind === 'run') html = desk.archive(row)
  }
  $('work').innerHTML = html
  if (live && html && !active() && !book.damage) {
    if (!sameSettings(book.preview))
      $('work').insertAdjacentHTML(
        'afterbegin',
        msg(
          t(
            '실행 설정이 바뀌었습니다. 새 계획을 요청해 주세요.',
            'Settings changed. Request a fresh plan before running.'
          )
        )
      )
    if ($('revision')) $('revision').value = row.revision || ''
    if ($('answer')) $('answer').value = row.decision || ''
    if (row.revision && $('revision')) $('revision').closest('details').open = true
  }
  $('inventory').hidden = $('privacy').hidden = desk.listing
  $('history').hidden = !desk.listing
  $('insights').classList.toggle('in-history', desk.listing)
  const previous = (book.history || [])
    .map(
      (h) =>
        `<p class="log"><span class="stamp">${new Date(h.when).toLocaleDateString()}</span>${esc(h.title)} · ${esc(h.agent)} · ${esc(h.phase)}</p>`
    )
    .join('')
  const metrics = (book.stats || [])
    .filter((a) => a.counts > 0)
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
function reviewDetails(p, trace) {
  if (p.context.choices?.length)
    return (
      '<div class="line wrap">' +
      p.context.choices
        .map((path) => '<button data-project="' + esc(path) + '">' + esc(path) + '</button>')
        .join('') +
      '</div>'
    )
  if (!trace) return ''
  const c = p.context
  const location =
    trace.origin === 'plugin'
      ? t('Governor 설치본', 'Governor package')
      : trace.origin === 'unavailable'
        ? t('Governor 실행 정보', 'Governor status')
        : c.root || snapshot.workspace.label
  const helpers = names[p.plan.source]
  const checked = trace.files.length
  const caption = trace.local
    ? t('확인 근거', 'Local evidence')
    : checked && helpers
      ? t('참고한 파일 ' + checked + '개', checked + ' source files')
      : checked
        ? t('검토용으로 준비한 파일 ' + checked + '개', checked + ' files prepared for review')
        : t('확인 범위', 'Review scope')
  const metadata = [location, c.governorVersion && 'v' + c.governorVersion, ...c.stack]
    .filter(Boolean)
    .join(' · ')
  const h = trace.health
  const status =
    h &&
    [
      'Governor ' + h.version,
      h.status === 'running' ? t('실행 중', 'Running') : h.status,
      h.restarts && t('재시작 ' + h.restarts + '회', h.restarts + ' restarts'),
      h.consent && t('권한 확인 필요', 'Permission required')
    ]
      .filter(Boolean)
      .join(' · ')
  const tools = [
    ...c.checks.map((k) => (k === 'diff' ? 'git diff --check' : commands[k])),
    ...(c.tools || [])
  ]
  const note =
    helpers && !checked ? t('파일 본문이 포함되지 않았습니다.', 'No file contents included.') : ''
  const counts = trace.stats
  const scope =
    counts && helpers
      ? [
          t('로컬 검토 ' + trace.analyzed + '개', trace.analyzed + ' files reviewed locally'),
          t('전달 ' + checked + '개', checked + ' sent'),
          trace.retried
            ? t('재시도 포함 AI 2회', '2 calls with retry')
            : t('AI ' + (trace.recheck ? 2 : 1) + '회', trace.recheck ? '2 calls' : '1 call')
        ].join(' · ')
      : ''
  const summary =
    counts && counts.format
      ? [
          t('근거 대조 ' + counts.grounded + '건', counts.grounded + ' cross-referenced'),
          t('추가 확인 ' + counts.hypotheses + '건', counts.hypotheses + ' open'),
          counts.countered
            ? t('반대 근거 ' + counts.countered + '건', counts.countered + ' countered')
            : '',
          counts.invalid ? t('인용·형식 오류 ' + counts.invalid + '건', counts.invalid + ' invalid') : ''
        ]
          .filter(Boolean)
          .join(' · ')
      : ''
  const recheck = trace.recheck
    ? [
        counts?.rechecked
          ? t('추가 검토 완료', 'Recheck completed')
          : t('추가 검토 미확인 · 첫 답변 유지', 'Recheck unresolved · kept the first answer'),
        trace.recheck.model,
        trace.recheck.effort,
        trace.recheck.range
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  return fold(
    scope || caption + (helpers ? ' · ' + helpers : ''),
    (p.plan.plannerRoute ? drawRoute(p.plan.plannerRoute, p.plan.background) : '') +
      '<p class="muted note">' +
      esc(metadata) +
      '</p>' +
      (status ? '<p>' + esc(status) + '</p>' : '') +
      (summary ? '<p>' + esc(summary) + '</p>' : '') +
      (trace.parsed
        ? '<p class="muted note">' +
          esc(t('JS·TS 구문 분석 ' + trace.parsed + '개', trace.parsed + ' JS/TS files parsed')) +
          '</p>'
        : '') +
      (checked ? items(trace.files) : note ? '<p>' + esc(note) + '</p>' : '') +
      (recheck ? '<p class="muted note">' + esc(recheck) + '</p>' : '') +
      (tools.length
        ? '<p class="muted note">' +
          t('발견한 검사 · 실행하지 않음', 'Detected checks · not run') +
          '</p>' +
          items(tools)
        : '')
  )
}
function dropRetry() {
  retryToken = ''
  $('transient').querySelector('.retry-offer')?.remove()
}
function retryOption(offer, hasFiles) {
  if (!offer?.token || !offer.model) return ''
  retryToken = offer.token
  const target = [offer.name, offer.model, offer.effort].filter(Boolean).map(esc).join(' · ')
  return (
    '<div class="retry-offer"><b>' +
    target +
    '</b><p class="note">' +
    t('이전 요청에도 토큰이 사용됐을 수 있어요. ', 'The earlier request may already count. ') +
    (hasFiles
      ? t(
          '재시도하면 같은 질문과 파일 일부를 이 모델에 보내 토큰을 더 씁니다.',
          'Retrying sends the same question and excerpts to this model and uses more tokens.'
        )
      : t(
          '재시도하면 같은 질문을 이 모델에 보내 토큰을 더 씁니다.',
          'Retrying sends your question to this model and uses more tokens.'
        )) +
    '</p>' +
    button('retry', t('다른 모델로 다시 질문', 'Retry with this model')) +
    '</div>'
  )
}
function showExtra(type, text, details = '', offer, hasFiles = false) {
  answerStep = null
  dropRetry()
  if (offer) details = retryOption(offer, hasFiles) + details
  $('transient').hidden = !text && !details
  $('transient').innerHTML =
    text || details
      ? `<div class="box"><div class="line spread"><h2>${esc(type)}</h2>${desk.current()?.kind === 'answer' ? button('task-fold', t('접기', 'Collapse'), 'bare') : button('dismiss', t('닫기', 'Dismiss'), 'bare')}</div>${text ? '<p class="pre">' + esc(text) + '</p>' : ''}${details}</div>`
      : ''
}
function setBusy(text = '', cancel = false) {
  busy = !!text
  $('busy').hidden = !busy
  if (!cancel) $('elapsed').textContent = ''
  $('busy').querySelector('span').textContent = text
  $('cancel').hidden = !cancel
  updateControls()
}
async function handle(fn) {
  if (busy) return
  const id = epoch
  error()
  try {
    await fn()
  } catch (e) {
    if (id !== epoch) return
    if (e.message === 'BUSY') void updateActivity()
    error(e)
  } finally {
    if (id === epoch) {
      controller = null
      setBusy()
    }
  }
}
async function refresh(fresh = false, expected = '') {
  dropRetry()
  const id = ++epoch
  error()
  ready = false
  setBusy(t('작업 공간 확인 중', 'Checking workspace'))
  try {
    const s = await request('overview', { fast: true })
    if (id !== epoch) return
    if (expected && s.workspace.contextId && s.workspace.contextId !== expected)
      throw Error('FOCUS_CHANGED')
    const changed = !snapshot || recentKey(s.workspace) !== recentKey(snapshot.workspace)
    if (changed) {
      if (snapshot) {
        rememberDraft()
        snapshot = null
        book = {}
      }
      endGroups()
      $('goal').value = ''
      askDelete = false
      undo = ''
      showExtra()
      transient = null
      const prefs = await bridge.storage.get('prefs.' + s.workspace.id)
      if (id !== epoch) return
      policy = { ...defaults, ...prefs }
      applyPriority()
    }
    s.groups ||= emptyGroups()
    if (s.workspace.contextId) workspaceEventId = s.workspace.contextId
    ++activitySerial
    occupied = s.context.concurrent > 0
    snapshot = s
    book = s.book
    if (changed) {
      await restoreDraft(id, s)
      if (id !== epoch) return
    } else if (desk.sync(book, s.workspace, active())) renderEditor()
    renderBase()
    if (fresh) insights.invalidate()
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
    const changed = book?.run?.changed !== b.run?.changed
    book = b
    if (!controller && desk.sync(book, snapshot.workspace, active())) {
      renderEditor()
      renderBase()
    } else renderWork()
    if (changed) {
      if (!active()) insights.invalidate()
      const providers = await request('usage')
      if (w === snapshot?.workspace.id && id === refreshSerial && providers?.length) {
        snapshot.providers = providers
        renderInventory()
        updateControls()
      }
    }
  }
}
async function runPreview(p, reviewed) {
  if (occupied) return
  const id = epoch
  if (
    reviewed &&
    (!isLivePlan(desk.current(), p) ||
      desk.current().input !== $('goal').value ||
      !samePolicy(policy, p.policy) ||
      (snapshot.groups?.revision || '') !== (p.policy.groupRevision || ''))
  ) {
    // Never send a draft with different text or execution settings.
    throw Error('STALE_PLAN')
  }
  setBusy(t('경로와 예비 사용량 재확인 중', 'Rechecking route and reserve'))
  const before = snapshot.workspace.id
  const received = await request('start', {
    key: p.key,
    reviewed,
    ...(reviewed && p.plan.followUp?.readOnly ? { scopeApproved: true } : {})
  })
  if (id !== epoch || before !== snapshot?.workspace.id) return
  book = received
  desk.sync(book, snapshot.workspace, true)
  renderEditor()
  renderBase()
}
function effectiveGoal() {
  const text = $('goal').value.trim()
  if (!transient || !undo) return text
  if (text === transient.expanded) return undo
  return text.startsWith(undo) ? text : undo + '\n' + t('수정한 요구사항', 'Edited brief') + '\n' + text
}
async function updatePlannerUsage() {
  const current = snapshot
  const previous = current.providers
  const next = await request('catalog', { fresh: true })
  if (current !== snapshot || previous !== current.providers || busy || !next?.length) return
  current.providers = next
  renderInventory()
  if ($('settings').hidden) renderSettings()
}
async function awaitDraft(payload, id) {
  const signal = controller.signal
  const started = Date.now()
  const tick = () => {
    if (id !== epoch || signal.aborted) return
    const seconds = Math.max(1, Math.floor((Date.now() - started) / 1000))
    $('elapsed').textContent = ' · ' + seconds + t('초', 's')
  }
  const clock = setInterval(tick, 1000)
  try {
    let reply = await request(
      'draft',
      {
        lang,
        policy,
        branch: snapshot.workspace.branch || '',
        groupRevision: snapshot.groups?.revision || '',
        ...payload
      },
      signal
    )
    // A continuation carries no question or policy, so a slow response can never
    // trigger another model call. Losing the worker ends this request.
    while (reply?.pending) {
      if (id !== epoch || signal.aborted) return
      tick()
      reply = await request('draftWait', { ticket: reply.pending }, signal)
    }
    if (id !== epoch || signal.aborted) return
    return reply
  } finally {
    clearInterval(clock)
    if (id === epoch) $('elapsed').textContent = ''
  }
}
async function analyze(filters) {
  if (busy || groupEdit || active() || !ready) return
  const id = epoch
  controller = new AbortController()
  setBusy(t('모델 성과를 분석하고 있어요', 'Analyzing model performance'), true)
  try {
    const result = await awaitDraft({ ...filters, mode: 'ask', analysis: true }, id)
    if (result?.refreshUsage) void updatePlannerUsage().catch(() => {})
    return result
  } finally {
    if (id === epoch) {
      controller = null
      setBusy()
    }
  }
}
async function compose(type, retry, transition = {}) {
  const prior = desk.current()
  const revising = transition.repair || transition.reviseFrom || transition.revision
  const goal = transition.repair ? book.run.preview.plan.goal : transition.revision || effectiveGoal()
  if (transition.revision) {
    const { revision, ...rest } = transition
    transition = rest
  }
  if (!revising && prior?.linked && (type === 'plan' || type === 'auto')) {
    const source = desk.find(prior.parent)
    if (!source?.ticket || expiredLink) throw Error('STALE_NEXT')
    transition = {
      next: { token: source.ticket, selected: prior.selected, instruction: $('goal').value.trim() }
    }
  }
  if (goal.length < 2 || goal.length > 6000) throw new Error('INVALID_GOAL')
  const id = epoch
  showExtra()
  controller = new AbortController()
  setBusy(
    type === 'ask'
      ? t('프로젝트와 관련 자료를 확인하고 있어요', 'Checking the project and relevant evidence')
      : t('요청을 분석하고 있어요', 'Analyzing the request'),
    true
  )
  const reply = await awaitDraft(
    { mode: type, goal, task: prior?.id || '', ...transition, ...(retry ? { retry } : {}) },
    id
  )
  if (!reply || id !== epoch) return
  insights.invalidate()
  const { preview: p, trace, providers, refreshUsage } = reply
  // A long answer may outlast another agent. Never re-enable a writer
  // from the original snapshot or launch it in response to a status event.
  if (occupied || p.context.concurrent) void updateActivity()
  if (refreshUsage) void updatePlannerUsage().catch(() => {})
  if (providers) {
    snapshot.providers = providers
    renderInventory()
    renderSettings()
  }
  if (type === 'ask') {
    desk.answer(mode, $('goal').value, undo, transient?.expanded || '', p, trace, reply.next)
    if (reply.next && !p.plan.note && p.plan.answer && !p.context.choices?.length) {
      const next = reply.next
      showAnswer({
        p,
        trace,
        next,
        selected: next.leads.map((_, i) => i),
        instruction: next.instruction,
        input: $('goal').value,
        undo,
        transient,
        stage: 'answer'
      })
      return
    }
    showPlainAnswer(p, trace, p.plan.note && !retry && reply.recovery)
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
    edited()
    showExtra(
      t('향상 결과', 'Enhanced'),
      [p.plan.note, p.plan.question].filter(Boolean).join('\n'),
      plannerDetails(p)
    )
    updateControls()
    return
  }
  book.preview = p
  if (revising) {
    desk.plan(p, 'plan', p.plan.goal, '', '', prior)
  } else {
    desk.plan(p, type, $('goal').value, undo, transient?.expanded || '')
  }
  renderEditor()
  renderBase()
  $('work').scrollIntoView?.({ block: 'nearest' })
  if (type === 'auto' && !p.blocks.length && !p.reviews.length && !p.plan.question)
    await runPreview(p, false)
}
function showPlainAnswer(p, trace, recovery, expired = false) {
  renderWork()
  showExtra(
    p.plan.note ? t('답변 미완료', 'No final answer') : t('답변', 'Answer'),
    p.context.choices?.length
      ? t('어느 프로젝트를 살펴볼까요?', 'Which project should I review?')
      : p.plan.note || p.plan.answer,
    (expired
      ? msg(
          t(
            '이전 답변입니다. 다음 작업을 시작하려면 다시 질문하세요.',
            'Previous answer. Ask again to get fresh next steps.'
          )
        )
      : '') +
      (p.context.inventoryLimited
        ? msg(t('일부 파일은 목록에 포함되지 않았습니다.', 'File discovery was incomplete.'))
        : '') +
      (trace?.origin === 'plugin' && (trace.stats?.grounded || trace.stats?.hypotheses)
        ? msg(
            t(
              '설치본을 검토했습니다. 수정을 이어가려면 Governor 소스 폴더에서 질문하세요.',
              'Reviewed the installed copy. Ask in the Governor source folder to continue with changes.'
            )
          )
        : '') +
      reviewDetails(p, trace) +
      usageLink(p),
    recovery,
    !!trace?.files?.length
  )
}
async function exportFile(r) {
  const p = r ? r.preview : book.preview
  const parts = [
    '# Governor',
    p.plan.goal,
    ...(p.plan.plannerRoute
      ? [
          [
            t('계획 도우미', 'Planner'),
            p.plan.plannerRoute.name,
            p.plan.plannerRoute.model,
            p.plan.plannerRoute.effort,
            p.plan.plannerRoute.account?.label
          ]
            .filter(Boolean)
            .join(' · ')
        ]
      : []),
    ...(p.plan.followUp?.leads.length
      ? ['## ' + t('선택한 작업', 'Selected scope'), ...selectedScope(p).map((x) => '- ' + x)]
      : []),
    ...projectNotes(p),
    ...(p.plan.corrections || []),
    '## ' + t('요구사항', 'Brief'),
    p.plan.brief,
    ...p.tasks
      .filter((v) => v.route?.account)
      .map((v) =>
        [
          v.title,
          v.route.account.label,
          v.route.reason,
          t('예상 사용량 ', 'Estimated usage ') + v.route.account.estimate.cost + '%p'
        ].join(' · ')
      ),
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
      ...(r.revisions?.length ? ['## ' + t('계획 조정', 'Plan adjustments'), ...revisionNotes(r)] : []),
      '## ' + t('실행 기록', 'Evidence'),
      r.phase,
      r.status,
      ...(r.checkpoint
        ? [
            t('저장된 작업', 'Saved work'),
            r.checkpoint.revision,
            ...r.checkpoint.dirty.map((x) => '- ' + x),
            ...p.tasks.slice(r.checkpoint.next).map((v) => t('남은 작업 · ', 'Remaining · ') + v.title)
          ]
        : []),
      ...r.events.map((v) => new Date(v.at).toISOString() + ' ' + v.text),
      ...r.results.map((v) =>
        [
          v.number + '. ' + v.summary,
          [v.route.name, v.route.model, v.route.effort, v.route.reason].filter(Boolean).join(' · '),
          ...v.claims,
          ...(v.decisions || []),
          v.next || '',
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
  dropRetry()
  applyPriority()
  await bridge.storage.set('prefs.' + snapshot.workspace.id, policy)
  renderBase()
}
function toggleSettings() {
  if (desk.listing) {
    desk.toggle()
    renderWork()
  }
  $('settings').hidden = !$('settings').hidden
  $('options').setAttribute('aria-expanded', String(!$('settings').hidden))
}
async function action(a) {
  if (a.startsWith('task-')) return taskAction(a)
  if (a === 'groups' || a.startsWith('group-') || a.startsWith('move-')) return groupAction(a)
  switch (a) {
    case 'next-plan':
      return nextAction('plan')
    case 'next-auto':
      return nextAction('auto')
    case 'next-reset':
      if (showingAnswer()) {
        answerStep.instruction = answerStep.next.instruction
        $('nextPrompt').value = answerStep.instruction
        desk.suggestion(answerStep, true)
        syncNext()
      }
      break
    case 'fix-remaining':
      if (book.remainingChecks?.length && !book.preview)
        await compose('plan', undefined, { repair: book.run.id })
      break
    case 'repair-book':
      if (!book.damage?.saved) return
      setBusy(t('기록 복구 중', 'Recovering records'))
      await request('repairBook', { id: book.damage.id, confirmed: true })
      await refresh()
      break
    case 'recover': {
      const r = book.run,
        w = snapshot.workspace.id
      setBusy(t('저장한 작업 확인 중', 'Checking saved work'))
      const next = await request('recover', { run: r.id, launches: r.launches })
      if (w === snapshot?.workspace.id) {
        book = next
        renderWork()
      }
      break
    }
    case 'retry':
      if (retryToken && mode === 'ask' && ready && !groupEdit && !active())
        await compose('ask', retryToken)
      break
    case 'dismiss':
      showExtra()
      renderWork()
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
      setBusy(t('기록 삭제 중', 'Clearing records'))
      await request('clear', { history: true })
      desk.reset()
      insights.reset()
      askDelete = false
      undo = ''
      transient = null
      $('goal').value = ''
      showExtra()
      snapshot = null
      book = {}
      await refresh()
      break
    case 'revise': {
      const answer = $('answer')?.value?.trim() || $('revision')?.value?.trim()
      if (!isLivePlan()) throw Error('STALE_PLAN')
      const p = book.preview.plan
      if (p.question && !answer) {
        $('answer').focus()
        return
      }
      const next =
        answer && book.preview.context.choices?.length
          ? p.goal + '\n' + t('대상 폴더 · ', 'Target folder · ') + answer
          : answer
            ? `${p.goal}\n${p.question || t('추가 요구사항', 'Revision')}\n${answer}`
            : p.goal
      if (next.length > 6000) throw new Error('TOO_LARGE')
      await compose('plan', undefined, {
        revision: next,
        ...(p.followUp ? { reviseFrom: book.preview.key } : {})
      })
      break
    }
    case 'execute':
      await runPreview(book.preview, true)
      break
    case 'again': {
      const row = desk.create('auto', book.run.preview.plan.goal)
      await chooseTask('auto', row.id)
      $('goal').focus()
      break
    }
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
  if (btn.dataset.entry && !busy && desk.listing) {
    const row = desk.find(btn.dataset.entry)
    if (row) {
      row.fold = false
      void handle(() => chooseTask(row.mode, row.id))
    }
    return
  }
  if (btn.dataset.erase && !busy && desk.listing) {
    desk.confirm(btn.dataset.erase)
    renderWork()
    return
  }
  if (btn.dataset.usage) {
    insights.jump(btn.dataset.usage)
    return
  }
  if (btn.dataset.project && !busy && mode === 'ask') {
    void handle(async () => {
      const goal = effectiveGoal() + '\n' + t('대상 폴더 · ', 'Target folder · ') + btn.dataset.project
      if (goal.length > 6000) throw Error('TOO_LARGE')
      undo = ''
      transient = null
      $('goal').value = goal
      edited()
      await compose('ask')
    })
    return
  }
  const a = btn.dataset.action
  if (a === 'stop' && busy) void action(a).catch(error)
  else if (a) void handle(() => action(a))
  else if (btn.dataset.mode && mode !== btn.dataset.mode) {
    void handle(() => chooseTask(btn.dataset.mode))
  }
})
$('goal').addEventListener('input', () => {
  const current = desk.current()
  if (current && current.kind !== 'draft') {
    undo = ''
    transient = null
  }
  edited()
})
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
  edited()
}
$('submit').onclick = () =>
  handle(async () => {
    if (isLivePlan()) {
      if (!sameSettings(book.preview)) return action('revise')
      desk.current().fold = false
      desk.save()
      renderWork()
      $('work').scrollIntoView?.({ block: 'nearest' })
      return
    }
    await compose(mode)
  })
$('cancel').onclick = () => controller?.abort()
$('locale').onclick = () => {
  dropRetry()
  lang = t('en', 'ko')
  if (desk.warning) $('taskWarning').textContent = errorText(desk.warning)
  if (showingAnswer()) showAnswer(answerStep)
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
    const id = epoch
    $('source').value = ''
    if (f.size > 24000 || !/\.(md|txt)$/i.test(f.name)) throw new Error('TOO_LARGE')
    const goal = [$('goal').value, (await f.text()).trim()].filter(Boolean).join('\n')
    if (id !== epoch) return
    if (goal.length > 6000) throw new Error('TOO_LARGE')
    $('goal').value = goal
    edited()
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
    if (k === 'agent') policy.model = ''
    if (['agent', 'model'].includes(k) && !['ultra', 'persistent'].includes(policy.effort))
      policy.effort = ''
    if (
      (k === 'allowUltra' && !policy.allowUltra && policy.effort === 'ultra') ||
      (k === 'allowPersistent' && !policy.allowPersistent && policy.effort === 'persistent')
    )
      policy.effort = ''
    if (k === 'check' || k === 'autoCheck') policy.verifyFirst = false
    if (provider)
      policy.blocked = field.checked
        ? policy.blocked.filter((v) => v !== provider)
        : [...new Set([...policy.blocked, provider])]
    await savePolicy()
  })
bridge.plugin.on('governor.planner', (event) => {
  if (!controller || controller.signal.aborted || event.workspace !== snapshot?.workspace.id) return
  const phases = {
    preflight: t('계정·한도 확인 중', 'Checking account and quota'),
    waiting: t('첫 응답 대기 중', 'Waiting for a reply'),
    receiving: t('답변 수신 중', 'Receiving answer'),
    extended: t('답변 수신 중 · 대기 연장', 'Still receiving · wait extended'),
    validating: t('답변 검증 중', 'Checking the answer')
  }
  $('busy').querySelector('span').textContent = [
    event.checking && t('추가 근거 확인 중', 'Checking new evidence'),
    phases[event.phase] || t('계획 도우미', 'Planner'),
    event.name,
    event.model,
    event.effort
  ]
    .filter(Boolean)
    .join(' · ')
})
bridge.plugin.on('governor.update', (event) => {
  if (event.workspace !== snapshot?.workspace.id) return
  clearTimeout(changedTimer)
  changedTimer = setTimeout(() => readBook().catch(error), 180)
})
bridge.on('agent.status.changed', (event) => {
  const workspace = event.workspaceListId || event.workspaceId
  if (!workspace || workspace === workspaceEventId) void updateActivity()
})
window.addEventListener('focus', () => {
  if (occupied || showingAnswer() || book.preview) void updateActivity()
})
bridge.on('workspace.changed', (event) => {
  const key = event.context?.workspaceId || ''
  if (key !== workspaceEventId && workspaceEventId !== undefined) {
    rememberDraft()
    desk.reset()
    ++restoring
    controller?.abort()
    controller = null
    ++epoch
    ++activitySerial
    ++refreshSerial
    clearTimeout(changedTimer)
    occupied = false
    snapshot = null
    book = {}
    endGroups()
    $('settings').hidden = true
    $('settings').innerHTML = ''
    $('options').setAttribute('aria-expanded', 'false')
    $('goal').value = ''
    undo = ''
    transient = null
    showExtra()
    renderBase()
    void refresh(false, key)
  } else if (snapshot && key === workspaceEventId) void updateActivity()
  workspaceEventId = key
})
async function init() {
  const saved = await bridge.storage.get('language')
  if (['ko', 'en'].includes(saved)) lang = saved
  renderBase()
  await refresh()
}
init().catch(error)
