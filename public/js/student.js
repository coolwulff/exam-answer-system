/* 学生端逻辑 v3：PIN 门禁 + 学号直登（名单自动核对）+ 手动填写兜底 + 按场次一次答题机会 */
(function () {
  const $ = (id) => document.getElementById(id);
  const profileKey = 'exam_student_profile';
  const pinKey = 'exam_student_pin';

  const state = {
    pin: '',
    classes: [],           // pin-check 返回的本场考试可答题班级
    rosterMode: false,     // 本场考试是否启用名单核对
    roster: null,          // 名单查询成功：{ name, className }
    rosterPickedClass: '', // 学号出现在多个班级时选定的班级（用于再次查询消歧）
    profile: null,         // 进入答题使用的最终身份 { studentId, name, className, seat, manual }
    examBrief: '',
    exam: null,
    answers: {},
    startTs: 0,
    pollTimer: null,
    tickTimer: null,
    entering: false,
    savedProfile: null     // localStorage 记忆的上次身份（以学号为主键）
  };

  function keyFor(prefix) {
    const p = state.profile || {};
    return prefix + '_' + (state.exam ? state.exam.sessionId : 'none') + '_' +
      (p.className || '') + '_' + (p.name || '') + '_' + (p.studentId || '');
  }

  /* 名单模式：pin + studentId（+ className 辅助多班消歧）；手动模式：再加 manual=1 & name */
  function examUrl() {
    const p = state.profile || {};
    let u = '/api/student/exam?pin=' + encodeURIComponent(state.pin) +
      '&studentId=' + encodeURIComponent(p.studentId || '');
    if (p.className) u += '&className=' + encodeURIComponent(p.className);
    if (p.manual) u += '&manual=1&name=' + encodeURIComponent(p.name || '');
    return u;
  }

  function show(which) {
    ['pin-card', 'entry-card', 'waiting-card', 'exam-view', 'done-card'].forEach((id) => {
      $(id).style.display = id === which ? 'block' : 'none';
    });
  }

  /* -------- PIN 门禁 -------- */
  $('pin-btn').addEventListener('click', () => checkPin(false));
  $('pin-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') checkPin(false); });
  $('pin-input').addEventListener('input', () => {
    $('pin-input').value = $('pin-input').value.replace(/\D/g, '').slice(0, 4);
    $('pin-error').style.display = 'none';
  });

  async function checkPin(silent) {
    const pin = $('pin-input').value.trim();
    if (!silent && pin.length !== 4) {
      showPinError('请输入 4 位数字 PIN 码');
      return;
    }
    $('pin-btn').disabled = true;
    try {
      const d = await App.api('/api/student/pin-check', { method: 'POST', body: { pin }, token: false });
      state.pin = pin;
      state.classes = d.classes || [];
      state.rosterMode = !!d.rosterMode;
      state.roster = null;
      state.examBrief = (d.title || d.paperName || '期末考试') + ' · ' + d.questionCount + ' 道题 · 满分 ' + d.fullScore + ' 分';
      try { localStorage.setItem(pinKey, JSON.stringify({ pin, at: Date.now() })); } catch (e) { /* ignore */ }
      showEntry();
    } catch (e) {
      if (!silent) {
        showPinError(e.message);
        $('pin-input').value = '';
        $('pin-input').focus();
      }
    } finally {
      $('pin-btn').disabled = false;
    }
  }

  function showPinError(msg) {
    $('pin-error').textContent = msg;
    $('pin-error').style.display = 'block';
  }

  /* -------- 考生信息（名单模式 / 手动模式） -------- */
  function loadProfile() {
    try {
      const p = JSON.parse(localStorage.getItem(profileKey) || 'null');
      state.savedProfile = (p && p.studentId) ? p : null;
    } catch (e) { state.savedProfile = null; }
  }

  function classOptions(classes, placeholder) {
    return '<option value="">' + placeholder + '</option>' +
      (classes || []).map((c) => '<option value="' + App.esc(c) + '">' + App.esc(c) + '</option>').join('');
  }

  function showEntry() {
    $('exam-brief').textContent = state.examBrief;
    if (state.rosterMode) {
      $('roster-flow').style.display = 'block';
      $('plain-flow').style.display = 'none';
      resetRosterFlow();
      if (state.savedProfile && state.savedProfile.studentId) {
        $('lookup-id').value = String(state.savedProfile.studentId);
        lookupRoster(true); // 静默查询，自动带出姓名与班级
      }
    } else {
      $('roster-flow').style.display = 'none';
      $('plain-flow').style.display = 'block';
      $('stu-class').innerHTML = classOptions(state.classes, '请选择班级');
      if (state.savedProfile) {
        if (state.savedProfile.className && state.classes.includes(state.savedProfile.className)) {
          $('stu-class').value = state.savedProfile.className;
        }
        $('stu-name').value = state.savedProfile.name || '';
        $('stu-id').value = state.savedProfile.studentId || '';
        $('plain-seat').value = state.savedProfile.seat || '';
      }
      $('class-warning').style.display = state.classes.length ? 'none' : 'block';
      $('enter-plain-btn').disabled = state.classes.length === 0;
    }
    show('entry-card');
  }

  function resetRosterFlow() {
    $('roster-class-row').style.display = 'none';
    $('roster-class').innerHTML = '';
    $('roster-error').style.display = 'none';
    $('roster-confirm').style.display = 'none';
    $('enter-btn').disabled = true;
    $('stu-seat').value = (state.savedProfile && state.savedProfile.seat) || '';
    $('manual-box').removeAttribute('open');
    $('manual-class').innerHTML = classOptions(state.classes, '请选择班级');
    const manual = state.savedProfile && state.savedProfile.manual;
    $('manual-name').value = manual ? (state.savedProfile.name || '') : '';
    $('manual-id').value = manual ? (state.savedProfile.studentId || '') : '';
    if (manual && state.classes.includes(state.savedProfile.className)) {
      $('manual-class').value = state.savedProfile.className;
    }
    $('manual-class-warning').style.display = state.classes.length ? 'none' : 'block';
    $('manual-enter-btn').disabled = !state.classes.length;
  }

  $('lookup-btn').addEventListener('click', () => lookupRoster(false));
  $('lookup-id').addEventListener('keydown', (e) => { if (e.key === 'Enter') lookupRoster(false); });
  $('lookup-id').addEventListener('input', () => {
    // 只保留数字；前导零由服务器按「去前导零比较」处理
    $('lookup-id').value = $('lookup-id').value.replace(/\D/g, '');
    $('roster-error').style.display = 'none';
  });

  function showRosterError(msg) {
    $('roster-error').textContent = msg;
    $('roster-error').style.display = 'block';
  }

  async function lookupRoster(silent) {
    const raw = $('lookup-id').value.replace(/\D/g, '');
    $('lookup-id').value = raw;
    if (!raw) {
      if (!silent) showRosterError('请先输入学号再查询');
      return;
    }
    const btn = $('lookup-btn');
    btn.disabled = true;
    const oldLabel = btn.textContent;
    btn.textContent = '查询中…';
    try {
      const body = { pin: state.pin, studentId: raw };
      if (state.rosterPickedClass) body.className = state.rosterPickedClass;
      const d = await App.api('/api/student/lookup', { method: 'POST', body, token: false });
      if (d && d.needClass) {
        // 同一学号出现在多个班级：出现班级下拉消歧后再查询
        state.roster = null;
        $('roster-confirm').style.display = 'none';
        $('roster-error').style.display = 'none';
        $('enter-btn').disabled = true;
        const classes = d.classes || [];
        $('roster-class').innerHTML = classOptions(classes, '请选择班级');
        $('roster-class-row').style.display = 'block';
        if (classes.length === 1) {
          state.rosterPickedClass = classes[0];
          $('roster-class').value = classes[0];
          lookupRoster(silent); // 只有一个班级时自动带出
          return;
        }
        if (!silent) App.toast('你的学号出现在多个班级，请先选择班级再查询');
        return;
      }
      state.roster = { name: d.name || '', className: d.className || '' };
      $('roster-error').style.display = 'none';
      $('roster-class-row').style.display = 'none';
      $('roster-confirm').innerHTML = '名单核对通过：<b>' + App.esc(state.roster.name) + '</b> · <b>' +
        App.esc(state.roster.className) + '</b>' +
        ' <span class="small muted">（信息来自学校名单，不能修改）</span>';
      $('roster-confirm').style.display = 'block';
      $('enter-btn').disabled = false;
      if (silent) $('enter-btn').focus();
    } catch (e) {
      state.roster = null;
      $('roster-confirm').style.display = 'none';
      $('roster-class-row').style.display = 'none';
      $('enter-btn').disabled = true;
      showRosterError(e.message +
        (e.status === 404 ? ' 可展开下方「名单里没有？手动填写信息」入口。' : ''));
    } finally {
      btn.disabled = false;
      btn.textContent = oldLabel;
    }
  }

  // 学号在多个班级时，选完班级立即重新查询
  $('roster-class').addEventListener('change', () => {
    state.rosterPickedClass = $('roster-class').value;
    if (state.rosterPickedClass) lookupRoster(false);
  });

  /* -------- 三种进入方式 -------- */
  function enterRoster() {
    if (!state.roster) { App.toast('请先输入学号查询名单，核对姓名班级'); return; }
    enterExam({
      studentId: $('lookup-id').value.replace(/\D/g, ''),
      name: state.roster.name,
      className: state.roster.className,
      seat: $('stu-seat').value.trim(),
      manual: false
    });
  }

  function enterManual() {
    if (!state.classes.length) { App.toast('本场考试没有可选班级，请联系老师'); return; }
    const className = $('manual-class').value;
    const name = $('manual-name').value.trim();
    const id = $('manual-id').value.trim();
    if (!className) return App.toast('请选择班级');
    if (!name) return App.toast('请填写姓名');
    if (!id) return App.toast('请填写学号');
    enterExam({ studentId: id, name, className, seat: $('stu-seat').value.trim(), manual: true });
  }

  function enterPlain() {
    const className = $('stu-class').value;
    const name = $('stu-name').value.trim();
    const id = $('stu-id').value.trim();
    if (!className) return App.toast('请选择班级');
    if (!name) return App.toast('请填写姓名');
    if (!id) return App.toast('请填写学号');
    enterExam({ studentId: id, name, className, seat: $('plain-seat').value.trim(), manual: true });
  }

  $('enter-btn').addEventListener('click', enterRoster);
  $('stu-seat').addEventListener('keydown', (e) => { if (e.key === 'Enter') enterRoster(); });
  $('manual-enter-btn').addEventListener('click', enterManual);
  ['manual-class', 'manual-name', 'manual-id'].forEach((id) =>
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') enterManual(); }));
  $('enter-plain-btn').addEventListener('click', enterPlain);
  ['stu-class', 'stu-name', 'stu-id', 'plain-seat'].forEach((id) =>
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') enterPlain(); }));

  async function enterExam(profile) {
    if (state.entering) return;
    state.entering = true;
    state.profile = profile;
    try { localStorage.setItem(profileKey, JSON.stringify(profile)); } catch (e) { /* ignore */ }
    try {
      const d = await App.api(examUrl(), { token: false });
      state.exam = d.exam;
      if (state.exam.submitted) {
        showDone({ serverSide: true, at: state.exam.submittedAt });
      } else if (state.exam.published) {
        startExam();
      } else {
        showWaiting('⏳', '考试还没有开始', '监考老师正在准备，页面会自动检测，请不要关闭本页面。');
        startPolling();
      }
    } catch (e) {
      state.profile = null;
      App.toast('进入考试失败：' + e.message, 4000);
    } finally {
      state.entering = false;
    }
  }

  function showWaiting(icon, title, text) {
    $('waiting-icon').textContent = icon;
    $('waiting-title').textContent = title;
    $('waiting-text').textContent = text;
    show('waiting-card');
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(checkStatus, 4000);
  }

  async function checkStatus() {
    if (!state.profile) return;
    // 已在答题界面（exam-view 显示中）时，轮询只用于监测「停止答题 / 已提交」，
    // 不能再次 startExam —— 否则题目每 4 秒重渲染一次并把页面拉回顶部
    const alreadyInExam = $('exam-view').style.display === 'block';
    try {
      const d = await App.api(examUrl(), { token: false });
      state.exam = d.exam;
      if (d.exam.submitted) {
        clearInterval(state.pollTimer);
        showDone({ serverSide: true, at: d.exam.submittedAt });
      } else if (d.exam.published && !alreadyInExam) {
        clearInterval(state.pollTimer);
        $('connection-badge').textContent = '● 已连接本机服务器';
        startExam();
      }
    } catch (e) {
      if (e.status === 403) {
        clearInterval(state.pollTimer);
        state.pin = '';
        state.profile = null;
        try { localStorage.removeItem(pinKey); } catch (err) { /* ignore */ }
        showWaiting('🚫', '考试已结束或 PIN 已失效', '请向监考老师确认后重新输入 PIN。');
        setTimeout(() => { show('pin-card'); $('pin-input').value = ''; $('pin-input').focus(); }, 2500);
      } else {
        $('waiting-text').textContent = '连接中断，正在重试…';
      }
    }
  }

  /* -------- 开始答题 -------- */
  function startExam() {
    // 防重入：已在答题界面时不再重新初始化（避免题目重渲染 + 滚动回顶部）
    if ($('exam-view').style.display === 'block') return;
    // 是否提交过由服务器按 PIN 会话判定，清除本机记录也无法获得第二次机会
    try {
      state.answers = JSON.parse(localStorage.getItem(keyFor('exam_answers')) || '{}');
    } catch (e) { state.answers = {}; }

    let ts = Number(localStorage.getItem(keyFor('exam_start')));
    if (!ts || Date.now() - ts > 24 * 3600 * 1000) {
      ts = Date.now();
      localStorage.setItem(keyFor('exam_start'), String(ts));
    }
    state.startTs = ts;

    $('exam-title').textContent = state.exam.title || '期末考试答题';
    $('exam-meta').textContent = (state.exam.questions || []).length + ' 道题 · 满分 ' +
      (state.exam.questions || []).reduce((a, q) => a + (Number(q.points) || 0), 0) + ' 分';
    $('who').textContent = state.profile.className + ' ' + state.profile.name + '（学号 ' + state.profile.studentId + '）';
    renderQuestions();
    show('exam-view');
    updateTimer();
    clearInterval(state.tickTimer);
    state.tickTimer = setInterval(updateTimer, 1000);
    startPolling(); // 监听教师「停止答题」
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function updateTimer() {
    const sec = Math.max(0, Math.floor((Date.now() - state.startTs) / 1000));
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    $('timer').textContent = m + ':' + s;
  }

  function isAnswered(v) {
    return v !== undefined && v !== null && String(v).trim() !== '';
  }

  function renderQuestions() {
    const qs = state.exam.questions || [];
    $('question-list').innerHTML = qs.map((q, i) => {
      let body = '';
      if (q.type === 'single' || q.type === 'multiple' || q.type === 'judge') {
        const multi = q.type === 'multiple';
        const inputType = multi ? 'checkbox' : 'radio';
        body = '<div class="opt-list">' + (q.options || []).map((o) => {
          const checked = multi
            ? String(state.answers[q.id] || '').includes(o.key)
            : state.answers[q.id] === o.key;
          return '<label class="opt' + (checked ? ' checked' : '') + '">' +
            '<input type="' + inputType + '" name="q_' + App.esc(q.id) + '" value="' + App.esc(o.key) + '"' + (checked ? ' checked' : '') + '>' +
            '<span class="key">' + App.esc(o.key) + '.</span><span>' + App.esc(o.text) + '</span>' +
            '</label>';
        }).join('') + '</div>';
      } else if (q.type === 'fill') {
        body = '<input type="text" class="answer-input" data-answer="' + App.esc(q.id) + '" ' +
          'placeholder="请填写答案，多个空用分号 ; 隔开" value="' + App.esc(state.answers[q.id] || '') + '">';
      } else {
        body = '<textarea class="answer-input" rows="5" data-answer="' + App.esc(q.id) + '" ' +
          'placeholder="请在这里作答…">' + App.esc(state.answers[q.id] || '') + '</textarea>';
      }
      return '<div class="card question-card" data-qid="' + App.esc(q.id) + '">' +
        '<div class="card-head" style="margin-bottom:0;padding-bottom:12px">' +
          '<span class="q-no">第 ' + (i + 1) + ' 题</span>' +
          App.typeBadge(q.type, q.typeLabel) +
          '<span class="muted small" style="margin-left:auto">' + q.points + ' 分</span>' +
        '</div>' +
        '<div class="stem">' + App.esc(q.stem).replace(/\n/g, '<br>') + '</div>' +
        (q.images || []).map((im) =>
          '<div class="q-image"><img src="' + App.esc(im.dataUrl) + '" alt="' + App.esc(im.name || '题目图片') + '" loading="lazy">' +
          (im.name ? '<div class="muted small">图：' + App.esc(im.name) + '</div>' : '') + '</div>').join('') +
        body +
      '</div>';
    }).join('') || '<div class="empty">当前试卷还没有题目</div>';

    // 事件绑定
    document.querySelectorAll('.opt input').forEach((input) => {
      input.addEventListener('change', onOptionChange);
    });
    document.querySelectorAll('[data-answer]').forEach((input) => {
      input.addEventListener('input', onTextChange);
    });
    updateProgress();
  }

  function onOptionChange(e) {
    const input = e.target;
    const qid = input.closest('[data-qid]').getAttribute('data-qid');
    if (input.type === 'checkbox') {
      const set = new Set(String(state.answers[qid] || '').split('').filter(Boolean));
      if (input.checked) set.add(input.value); else set.delete(input.value);
      state.answers[qid] = [...set].sort().join('');
    } else {
      state.answers[qid] = input.value;
    }
    input.closest('.opt-list').querySelectorAll('.opt').forEach((label) => {
      label.classList.toggle('checked', label.querySelector('input').checked);
    });
    persistAnswers();
    updateProgress();
  }

  function onTextChange(e) {
    const el = e.target;
    state.answers[el.getAttribute('data-answer')] = el.value;
    persistAnswers();
    updateProgress();
  }

  function persistAnswers() {
    localStorage.setItem(keyFor('exam_answers'), JSON.stringify(state.answers));
  }

  function updateProgress() {
    const qs = state.exam.questions || [];
    const done = qs.filter((q) => isAnswered(state.answers[q.id])).length;
    $('progress-text').textContent = done + ' / ' + qs.length;
    $('progress-bar').style.width = (qs.length ? (done / qs.length * 100) : 0) + '%';
    $('submit-tip').textContent = done === qs.length
      ? '全部题目已作答，提交后教师端会立即收到你的答卷。'
      : '还有 ' + (qs.length - done) + ' 题未作答，未作答的题按 0 分计。';
  }

  /* -------- 提交 -------- */
  $('submit-btn').addEventListener('click', async () => {
    const qs = state.exam.questions || [];
    const unanswered = qs.filter((q) => !isAnswered(state.answers[q.id])).length;
    if (unanswered && !confirm('还有 ' + unanswered + ' 题未作答，确定要提交吗？')) return;
    $('submit-btn').disabled = true;
    $('submit-btn').textContent = '提交中…';
    try {
      const p = state.profile;
      const body = {
        pin: state.pin,
        studentId: p.studentId,
        answers: state.answers,
        elapsedSec: Math.floor((Date.now() - state.startTs) / 1000)
      };
      if (p.className) body.className = p.className;
      if (p.manual) { body.manual = 1; body.name = p.name; }
      if (p.seat) body.seat = p.seat;
      await App.api('/api/student/submit', { method: 'POST', token: false, body });
      clearInterval(state.tickTimer);
      clearInterval(state.pollTimer);
      showDone({ at: new Date().toISOString() });
    } catch (e) {
      App.toast('提交失败：' + e.message, 4000);
      if (e.status === 409) {
        // 考试已结束或重复提交：回到 PIN 页
        clearInterval(state.tickTimer);
        clearInterval(state.pollTimer);
        state.pin = '';
        state.profile = null;
        show('pin-card');
        $('pin-input').value = '';
        $('pin-input').focus();
      }
    } finally {
      $('submit-btn').disabled = false;
      $('submit-btn').textContent = '提交答卷';
    }
  });

  function showDone(done) {
    show('done-card');
    $('done-text').textContent = done.serverSide
      ? '本场考试（PIN）里这个学号已经提交过答卷，只有一次答题机会，不能再进入答题。如需重考请联系教师。'
      : '答卷已提交（' + App.fmtTime(done.at) + '），成绩将由教师批改后公布。';
    clearInterval(state.tickTimer);
    clearInterval(state.pollTimer);
  }

  $('again-btn').addEventListener('click', () => {
    clearInterval(state.tickTimer);
    clearInterval(state.pollTimer);
    state.exam = null;
    state.profile = null;
    state.roster = null;
    state.rosterPickedClass = '';
    state.savedProfile = null;
    try { localStorage.removeItem(profileKey); localStorage.removeItem(pinKey); } catch (e) { /* ignore */ }
    ['stu-name', 'stu-id', 'stu-seat', 'plain-seat', 'manual-name', 'manual-id', 'lookup-id']
      .forEach((id) => { $(id).value = ''; });
    $('stu-class').value = '';
    $('manual-class').value = '';
    $('pin-input').value = '';
    show('pin-card');
    $('pin-input').focus();
  });

  /* -------- 启动：已保存过 PIN 则自动恢复 -------- */
  loadProfile();
  (async function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(pinKey) || 'null');
      if (saved && saved.pin && /^\d{4}$/.test(saved.pin)) {
        $('pin-input').value = saved.pin;
        await checkPin(true); // 静默校验，成功进信息页，失败留在 PIN 页
      }
    } catch (e) { /* ignore */ }
    if ($('pin-card').style.display !== 'none') $('pin-input').focus();
  })();
})();
