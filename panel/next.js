// Only the worker can validate an existing suggestion. These buttons
// prepare a draft locally and never submit a plan or launch a writer.
window.createGovernorNext = ({ t, esc, button, fold, msg }) => {
  function choice(step) {
    const selected = step.next.leads.filter((_, i) => step.selected.includes(i))
    const empty = step.next.leads.length > 0 && !selected.length
    const invalid = step.instruction.trim().length < 2
    const simple =
      !step.next.cautious &&
      selected.length <= 1 &&
      selected.every((l) => l.grounded && !l.highRisk) &&
      step.instruction.trim() === step.next.instruction
    const note = empty
      ? t('항목을 하나 이상 선택하세요.', 'Select at least one item.')
      : invalid
        ? t('추천 프롬프트를 입력하세요.', 'Enter a prompt to continue.')
        : step.next.readOnly
          ? t(
              '점검 전용 요청입니다. 수정 전 다시 확인합니다.',
              'Read-only request. Changes need approval.'
            )
          : selected.some((x) => !x.grounded)
            ? t('추가 확인이 필요해 계획을 추천합니다.', 'Plan first to verify open questions.')
            : simple
              ? t('범위가 명확해 자동을 추천합니다.', 'A focused change. Auto is a good fit.')
              : selected.length > 1
                ? t(
                    '여러 항목을 함께 다뤄 계획을 추천합니다.',
                    'Plan first to coordinate these changes.'
                  )
                : t('변경 범위를 먼저 검토하세요.', 'Review the scope before running.')
    return { note, simple, disabled: empty || invalid }
  }
  function render(step) {
    const { leads } = step.next
    const list = leads
      .map(
        (lead, i) =>
          '<label class="next-item"><input type="checkbox" data-lead="' +
          i +
          '"' +
          (step.selected.includes(i) ? ' checked' : '') +
          '><span>' +
          esc(lead.title) +
          '<small>' +
          esc(
            (lead.grounded ? t('근거 대조', 'Cross-checked') : t('추가 확인', 'Needs verification')) +
              ' · ' +
              lead.refs.join(' · ')
          ) +
          '</small></span></label>'
      )
      .join('')
    return (
      '<div class="next-step">' +
      '<div class="next-top"><h3>' +
      t('다음 작업', 'Next step') +
      '</h3><span id="nextCount"></span></div>' +
      '<p id="nextNote" class="muted note" aria-live="polite"></p>' +
      '<div class="next-actions">' +
      button('next-plan', t('계획에 담기', 'Add to Plan')) +
      button('next-auto', t('자동에 담기', 'Add to Auto')) +
      '</div>' +
      '<p class="muted note">' +
      t(
        '초안만 채웁니다. 전송 전까지 토큰을 쓰지 않습니다.',
        'Fills a draft. No tokens used until you submit.'
      ) +
      '</p>' +
      fold(
        leads.length
          ? t('작업 범위와 추천 프롬프트', 'Scope and suggested prompt')
          : t('추천 프롬프트 보기·수정', 'Review suggested prompt'),
        list +
          '<label class="next-edit">' +
          t('추천 프롬프트', 'Suggested prompt') +
          '<textarea id="nextPrompt" maxlength="1200" rows="4">' +
          esc(step.instruction) +
          '</textarea></label>' +
          '<p class="muted note">' +
          t(
            '원래 질문과 제약을 유지합니다. 선택한 항목의 제목과 근거 위치만 덧붙입니다.',
            'Keeps your question and restrictions. Only selected titles and references are added.'
          ) +
          '</p>' +
          '<div class="line end">' +
          button('next-reset', t('추천값 복원', 'Restore suggestion'), 'bare') +
          '</div>'
      ) +
      '</div>'
    )
  }
  function sync(step, locked, occupied = false) {
    const box = document.querySelector('.next-step')
    if (!box || !step) return
    const { simple, disabled, note } = choice(step)
    const count = box.querySelector('#nextCount')
    count.textContent = step.next.leads.length
      ? t(step.selected.length + '개 선택', step.selected.length + ' selected')
      : ''
    const message = box.querySelector('#nextNote')
    const current =
      occupied && !disabled
        ? t(
            '다른 에이전트가 작업 중입니다. 계획은 지금 세울 수 있습니다.',
            'Another agent is working here. You can still create a plan.'
          )
        : note
    if (message.textContent !== current) message.textContent = current
    for (const mode of ['plan', 'auto']) {
      const el = box.querySelector('[data-action="next-' + mode + '"]')
      const suggested = !disabled && (simple && !occupied) === (mode === 'auto')
      el.classList.toggle('primary', suggested)
      el.setAttribute('aria-label', el.textContent + (suggested ? t(' · 추천', ' · Suggested') : ''))
      el.disabled = locked || disabled
      el.setAttribute('aria-describedby', 'nextNote')
    }
    box
      .querySelectorAll('input,textarea,[data-action="next-reset"]')
      .forEach((el) => (el.disabled = locked))
  }
  function damage(info) {
    return (
      '<div class="box damage" role="alert"><h2>' +
      t('작업 기록 복구 필요', 'Work records need attention') +
      '</h2>' +
      msg(
        info.saved
          ? t(
              '손상된 원본을 로컬에 백업했습니다. 복구 전까지 새 실행을 중단합니다.',
              'The damaged record was backed up locally. New runs are blocked pending recovery.'
            )
          : t(
              '백업에 실패해 원본을 그대로 두었습니다. 저장 공간을 확인하고 새로고침하세요.',
              'Backup failed. The original is intact. Check available storage and refresh.'
            ),
        true
      ) +
      (info.saved
        ? fold(
            t('복구 방법 보기', 'Review recovery'),
            '<p>' +
              t(
                '읽을 수 있는 이력과 통계를 복구하고 대기 중인 계획은 폐기합니다. 이전 실행은 자동으로 다시 시작하지 않습니다.',
                'Keep readable history and metrics. Discard pending plans. No earlier work restarts automatically.'
              ) +
              '</p>' +
              '<p>' +
              t(
                '먼저 Orca에서 진행 중인 작업이 없는지 확인하세요.',
                'Check Orca for any ongoing work first.'
              ) +
              '</p>' +
              button('repair-book', t('확인 후 기록 복구', 'Confirm and recover records'), 'primary')
          )
        : '') +
      '</div>'
    )
  }
  return { render, sync, damage }
}
