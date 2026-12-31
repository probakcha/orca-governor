'use strict'
// This view has no access to the Orca bridge. The worker returns bounded
// projections, and all provider and user text goes through the same escaper.
window.createGovernorInsights = function ({ t, esc, request, errorText, analyze, locked }) {
  const root = document.getElementById('insights')
  const content = document.getElementById('insightBody')
  const title = root.querySelector('summary')
  let workspace = '',
    language = '',
    view = 'models',
    scope = 'governor',
    days = 30,
    kind = '',
    role = '',
    offset = 0
  let serial = 0,
    data = null,
    report = null,
    wait = false,
    find = '',
    saving = false,
    filters = false,
    pending = null
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString(language))
  const time = (ms) =>
    ms == null
      ? '—'
      : ms < 1000
        ? num(ms) + 'ms'
        : ms < 60000
          ? num(Math.round(ms / 100) / 10) + t('초', 's')
          : Math.floor(ms / 60000) + t('분 ', 'm ') + Math.floor((ms / 1000) % 60) + t('초', 's')
  const stamp = (at) =>
    new Date(at).toLocaleString(language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
  const usd = (n) => (n < 0.0001 ? '<$0.0001' : '$' + n.toFixed(n < 1 ? 4 : 2))
  const rate = (n, total) => (total ? Math.round((n / total) * 100) + '%' : '—')
  const fraction = (n, total) => num(n) + ' / ' + num(total)
  const tokens = (x) =>
    x.tokens == null ? t('미확인', 'Unknown') : num(x.tokens) + t(' 토큰', ' tokens')
  const model = (x) =>
    x.mixed || x.usage?.mixed ? t('여러 모델', 'Multiple models') : x.usage?.model || x.model || x.agent
  function display(key) {
    const labels = {
      ask: ['질문', 'Ask'],
      plan: ['계획', 'Plan'],
      auto: ['자동 계획', 'Auto plan'],
      enhance: ['향상', 'Enhance'],
      execute: ['구현', 'Implementation'],
      insight: ['AI 분석', 'AI analysis'],
      build: ['기능 개발', 'Features'],
      debug: ['오류 수정', 'Debugging'],
      docs: ['문서', 'Documentation'],
      design: ['디자인', 'Design'],
      test: ['테스트', 'Testing'],
      analysis: ['분석', 'Analysis'],
      governor: ['Governor', 'Governor'],
      signin: ['로그인·인증', 'Sign-in'],
      search: ['검색·조회', 'Search'],
      billing: ['결제·정산', 'Billing'],
      export: ['내보내기', 'Export'],
      database: ['데이터베이스', 'Database'],
      tests: ['검증', 'Tests'],
      review: ['검토·개선', 'Review'],
      speed: ['성능', 'Performance'],
      ui: ['화면 구성', 'Interface'],
      bug: ['오류', 'Bug'],
      api: ['서버·API', 'API'],
      files: ['파일', 'Files'],
      general: ['요청', 'Request'],
      answered: ['응답 완료', 'Answered'],
      verified: ['검사 통과', 'Checks passed'],
      check_failed: ['검사 실패', 'Checks failed'],
      reported: ['완료 보고만', 'Reported only'],
      blocked: ['결정 필요', 'Blocked'],
      limited: ['한도 도달', 'Limit reached'],
      failed: ['실패', 'Failed'],
      timeout: ['시간 초과', 'Timed out'],
      cancelled: ['취소', 'Cancelled'],
      unconfirmed: ['결과 미확인', 'Unconfirmed'],
      environment: ['검사 환경 문제', 'Check unavailable']
    }
    return Object.hasOwn(labels, key) ? t(...labels[key]) : key
  }
  const hint = (s) => '<p class="muted note">' + esc(s) + '</p>'
  const btn = (name, label, value = '', on, cls = 'bare') =>
    '<button class="' +
    cls +
    '" data-ig="' +
    name +
    '" data-value="' +
    esc(value) +
    '"' +
    (on == null ? '' : ' aria-pressed="' + on + '"') +
    '>' +
    esc(label) +
    '</button>'
  const control = (name, label, values, current) =>
    '<select aria-label="' +
    esc(label) +
    '" data-ig-field="' +
    name +
    '">' +
    values
      .map(
        ([key, text]) =>
          '<option value="' +
          esc(key) +
          '"' +
          (key === current ? ' selected' : '') +
          '>' +
          esc(text) +
          '</option>'
      )
      .join('') +
    '</select>'
  const metric = (caption, value, note) =>
    '<div><small>' +
    esc(caption) +
    '</small><strong>' +
    esc(value) +
    '</strong><small>' +
    esc(note) +
    '</small></div>'
  const line = (key, value) =>
    '<div class="ig-kv"><span>' + esc(key) + '</span><b>' + esc(value) + '</b></div>'
  const covered = (n, calls) => t('확인 ', 'Measured ') + fraction(n, calls)
  const tokenLine = (x) =>
    line(t('확인된 토큰', 'Known tokens'), num(x.tokens) + ' · ' + fraction(x.known, x.calls))
  const details = (label, inside, cls = '') =>
    '<details class="' + cls + '"><summary>' + label + '</summary>' + inside + '</details>'
  function header() {
    const ws = scope === 'workspace'
    return (
      '<div class="ig-top"><div class="ig-scope" role="group" aria-label="' +
      t('표시 범위', 'Scope') +
      '">' +
      btn('scope', t('Governor만', 'Governor only'), 'governor', !ws) +
      btn('scope', t('작업 공간 전체', 'Workspace'), 'workspace', ws) +
      '</div>' +
      control(
        'days',
        t('기간', 'Period'),
        [
          [1, t('오늘', 'Today')],
          [7, t('7일', '7 days')],
          [30, t('30일', '30 days')],
          [0, t('전체 기간', 'All time')]
        ],
        days
      ) +
      '<button class="bare ig-refresh" data-ig="refresh" aria-label="' +
      t('기록 새로고침', 'Refresh records') +
      '" title="' +
      t('새로고침', 'Refresh') +
      '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg></button></div>' +
      (ws
        ? ''
        : '<div class="ig-tabs">' +
          [
            ['models', t('모델 비교', 'Models')],
            ['history', t('요청 기록', 'Requests')],
            ['analysis', t('분석', 'Analysis')]
          ]
            .map(([k, l]) => btn('tab', l, k, view === k))
            .join('') +
          '</div>' +
          '<details class="ig-filters"' +
          (filters ? ' open' : '') +
          '><summary>' +
          esc(
            [t('필터', 'Filters'), role && display(role), kind && display(kind)]
              .filter(Boolean)
              .join(' · ')
          ) +
          '</summary><div class="ig-controls">' +
          control(
            'role',
            t('단계', 'Role'),
            [
              ['', t('모든 단계', 'All roles')],
              ...['ask', 'enhance', 'plan', 'execute', 'insight'].map((v) => [v, display(v)])
            ],
            role
          ) +
          control(
            'kind',
            t('작업 종류', 'Task type'),
            [
              ['', t('모든 작업', 'All tasks')],
              ...['build', 'debug', 'test', 'design', 'docs', 'analysis'].map((v) => [v, display(v)])
            ],
            kind
          ) +
          '</div></details>')
    )
  }
  function totals(x) {
    return (
      '<div class="ig-metrics">' +
      metric(t('확인된 토큰', 'Known tokens'), num(x.tokens), covered(x.known, x.calls)) +
      metric(t('모델 호출', 'Model calls'), num(x.calls), t('재시도 ', 'Retries ') + num(x.retry)) +
      metric(
        t('소요 시간 중앙값', 'Median time'),
        time(x.medianMs),
        t('누적 ', 'Total ') + time(x.duration)
      ) +
      (x.launches
        ? metric(
            t('첫 검사 통과율', 'First-pass rate'),
            rate(x.firstPass, x.firstTests),
            fraction(x.firstPass, x.firstTests) + t('건', ' checks')
          )
        : metric(
            t('긍정 평가율', 'Positive ratings'),
            rate(x.positive, x.rated),
            x.rated ? fraction(x.positive, x.rated) : t('평가 전', 'No ratings')
          )) +
      '</div>' +
      (x.priced
        ? line(
            t('공급자 추정 비용', 'Provider estimate'),
            usd(x.usd) + ' · ' + fraction(x.priced, x.calls)
          )
        : '')
    )
  }
  function attribution(x) {
    if (x.recorded == null) return ''
    const counts = [
      [x.recorded, t('공급자 확인', 'reported')],
      [x.assigned, t('배정만 확인', 'assigned only')],
      [x.multi, t('여러 모델', 'mixed')],
      [x.unknownModel, t('미확인', 'unknown')]
    ]
    return (
      line(
        t('모델 확인 근거', 'Model evidence'),
        counts
          .filter(([n]) => n)
          .map(([n, v]) => v + ' ' + num(n))
          .join(' · ')
      ) +
      (x.changed ? line(t('배정과 다른 모델', 'Different model reported'), num(x.changed)) : '') +
      (x.effort
        ? line(
            t('공급자 확인 추론 수준', 'Provider-confirmed efforts'),
            fraction(x.recordedEffort, x.calls)
          )
        : '')
    )
  }
  function retries(x) {
    if (!x.retry) return ''
    return (
      line(
        t('재시도 토큰', 'Retry tokens'),
        num(x.retryTokens) + ' · ' + covered(x.retryMeasured, x.retry)
      ) +
      line(t('재시도 소요 시간', 'Retry time'), time(x.retryDuration)) +
      (x.retryPriced
        ? line(
            t('재시도 추정 비용', 'Retry estimate'),
            usd(x.retryUsd) + ' · ' + covered(x.retryPriced, x.retry)
          )
        : '')
    )
  }
  function reviewStats(x) {
    if (!x.reviews && !x.rechecks) return ''
    const detailsText =
      (x.reviews
        ? line(t('코드 검토', 'Code reviews'), num(x.reviews)) +
          line(
            t('근거 대조 / 추가 확인', 'Cross-referenced / open'),
            fraction(x.grounded, x.hypotheses)
          ) +
          line(t('반대 근거로 보류', 'Counterevidence'), num(x.countered)) +
          (x.invalid || x.malformed
            ? line(
                t('제외한 제안 / 형식 오류', 'Omitted findings / malformed replies'),
                fraction(x.invalid, x.malformed)
              )
            : '') +
          (x.perGrounded
            ? line(t('근거 대조 1건당 토큰', 'Tokens per cross-reference'), num(x.perGrounded))
            : '')
        : '') +
      (x.rechecks
        ? line(t('추가 검토', 'Targeted checks'), num(x.rechecks)) +
          line(
            t('추가 검토 토큰', 'Recheck tokens'),
            num(x.recheckTokens) + ' · ' + covered(x.recheckKnown, x.rechecks)
          ) +
          line(t('추가 검토 소요 시간', 'Recheck time'), time(x.recheckMs))
        : '') +
      (x.checkedClaims
        ? line(
            t('판단 변경 / 재검토 완료', 'Revised / rechecked'),
            fraction(x.reviewChanges, x.checkedClaims)
          )
        : '') +
      hint(
        t(
          '인용과 호출 관계를 대조한 수치입니다. 정확도는 사용자 평가로 확인하세요.',
          'These counts describe evidence checks. See user ratings for perceived accuracy.'
        )
      )
    return details(t('코드 검토 근거', 'Review evidence'), detailsText)
  }
  function stats(x) {
    return (
      tokenLine(x) +
      (x.cacheCalls
        ? line(
            t('캐시 읽기 · 별도 표시', 'Cache read · separate'),
            num(x.cacheRead) + ' · ' + fraction(x.cacheCalls, x.calls)
          )
        : '') +
      attribution(x) +
      retries(x) +
      reviewStats(x) +
      line(t('호출당 평균 토큰', 'Mean tokens per measured call'), num(x.averageTokens)) +
      line(t('소요 시간 중앙값', 'Median time'), time(x.medianMs)) +
      (x.launches
        ? line(t('검사 통과', 'Passed checks'), fraction(x.verified, x.tested)) +
          line(t('첫 시도 통과', 'First-pass checks'), fraction(x.firstPass, x.firstTests)) +
          line(t('재시도 통과', 'Successful retries'), fraction(x.recovered, x.retry)) +
          line(t('통과당 토큰', 'Tokens per pass'), num(x.perPass))
        : '') +
      (x.calls > x.launches + (x.rechecks || 0)
        ? line(
            t('응답 완료', 'Completed replies'),
            fraction(x.replies, x.calls - x.launches - (x.rechecks || 0))
          ) +
          line(t('긍정 평가', 'Positive ratings'), fraction(x.positive, x.rated)) +
          (x.perReply ? line(t('응답당 토큰', 'Tokens per reply'), num(x.perReply)) : '') +
          (x.perPositive
            ? line(t('긍정 평가당 토큰', 'Tokens per positive rating'), num(x.perPositive))
            : '')
        : '') +
      (x.usdPerPass ? line(t('통과당 추정 비용', 'Estimated cost per pass'), usd(x.usdPerPass)) : '') +
      (x.usdPerReply
        ? line(t('응답당 추정 비용', 'Estimated cost per reply'), usd(x.usdPerReply))
        : '') +
      (x.adopted ? line(t('구현에 사용한 계획', 'Plans used for implementation'), num(x.adopted)) : '') +
      (x.reused ? line(t('응답 재사용', 'Replies reused'), num(x.reused)) : '') +
      (x.failed || x.cancelled
        ? line(
            t('실패·미확인 / 취소', 'Failures or unconfirmed / cancelled'),
            fraction(x.failed, x.cancelled)
          )
        : '') +
      (x.priced
        ? line(t('추정 비용', 'Estimated cost'), usd(x.usd) + ' · ' + fraction(x.priced, x.calls))
        : '')
    )
  }
  function bars(x, total, count) {
    return (
      '<span class="ig-bar"><span><strong>' +
      esc(model(x)) +
      '</strong><small>' +
      esc(x.model || x.mixed ? [x.agent, x.effort].filter(Boolean).join(' · ') : '') +
      '</small></span><span>' +
      esc(num(count) + t('회', ' calls')) +
      '<small>' +
      esc(tokens(x)) +
      '</small></span><progress aria-label="' +
      t('전체 호출 중 비중', 'Share of calls') +
      '" max="' +
      total +
      '" value="' +
      count +
      '"></progress></span>'
    )
  }
  function comparison() {
    const x = data.summary
    return (
      totals(x) +
      '<h3>' +
      t('모델별 호출 비중', 'Share of calls by model') +
      '</h3>' +
      data.models
        .map((m) =>
          details(bars(m, x.calls, m.calls), '<div class="ig-list">' + stats(m) + '</div>', 'ig-model')
        )
        .join('') +
      hint(
        t(
          '막대는 호출 비중입니다. 모델을 펼치면 검사 결과와 효율을 볼 수 있습니다.',
          'Bars show call share. Expand a model for outcomes and efficiency.'
        )
      ) +
      details(
        t('집계 기준', 'How metrics work'),
        hint(
          t(
            '성공은 선택한 로컬 검사로 확인합니다. 첫 통과율은 처음 검사를 실행한 단계 기준입니다. 완료 보고만 있거나 환경 문제로 검사하지 못한 단계는 제외합니다.',
            'Pass rates cover selected local checks. First-pass rates use tested first attempts. Self-reports and setup failures do not count.'
          )
        ) +
          hint(
            t(
              '통과당 토큰은 실패와 재시도를 포함한 구현 토큰을 통과 횟수로 나눕니다. 검사 결과나 토큰이 빠지면 표시하지 않습니다. 평가는 사용자가 직접 남긴 항목만 집계합니다.',
              'Tokens per pass include failed attempts and retries. Missing checks or totals leave this value blank. Ratings come only from user feedback.'
            )
          ) +
          hint(
            t(
              '비용은 공급자가 금액을 제공한 호출만 더한 추정치입니다. 구독 한도 변화는 비용과 별개입니다.',
              'Estimates cover only calls with provider pricing. Quota changes are shown separately.'
            )
          ) +
          hint(
            t(
              '공급자가 보고한 모델을 우선 표시합니다. 여러 모델을 사용했거나 배정과 다른 결과는 자동 선택에 반영하지 않습니다.',
              'Provider-reported models take priority. Multi-model or mismatched results stay out of adaptive routing.'
            )
          )
      )
    )
  }
  function call(a) {
    const u = a.usage || {}
    const parts = [
      a.verification ? t('추가 검토', 'Targeted check') : display(a.stage),
      a.step ? t(a.step + '단계', 'Step ' + a.step) : '',
      a.attempt > 1 ? t(a.attempt + '차', 'Attempt ' + a.attempt) : '',
      display(a.outcome)
    ]
    const info = [
      a.agent,
      u.effort && !u.mixed ? u.effort : a.effort ? t('배정 ' + a.effort, 'assigned ' + a.effort) : '',
      a.account ? '#' + a.account : '',
      display(a.kind),
      t('난이도 ', 'Depth ') + a.depth
    ]
    const proof = u.mixed
      ? t('여러 모델', 'Multiple models')
      : u.model
        ? t('공급자 확인', 'Reported by provider')
        : a.model
          ? t('배정만 확인', 'Assignment only')
          : t('미확인', 'Unknown')
    let usage = line(t('모델 확인 근거', 'Model evidence'), proof)
    if (a.effort) usage += line(t('배정한 추론 수준', 'Assigned effort'), a.effort)
    if (u.effort && !u.mixed) usage += line(t('실제 추론 수준', 'Reported effort'), u.effort)
    const causes = {
      health: t('전송 전 도우미 변경', 'Planner unavailable before send'),
      limit: t('계정 한도', 'Account limit'),
      retry: t('검사 실패', 'Failed check'),
      refresh: t('가용 경로 변경', 'Availability changed'),
      next: t('다음 단계에 맞춰 변경', 'Next step')
    }
    if (a.rerouted && Object.hasOwn(causes, a.rerouted))
      usage +=
        line(t('경로 변경 이유', 'Route changed'), causes[a.rerouted]) +
        (a.prior ? line(t('이전 경로', 'Previous route'), a.prior) : '')
    for (const [key, name] of [
      ['input', t('입력', 'Input')],
      ['output', t('출력', 'Output')],
      ['read', t('캐시 읽기', 'Cache read')],
      ['write', t('캐시 쓰기', 'Cache write')],
      ['reasoning', t('추론', 'Reasoning')]
    ]) {
      if (u[key] != null) usage += line(name, num(u[key]))
    }
    if (u.usd) usage += line(t('공급자 추정 비용', 'Provider estimate'), usd(u.usd))
    if (a.inputIncrease) {
      const { samples, baseline } = a.inputIncrease
      usage += hint(
        t(
          '비슷한 이전 호출 ' +
            samples +
            '건의 입력 중앙값 ' +
            num(baseline) +
            '보다 2배 이상 큽니다. 파일과 대화 범위를 확인하세요.',
          'Input is at least twice the median of ' +
            num(baseline) +
            ' across ' +
            samples +
            ' comparable earlier calls. Review file and conversation scope.'
        )
      )
    }
    if (a.agent === 'antigravity' && u.read && u.total && u.total === u.input + u.output)
      usage += hint(
        t(
          '제공자 합계가 입력과 출력의 합과 같습니다. 캐시 읽기는 더하지 않았습니다.',
          'The reported total matches input plus output. Cache reads were not added.'
        )
      )
    if (u.source === 'local') {
      usage += hint(
        t(
          '로컬 기록의 실행 표식과 완료 보고가 일치합니다.',
          'The launch marker and final receipt match in the local session.'
        )
      )
      if (u.input != null && u.output != null)
        usage += hint(
          t(
            '입력과 출력만 합산했습니다. 캐시 읽기는 별도이며 실제 과금량과 다를 수 있습니다.',
            'Input plus output only. Cache reads are separate. Billed usage may differ.'
          )
        )
    } else if (a.stage === 'execute' && !u.total && data.available && a.outcome !== 'unconfirmed') {
      usage += hint(
        data.enabled
          ? t(
              '이 실행에 해당하는 토큰을 확인하지 못했습니다. 합계에서 제외합니다.',
              'No reliable count for this run. Excluded from totals.'
            )
          : t(
              '작업 공간 전체에서 로컬 모델 정보를 켜면 누락된 사용량을 확인할 수 있습니다.',
              'Turn on local model details under Workspace to check for missing usage.'
            )
      )
    }
    if (u.mixed || (u.model && u.model !== a.model))
      usage += line(t('배정한 모델', 'Routed model'), a.model || a.agent)
    if (u.mixed)
      usage += hint(t('공급자가 여러 모델을 보고했습니다.', 'The provider reported multiple models.'))
    if (a.checkMs != null) usage += line(t('검사 시간 포함', 'Includes checks'), time(a.checkMs))
    if (a.observed != null)
      usage += line(t('관측한 한도 감소', 'Observed quota change'), num(a.observed) + '%p')
    const rated = a.stage === 'ask'
    if (a.review)
      usage += a.review.format
        ? line(
            t('근거 대조 / 추가 확인', 'Cross-referenced / open'),
            fraction(a.review.grounded, a.review.hypotheses)
          )
        : hint(t('인용 형식 미확인', 'Citations could not be verified'))
    const feedback =
      !a.verification && a.outcome === 'answered'
        ? '<div class="ig-vote" data-id="' +
          esc(a.id) +
          '">' +
          btn(
            'vote',
            rated ? t('정확해요', 'Accurate') : t('도움 돼요', 'Helpful'),
            1,
            a.feedback === 1
          ) +
          btn(
            'vote',
            rated ? t('틀렸어요', 'Incorrect') : t('아쉬워요', 'Not helpful'),
            -1,
            a.feedback === -1
          ) +
          '</div>'
        : ''
    return (
      '<div class="ig-call"><div class="ig-call-top">' +
      esc(parts.filter(Boolean).join(' · ')) +
      '</div>' +
      line(model(a), time(a.ms)) +
      '<small>' +
      esc(info.filter(Boolean).join(' · ')) +
      '</small>' +
      line(
        u.source === 'local'
          ? t('로컬 실행 토큰', 'Local run tokens')
          : u.source === 'session'
            ? t('세션 토큰', 'Session tokens')
            : t('토큰', 'Tokens'),
        u.total ? num(u.total) : t('미확인', 'Unknown')
      ) +
      (usage
        ? details(
            t('측정 내역', 'Measurement details'),
            usage +
              (u.read || u.reasoning
                ? hint(
                    t(
                      '캐시·추론 토큰은 입력 또는 출력과 겹칠 수 있습니다.',
                      'Cache or reasoning counts may overlap with input or output.'
                    )
                  )
                : '')
          )
        : '') +
      (a.adopted ? hint(t('구현에 사용한 계획', 'Plan used for implementation')) : '') +
      (a.reused
        ? hint(t('추가 호출 없이 재사용한 횟수 ', 'Reused without an extra call ') + a.reused)
        : '') +
      feedback +
      '</div>'
    )
  }
  function paging(total, size) {
    return total <= size
      ? ''
      : '<div class="ig-paging">' +
          (offset ? btn('page', t('이전', 'Previous'), Math.max(0, offset - size)) : '<span></span>') +
          '<small>' +
          esc(offset + 1 + '–' + Math.min(total, offset + size) + ' / ' + total) +
          '</small>' +
          (offset + size < total ? btn('page', t('다음', 'Next'), offset + size) : '<span></span>') +
          '</div>'
  }
  function history() {
    return (
      hint(
        t(
          '원문은 저장하지 않습니다. 주제와 번호로 찾거나 직접 이름을 붙이세요.',
          'Requests use a topic and ID. Add a local name to find one later.'
        )
      ) +
      data.goals
        .map((g) => {
          const title = g.alias || g.topic.split('+').map(display).join(' · ')
          const info = [
            stamp(g.at),
            '#' + g.id.slice(0, 6),
            t(g.calls + '회', g.calls + ' calls'),
            tokens(g)
          ]
          return (
            '<details class="ig-goal" data-goal="' +
            esc(g.id) +
            '"' +
            (find === g.id ? ' open' : '') +
            '><summary><span><strong>' +
            esc(title) +
            '</strong><small>' +
            esc(info.join(' · ')) +
            '</small></span></summary>' +
            '<div class="ig-alias" data-id="' +
            esc(g.items[0].id) +
            '"><input aria-label="' +
            t('기록 이름', 'Local name') +
            '" placeholder="' +
            t('기록 이름 (선택)', 'Optional local name') +
            '" maxlength="60" value="' +
            esc(g.alias || '') +
            '">' +
            btn('alias', t('저장', 'Save')) +
            '</div>' +
            (g.calls > 1
              ? hint(covered(g.known, g.calls) + ' · ' + t('누적 ', 'Total ') + time(g.duration))
              : '') +
            (g.linkedPerPass
              ? line(
                  t(
                    '통과 단계당 토큰 · 연결된 호출 포함',
                    'Tokens per passing step · linked calls included'
                  ),
                  num(g.linkedPerPass)
                )
              : '') +
            (g.calls > 1 && g.priced
              ? line(
                  t('합계 추정 비용', 'Total estimate'),
                  usd(g.usd) + ' · ' + covered(g.priced, g.calls)
                )
              : '') +
            (g.retry
              ? details(
                  t('합계에 포함된 재시도', 'Retries included in total') + ' · ' + num(g.retry),
                  retries(g)
                )
              : '') +
            g.items.map(call).join('') +
            '</details>'
          )
        })
        .join('') +
      paging(data.totalGoals, 10)
    )
  }
  function analysis() {
    const picks = data.picks
      .map(({ winner: w, next: n, type }) => {
        const name = (x) => [model(x), x.effort].filter(Boolean).join(' · ')
        const heading =
          type === 'tokens'
            ? t('비슷한 성과에서 적은 토큰', 'Fewer tokens at similar quality')
            : type === 'verified'
              ? t('첫 검사 통과율', 'First-pass rate')
              : t('긍정 평가율', 'Positive ratings')
        const measure = (x) =>
          type === 'tokens'
            ? num(x.role === 'execute' ? x.perPass : x.perPositive) + t(' 토큰', ' tokens')
            : type === 'verified'
              ? fraction(x.firstPass, x.firstTests)
              : fraction(x.positive, x.rated)
        return (
          '<div class="ig-pick"><strong>' +
          esc(heading) +
          '</strong><small>' +
          esc([display(w.role), display(w.kind), t('난이도 ', 'Depth ') + w.depth].join(' · ')) +
          '</small>' +
          line(name(w), measure(w)) +
          line(name(n), measure(n)) +
          (w.assigned || n.assigned
            ? hint(
                t('배정 기록만 있는 호출이 포함됩니다.', 'Includes calls with assignment evidence only.')
              )
            : '') +
          '</div>'
        )
      })
      .join('')
    return (
      '<h3>' +
      t('비슷한 작업에서의 성과', 'Similar work') +
      '</h3>' +
      (picks ||
        hint(
          t(
            '아직 뚜렷한 차이를 확인하기 어렵습니다. 같은 프로젝트·단계·종류·난이도에서 모델별 검사 또는 평가가 5건 이상이면 비교합니다.',
            'No clear difference yet. Each model needs 5 checks or ratings for the same project, role, task and difficulty.'
          )
        )) +
      hint(
        t(
          '자동 선택은 최근 90일의 유사 작업을 참고하며 배정만 확인된 기록은 적게 반영합니다. 고정한 모델과 계정 제한, 예비 사용량이 우선입니다.',
          'Routing considers 90 days of similar work and gives less weight to unconfirmed assignments. Pins, account rules and reserves take priority.'
        )
      ) +
      '<div class="ig-report"><strong>' +
      t('AI 분석', 'AI analysis') +
      '</strong>' +
      hint(
        t(
          '선택한 범위의 Governor 집계만 계획 도우미에 보냅니다. 원문·코드·다른 세션은 제외합니다. 사용량이 차감될 수 있어요.',
          'Send Governor aggregates for these filters to the planner. No prompts, code or other sessions. May use quota.'
        )
      ) +
      (report
        ? '<div class="pre">' +
          esc(report.answer) +
          '</div><small>' +
          esc(report.route + (report.cached ? t(' · 재사용', ' · Reused') : '')) +
          '</small>'
        : '') +
      btn(
        'analyze',
        wait
          ? t('분석 중…', 'Analyzing…')
          : report
            ? t('분석 새로고침', 'Refresh analysis')
            : t('AI로 분석하기', 'Analyze with AI'),
        '',
        null,
        'ig-ai'
      ) +
      '</div>'
    )
  }
  const effortName = (x) => x || t('추론 수준 미확인', 'Effort unknown')
  const agentName = (id) =>
    ({ codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' })[id] || id
  const pair = (s) => [s.model || t('모델 미확인', 'Unknown model'), effortName(s.effort)].join(' · ')
  function fileConsent() {
    const helper = t(
      '이 작업 공간의 Codex·Claude·Antigravity 파일에서 모델, 추론 수준, 토큰을 확인합니다. Governor 실행 표식과 완료 보고가 일치하면 누락된 사용량을 기록합니다. 대화 본문은 저장하거나 전송하지 않습니다.',
      'Checks model, effort and tokens in local Codex, Claude and Antigravity sessions for this workspace. Matching launch and completion markers can fill gaps in Governor usage. Message text is never saved or sent.'
    )
    const action = data.enabled
      ? t('이 작업 공간에서 끄기', 'Turn off here')
      : t('이 작업 공간에서 허용', 'Allow in this workspace')
    const heading = data.enabled
      ? t('로컬 모델 정보 사용 중', 'Local model details on')
      : t('로컬 모델 정보 켜기', 'Show local model details')
    return details(
      esc(heading),
      hint(helper) +
        btn(
          'session-details',
          action,
          data.enabled ? 'off' : 'on',
          null,
          data.enabled ? 'bare danger' : 'ig-ai'
        ),
      'ig-permission'
    )
  }
  function sessionCard(x) {
    const agent = agentName(x.agent)
    const parts = x.parts || []
    const confirmed = x.source === 'provider'
    const changing = x.changes > 0
    const origin = confirmed
      ? t('기록 확인', 'Recorded')
      : x.source === 'assigned'
        ? t('Governor 배정', 'Assigned by Governor')
        : t('미확인', 'Unknown')
    const title = x.model || t('모델 미확인', 'Model unknown')
    const labels = [
      agent,
      x.effort ? t('추론 ' + x.effort, x.effort + ' effort') : x.model ? effortName('') : '',
      changing
        ? t('변경 ' + x.changes + '회', x.changes === 1 ? '1 change' : x.changes + ' changes')
        : ''
    ]
    const summary =
      '<span class="ig-receipt"><span class="ig-receipt-top"><strong>' +
      esc(title) +
      '</strong><b>' +
      esc(tokens(x)) +
      '</b></span>' +
      '<span class="ig-receipt-sub">' +
      esc(labels.filter(Boolean).join(' · ')) +
      '</span><small>' +
      esc(
        [
          stamp(x.at),
          origin,
          x.governor && confirmed ? 'Governor' : '',
          x.running ? t('실행 중', 'Running') : ''
        ]
          .filter(Boolean)
          .join(' · ')
      ) +
      '</small></span>'
    let inner = changing
      ? line(t('최근 설정', 'Latest settings'), pair(x))
      : line(t('모델과 추론 수준', 'Model and effort'), pair(x))
    if (confirmed && x.assigned)
      inner += line(t('Governor 배정', 'Assigned by Governor'), pair(x.assigned))
    if (x.messages != null) inner += line(t('메시지', 'Messages'), num(x.messages))
    if (changing || parts.length > 1) {
      inner +=
        '<h3>' +
        t('설정별 사용량', 'Usage by setting') +
        '</h3>' +
        parts.map((p) => line(pair(p), tokens(p))).join('')
    }
    if (confirmed && x.partial)
      inner += hint(
        t(
          '기록이 불완전해 설정별 토큰을 확정하지 않았습니다.',
          'Incomplete records prevent a reliable token split.'
        )
      )
    if (confirmed && !x.partial && parts.some((p) => p.tokens != null)) {
      inner += line(t('로컬 기록 합계', 'Local record total'), tokens(x))
      if (x.rawTokens != null && x.rawTokens !== x.tokens)
        inner += line(t('Orca 집계', 'Orca total'), tokens({ tokens: x.rawTokens }))
      if (x.agent === 'antigravity')
        inner += hint(
          t(
            '총합이 없으면 입력과 출력을 더합니다. 캐시 읽기는 다시 더하지 않습니다.',
            'If no total is reported, input and output are summed. Cache reads are never added twice.'
          )
        )
    }
    if (!confirmed)
      inner += hint(
        x.source === 'assigned'
          ? t(
              'Governor가 실행할 때 선택한 값입니다. 실제 세션 중 변경된 값은 확인되지 않았습니다.',
              'Governor requested these settings at launch. Changes during the session are unknown.'
            )
          : data.enabled
            ? t(
                '일치하는 로컬 기록에서 설정을 확인할 수 없습니다.',
                'No matching local record provided the settings.'
              )
            : t(
                '이 세션의 모델을 확인하려면 로컬 모델 정보를 켜세요.',
                'Turn on local model details to look up this session.'
              )
      )
    return details(summary, '<div class="ig-list">' + inner + '</div>', 'ig-session')
  }
  function sessions() {
    if (data.historyError) return fileConsent() + hint(errorText('NO_HISTORY'))
    const models = data.models || []
    return (
      fileConsent() +
      '<div class="ig-metrics">' +
      metric(
        t('로컬 세션', 'Local sessions'),
        num(data.total),
        t('모델 확인 ', 'Identified ') + fraction(data.identified || 0, data.total)
      ) +
      metric(t('세션 누적 토큰', 'Session totals'), num(data.tokens), covered(data.known, data.total)) +
      '</div>' +
      (data.limited
        ? hint(
            t(
              '읽기 한도에 도달해 일부 기록은 확인하지 못했습니다.',
              'A read limit left some details unavailable.'
            )
          )
        : '') +
      (data.truncated
        ? hint(
            t(
              'Orca가 반환한 최근 세션 중 일부만 확인됩니다. 최대 200개입니다.',
              'Orca returned a partial history of up to 200 recent sessions.'
            )
          )
        : '') +
      (data.total
        ? (models.length
            ? details(
                esc(t('모델별 토큰', 'Tokens by model')),
                models
                  .map((r) => line([agentName(r.agent), pair(r)].filter(Boolean).join(' · '), tokens(r)))
                  .join('') +
                  hint(
                    t(
                      '모델과 사용량이 함께 확인된 기록만 집계합니다.',
                      'Only calls with recorded models and usage are included.'
                    )
                  ) +
                  (data.modelsTrimmed
                    ? hint(
                        t('토큰이 많은 40개 조합만 표시합니다.', 'Showing the 40 largest combinations.')
                      )
                    : '')
              )
            : '') +
          details(
            t('제공자별 세션', 'Sessions by provider'),
            data.providers
              .map((x) =>
                line(agentName(x.agent), num(x.sessions) + t('개 · ', ' sessions · ') + tokens(x))
              )
              .join('')
          ) +
          '<h3>' +
          t('최근 활동', 'Recent activity') +
          '</h3>' +
          data.sessions.map(sessionCard).join('') +
          paging(data.total, 12)
        : hint(t('이 기간에 확인된 세션이 없습니다.', 'No sessions found in this period.'))) +
      hint(
        t(
          '마지막 활동이 이 기간에 속한 세션의 누적량입니다. Governor 합계, AI 분석, 자동 선택과 별도로 표시합니다.',
          'Lifetime usage for sessions active during this period. Kept separate from Governor totals, AI reports and routing.'
        )
      )
    )
  }
  function paint(message = '') {
    const body = message
      ? hint(message)
      : !data
        ? hint(t('기록 확인 중…', 'Loading records…'))
        : scope === 'workspace'
          ? sessions()
          : (data.warning
              ? hint(
                  t(
                    '저장 오류로 일부 기록이 누락되었을 수 있어요.',
                    'A storage error may have left gaps.'
                  )
                )
              : '') +
            (data.historyError
              ? hint(
                  t(
                    '구현 토큰을 새로 확인하지 못했습니다.',
                    'Implementation totals could not be refreshed.'
                  )
                )
              : '') +
            (!data.summary.calls
              ? hint(
                  role || kind
                    ? t('필터에 맞는 기록이 없습니다.', 'No matching records.')
                    : t(
                        '이 기간에 기록한 모델 호출이 없습니다. 질문이나 계획을 보내면 여기에 표시됩니다.',
                        'No calls recorded in this period. Send a question or plan to see the results here.'
                      )
                )
              : view === 'models'
                ? comparison()
                : view === 'analysis'
                  ? analysis()
                  : history()) +
            (data.trimmed
              ? hint(
                  t(
                    '저장 한도에 따라 최근 요청만 표시합니다.',
                    'Only recent requests fit the storage limit.'
                  )
                )
              : '')
    content.innerHTML =
      header() + '<div class="ig-body">' + body + '</div><div class="ig-error" role="alert"></div>'
    controls()
  }
  function controls() {
    content.querySelectorAll('button,select,input').forEach((el) => {
      const action = el.dataset.ig
      el.disabled =
        saving ||
        wait ||
        !workspace ||
        (['analyze', 'vote', 'alias'].includes(action) && locked()) ||
        (action === 'analyze' && role === 'insight')
    })
  }
  function reset() {
    pending?.abort()
    ++serial
    scope = 'governor'
    days = 30
    view = 'models'
    offset = 0
    kind = role = find = ''
    wait = filters = saving = false
    content.removeAttribute('aria-busy')
    data = report = null
    content.replaceChildren()
    root.open = false
  }
  function bind(w, lang) {
    title.textContent = t('모델 성과 및 분석', 'Model performance')
    root.hidden = !w
    if (w !== workspace) {
      reset()
      workspace = w
    }
    if (lang !== language) {
      language = lang
      report = null
      if (root.open) paint()
    }
    controls()
  }
  async function refresh() {
    if (!root.open || !workspace) return
    const id = ++serial
    pending?.abort()
    pending = new AbortController()
    if (!data) paint()
    content.setAttribute('aria-busy', 'true')
    try {
      const next = await request('insights', { scope, days, kind, role, offset, find }, pending.signal)
      if (id !== serial || !root.open) return
      data = next
      offset = next.offset
      paint()
      if (find && view === 'history') {
        const selected = [...content.querySelectorAll('[data-goal]')].find(
          (el) => el.dataset.goal === find
        )
        selected?.scrollIntoView?.({ block: 'nearest' })
      }
    } catch (e) {
      if (id === serial) {
        data = null
        paint(errorText(e.message))
      }
    } finally {
      if (id === serial) {
        pending = null
        content.removeAttribute('aria-busy')
      }
    }
  }
  function jump(id) {
    if (!workspace || wait || saving) return
    view = 'history'
    scope = 'governor'
    role = kind = ''
    days = offset = 0
    filters = false
    data = report = null
    find = id
    if (!root.open) root.open = true
    else void refresh()
    root.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
  }
  root.addEventListener('toggle', () => {
    if (root.open) void refresh()
    else {
      pending?.abort()
      ++serial
      scope = 'governor'
      data = null
      find = ''
      offset = 0
      content.replaceChildren()
    }
  })
  content.addEventListener(
    'toggle',
    (e) => {
      if (e.target.classList.contains('ig-filters')) filters = e.target.open
    },
    true
  )
  content.addEventListener('change', (e) => {
    const field = e.target.dataset.igField
    if (!field) return
    if (field === 'days') days = Number(e.target.value)
    if (field === 'kind') kind = e.target.value
    if (field === 'role') role = e.target.value
    find = ''
    offset = 0
    data = report = null
    void refresh()
  })
  content.addEventListener('click', async (e) => {
    const el = e.target.closest('button[data-ig]')
    if (!el || el.disabled) return
    const { ig: action, value } = el.dataset
    const w = workspace
    if (action === 'scope') {
      if (value === scope) return
      scope = value
      find = ''
      offset = 0
      data = report = null
      await refresh()
      return
    }
    if (action === 'tab') {
      view = value
      find = ''
      paint()
      return
    }
    if (action === 'page') {
      offset = Number(value)
      find = ''
    }
    if (action === 'refresh') {
      report = null
      find = ''
    }
    try {
      if (action === 'session-details') {
        saving = true
        controls()
        const enabled = value === 'on'
        await request('sessionDetails', { enabled, consent: enabled })
        if (w !== workspace) return
        data = null
      }
      if (action === 'alias' || action === 'vote') {
        const row = el.closest('[data-id]')
        const payload =
          action === 'alias'
            ? { alias: row.querySelector('input').value }
            : { vote: el.getAttribute('aria-pressed') === 'true' ? 0 : Number(value) }
        saving = true
        controls()
        await request('annotate', { id: row.dataset.id, ...payload })
        if (w !== workspace) return
        find = el.closest('[data-goal]').dataset.goal
        if (action === 'vote') report = null
      }
      if (action === 'analyze') {
        if (wait || locked()) return
        wait = true
        report = null
        paint()
        const next = await analyze({ days, kind, role })
        if (w !== workspace) return
        report = next || null
      }
      if (w === workspace) {
        saving = wait = false
        await refresh()
      }
    } catch (e) {
      if (w === workspace) {
        if (action === 'analyze' && root.open) {
          wait = false
          paint()
        }
        const box = content.querySelector('.ig-error')
        if (box) box.textContent = errorText(e.message)
      }
    } finally {
      if (w === workspace) {
        saving = wait = false
        controls()
      }
    }
  })
  return {
    bind,
    controls,
    refresh,
    reset,
    jump,
    invalidate() {
      report = null
      find = ''
      if (root.open) void refresh()
    }
  }
}
