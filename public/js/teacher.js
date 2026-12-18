/* 教师端主页面逻辑：试卷库（个人 + 公共）+ PIN 发布 + AI 批改；试卷编辑在 /teacher/edit 子页 */
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    me: null, allClasses: [], myClasses: [], codes: [],
    classFilter: '__all__', sessionFilter: '__all__',
    papers: [],
    sharedPapers: [], sharedGrades: [], sharedGradeFilter: '__all__',
    pin: null,             // 当前有效 PIN 会话
    lan: [],
    results: [],
    rosterStudents: [],
    detailId: null
  };

  /* ---------------- 登录 ---------------- */
  $('login-btn').addEventListener('click', doLogin);
  $('code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
  $('logout-btn').addEventListener('click', () => {
    App.clearToken();
    location.reload();
  });

  async function doLogin() {
    const code = $('code-input').value.trim();
    if (!code) return showLoginError('请输入口令');
    $('login-btn').disabled = true;
    $('login-btn').textContent = '登录中…';
    try {
      const d = await App.api('/api/teacher/login', { method: 'POST', body: { code }, token: false });
      App.setToken(d.token);
      state.me = d.teacher;
      await boot();
    } catch (e) {
      showLoginError(e.message);
      $('login-btn').disabled = false;
      $('login-btn').textContent = '进入教师端';
    }
  }

  function showLoginError(msg) {
    $('login-error').textContent = msg;
    $('login-error').style.display = 'block';
  }

  /* ---------------- 教师 / 班级设置 ---------------- */
  function renderClassPanel() {
    $('whoami').textContent = state.me ? state.me.name + '（口令 ' + state.me.code + '）' : '—';
    $('teacher-codes').innerHTML = state.codes.map((c) =>
      '<div>' + App.esc(c.name) + '：<code style="font-size:14px;font-weight:700">' + App.esc(c.code) + '</code></div>').join('');
    renderClassCheckboxes();
    renderClassFilter();
  }

  function renderClassCheckboxes() {
    const box = $('class-checkboxes');
    if (!state.allClasses.length) {
      box.innerHTML = '<span class="muted">还没有班级，请在下面添加一个。</span>';
      return;
    }
    box.innerHTML = state.allClasses.map((c) =>
      '<label class="class-choice' + (state.myClasses.includes(c) ? ' checked' : '') + '">' +
      '<input type="checkbox" value="' + App.esc(c) + '"' + (state.myClasses.includes(c) ? ' checked' : '') + '>' +
      App.esc(c) + '</label>').join('');
    box.querySelectorAll('input').forEach((el) => el.addEventListener('change', () => {
      el.parentElement.classList.toggle('checked', el.checked);
    }));
  }

  function renderClassFilter() {
    const sel = $('class-filter');
    const options = [...new Set([...state.myClasses, ...state.results.map((r) => r.className).filter(Boolean)])];
    sel.innerHTML = '<option value="__all__">全部任教班级</option>' +
      options.map((c) => '<option value="' + App.esc(c) + '"' +
        (state.classFilter === c ? ' selected' : '') + '>' + App.esc(c) + '</option>').join('');
    sel.value = options.includes(state.classFilter) ? state.classFilter : '__all__';
    state.classFilter = sel.value;
  }

  function renderSessionFilter() {
    const sel = $('session-filter');
    const sessions = (state.allSessions && state.allSessions.length)
      ? state.allSessions
      : [...new Map(state.results.filter((r) => r.sessionId)
        .map((r) => [r.sessionId, { id: r.sessionId, label: (r.paperName || r.examTitle || '未命名') + '（PIN ' + (r.pin || '—') + '）' }]))
        .values()];
    sel.innerHTML = '<option value="__all__">全部场次</option>' +
      sessions.map((s) => '<option value="' + App.esc(s.id) + '">' + App.esc(s.label) + '</option>').join('');
    sel.value = sessions.some((s) => s.id === state.sessionFilter) ? state.sessionFilter : '__all__';
    state.sessionFilter = sel.value;
  }

  $('save-classes-btn').addEventListener('click', async () => {
    const classes = [...$('class-checkboxes').querySelectorAll('input:checked')].map((el) => el.value);
    try {
      const d = await App.api('/api/teacher/classes', { method: 'POST', body: { classes } });
      state.myClasses = d.myClasses || [];
      state.me.classes = [...state.myClasses];
      renderClassCheckboxes();
      renderClassFilter();
      renderPin();
      App.toast('已保存任教班级，PIN 考试时学生端只会出现这些班级');
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  $('add-class-btn').addEventListener('click', async () => {
    const input = $('new-class');
    const className = input.value.trim();
    if (!className) return App.toast('请先输入班级名称');
    try {
      const d = await App.api('/api/teacher/add-class', { method: 'POST', body: { className } });
      state.allClasses = d.classes || [];
      if (!state.myClasses.includes(className)) state.myClasses.push(className);
      input.value = '';
      renderClassCheckboxes();
      renderClassFilter();
      App.toast('已添加班级：' + className + '（已自动勾选，记得点保存）');
    } catch (e) { App.toast('添加失败：' + e.message); }
  });

  $('class-filter').addEventListener('change', (e) => {
    state.classFilter = e.target.value;
    state.sessionFilter = '__all__';
    loadResults();
  });
  $('session-filter').addEventListener('change', (e) => {
    state.sessionFilter = e.target.value;
    loadResults();
  });

  /* ---------------- 启动 ---------------- */
  async function boot() {
    try {
      const [me, info] = await Promise.all([
        App.api('/api/teacher/me'),
        App.api('/api/info', { token: false }).catch(() => null)
      ]);
      state.me = me.teacher;
      state.allClasses = me.allClasses || [];
      state.myClasses = me.myClasses || [];
      state.codes = me.codes || [];
      state.lan = info ? (info.lan || []) : [];
      renderClassPanel();

      $('login-screen').style.display = 'none';
      $('main-screen').style.display = 'block';
      $('logout-btn').style.display = 'inline-flex';
      $('teacher-name').style.display = 'inline-flex';
      $('teacher-name').textContent = state.me.name;
      $('status-notice').textContent =
        '已登录：' + state.me.name + '。试卷保存进「试卷库」后点「发布」生成 PIN；学生打开学生端输入 PIN、选班级、答题。';

      await Promise.all([loadPapers(), loadSharedPapers(), loadPin(), loadAiConfig()]);
      renderAll();
      await loadResults();
    } catch (e) {
      if (e.status === 401) {
        App.clearToken();
        $('login-screen').style.display = 'grid';
        $('main-screen').style.display = 'none';
      } else {
        App.toast('加载失败：' + e.message);
      }
    }
  }

  function renderAll() {
    renderPapers();
    renderSharedPapers();
    renderPin();
    renderAiConfig();
  }

  /* ---------------- 草稿在 /teacher/edit 子页编辑，主页面不再读写 */


  /* ---------------- 试卷库 ---------------- */
  async function loadPapers() {
    try {
      const d = await App.api('/api/teacher/papers');
      state.papers = d.papers || [];
    } catch (e) { state.papers = []; }
  }

  function renderPapers() {
    const box = $('papers-list');
    if (!state.papers.length) {
      box.innerHTML = '<div class="empty">试卷库还是空的。上传 Word 解析后点「保存为试卷」，或从其他试卷「另存为」。</div>';
      return;
    }
    box.innerHTML = state.papers.map((p) =>
      '<div class="paper-row">' +
        '<div class="paper-info">' +
          '<div class="paper-name">' + App.esc(p.name) + (p.migrated ? ' <span class="badge badge-single">迁移</span>' : '') + '</div>' +
          '<div class="muted small">' + App.esc(p.title || '未命名考试') + ' · ' + p.questionCount + ' 道题 · 满分 ' + p.fullScore +
          ' 分 · 修改于 ' + App.fmtTime(p.updatedAt) + '</div>' +
        '</div>' +
        '<div class="btn-row" style="gap:6px">' +
          '<button class="btn btn-sm btn-success" data-pub="' + App.esc(p.id) + '">发布</button>' +
          '<a class="btn btn-sm" target="_blank" rel="noopener" href="/teacher/edit?paper=' + encodeURIComponent(p.id) + '">编辑</a>' +
          '<button class="btn btn-sm" data-rename="' + App.esc(p.id) + '">改名</button>' +
          '<button class="btn btn-sm" data-copy="' + App.esc(p.id) + '">另存为</button>' +
          '<button class="btn btn-sm btn-danger" data-del="' + App.esc(p.id) + '">删除</button>' +
        '</div>' +
      '</div>').join('');

    box.querySelectorAll('[data-pub]').forEach((b) => b.addEventListener('click', () => publishPaper(b.getAttribute('data-pub'))));
    box.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => editPaper(b.getAttribute('data-edit'))));
    box.querySelectorAll('[data-rename]').forEach((b) => b.addEventListener('click', () => renamePaper(b.getAttribute('data-rename'))));
    box.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyPaper(b.getAttribute('data-copy'))));
    box.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => deletePaper(b.getAttribute('data-del'))));
  }

  async function editPaper(id) {
    // 编辑在 /teacher/edit 子页进行：先请求试卷内容写入草稿（子页打开时会读草稿），再跳转
    const p = state.papers.find((x) => x.id === id);
    if (!p) return;
    try {
      const d = await App.api('/api/teacher/papers/' + encodeURIComponent(id));
      const paper = d.paper;
      await App.api('/api/teacher/draft', {
        method: 'POST',
        body: {
          paperId: paper.id,
          paperName: paper.name,
          title: paper.title || '期末考试答题',
          fileName: paper.fileName || '',
          questions: JSON.parse(JSON.stringify(paper.questions || []))
        }
      });
      window.open('/teacher/edit', '_blank');
    } catch (e) { App.toast('载入失败：' + e.message); }
  }

  async function renamePaper(id) {
    const p = state.papers.find((x) => x.id === id);
    if (!p) return;
    const name = prompt('新的试卷名称：', p.name);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === p.name) return;
    try {
      await App.api('/api/teacher/papers/' + encodeURIComponent(id), { method: 'POST', body: { name: trimmed } });
      await loadPapers();
      renderPapers();
      App.toast('已改名为「' + trimmed + '」');
    } catch (e) { App.toast('改名失败：' + e.message); }
  }

  async function copyPaper(id) {
    const p = state.papers.find((x) => x.id === id);
    if (!p) return;
    const name = prompt('另存为的新试卷名称：', p.name + ' 副本');
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return App.toast('试卷名称不能为空');
    try {
      await App.api('/api/teacher/papers', { method: 'POST', body: { copyFrom: id, name: trimmed } });
      await loadPapers();
      renderPapers();
      App.toast('已另存为「' + trimmed + '」');
    } catch (e) { App.toast('另存为失败：' + e.message); }
  }

  async function deletePaper(id) {
    const p = state.papers.find((x) => x.id === id);
    if (!p) return;
    if (!confirm('确定删除试卷「' + p.name + '」吗？删除后不可恢复（已用这份试卷考过的答卷记录不受影响）。')) return;
    try {
      await App.api('/api/teacher/papers/' + encodeURIComponent(id) + '/delete', { method: 'POST' });
      await loadPapers();
      renderPapers();
      App.toast('已删除试卷「' + p.name + '」');
    } catch (e) { App.toast('删除失败：' + e.message); }
  }

  /* ---------------- 公共试卷库 ---------------- */
  async function loadSharedPapers() {
    try {
      const grade = state.sharedGradeFilter || '__all__';
      const d = await App.api('/api/teacher/shared-papers?grade=' + encodeURIComponent(grade));
      state.sharedPapers = d.papers || [];
      state.sharedGrades = d.grades || [];
    } catch (e) { state.sharedPapers = []; state.sharedGrades = []; }
  }

  function renderSharedGrades() {
    const sel = $('shared-grade-filter');
    const labels = { 六: '六年级', 七: '七年级', 八: '八年级', 九: '九年级' };
    const cur = sel.value || '__all__';
    sel.innerHTML = '<option value="__all__">全部年级</option>' +
      (state.sharedGrades || []).map((g) =>
        '<option value="' + App.esc(g) + '">' + App.esc(labels[g] || g) + '</option>').join('');
    sel.value = [...sel.options].some((o) => o.value === cur) ? cur : '__all__';
    state.sharedGradeFilter = sel.value;
  }

  function renderSharedPapers() {
    renderSharedGrades();
    const box = $('shared-papers-list');
    const rows = state.sharedPapers || [];
    if (!rows.length) {
      box.innerHTML = '<div class="empty">公共试卷库还是空的。教师在上传解析页选好年级、点「存入公共试卷库」后，全年级老师都能直接使用。</div>';
      return;
    }
    const gradeLabel = { 六: '六年级', 七: '七年级', 八: '八年级', 九: '九年级' };
    box.innerHTML = rows.map((p) =>
      '<div class="paper-row">' +
        '<div class="paper-info">' +
          '<div class="paper-name">' + App.esc(p.name) +
            (p.grade ? ' <span class="badge badge-single">' + App.esc(gradeLabel[p.grade] || p.grade) + '</span>' : '') + '</div>' +
          '<div class="muted small">' + App.esc(p.title || '未命名考试') + ' · ' + p.questionCount + ' 道题 · 满分 ' + p.fullScore +
          ' 分 · 上传：<b>' + App.esc(p.ownerName || '—') + '</b> · 更新于 ' + App.fmtTime(p.updatedAt) + '</div>' +
        '</div>' +
        '<div class="btn-row" style="gap:6px">' +
          '<button class="btn btn-sm btn-success" data-shpub="' + App.esc(p.id) + '">发布</button>' +
          '<button class="btn btn-sm" data-shcopy="' + App.esc(p.id) + '">复制到我的试卷库</button>' +
          (p.owner === state.me.id ? '<button class="btn btn-sm btn-danger" data-shdel="' + App.esc(p.id) + '">删除</button>' : '') +
        '</div>' +
      '</div>').join('');

    box.querySelectorAll('[data-shpub]').forEach((b) => b.addEventListener('click', () => publishSharedPaper(b.getAttribute('data-shpub'))));
    box.querySelectorAll('[data-shcopy]').forEach((b) => b.addEventListener('click', () => copySharedPaper(b.getAttribute('data-shcopy'))));
    box.querySelectorAll('[data-shdel]').forEach((b) => b.addEventListener('click', () => deleteSharedPaper(b.getAttribute('data-shdel'))));
  }

  async function publishSharedPaper(id) {
    const p = (state.sharedPapers || []).find((x) => x.id === id);
    if (!p) return;
    if (!state.myClasses.length) return App.toast('请先在顶部勾选并保存你任教的班级，否则学生无法选择班级');
    if (!confirm('直接发布公共试卷「' + p.name + '」将生成新的 4 位 PIN；正在进行中的其他考试（你的 PIN）会立即失效。\n如果只想微调题目，请用「复制到我的试卷库」。确定直接发布吗？')) return;
    try {
      const d = await App.api('/api/teacher/publish', { method: 'POST', body: { paperId: id, fromShared: true } });
      state.pin = d.session;
      renderPin();
      await loadResults();
      $('pin-live').scrollIntoView({ behavior: 'smooth', block: 'center' });
      App.toast('发布成功！把 PIN 码 ' + d.session.pin + ' 和学生端地址告诉学生');
    } catch (e) { App.toast('发布失败：' + e.message); }
  }

  async function copySharedPaper(id) {
    const p = (state.sharedPapers || []).find((x) => x.id === id);
    if (!p) return;
    if (!confirm('把公共试卷「' + p.name + '」复制一份到你的试卷库？副本归你所有，可自由编辑，不影响公共原卷。')) return;
    try {
      const d = await App.api('/api/teacher/shared-papers', { method: 'POST', body: { copyFrom: id } });
      await loadPapers();
      renderPapers();
      App.toast('已复制为「' + d.paper.name + '」并载入编辑草稿。可在新开的编辑页修改后保存', 4500);
    } catch (e) { App.toast('复制失败：' + e.message); }
  }

  async function deleteSharedPaper(id) {
    const p = (state.sharedPapers || []).find((x) => x.id === id);
    if (!p) return;
    if (!confirm('确定从公共试卷库删除「' + p.name + '」吗？所有老师都将不再看到它（已发布的考试与答卷不受影响）。')) return;
    try {
      await App.api('/api/teacher/shared-papers/' + encodeURIComponent(id) + '/delete', { method: 'POST' });
      await loadSharedPapers();
      renderSharedPapers();
      App.toast('已删除公共试卷「' + p.name + '」');
    } catch (e) { App.toast('删除失败：' + e.message); }
  }

  $('shared-grade-filter').addEventListener('change', async (e) => {
    state.sharedGradeFilter = e.target.value;
    await loadSharedPapers();
    renderSharedPapers();
  });
  $('shared-refresh-btn').addEventListener('click', async () => {
    await loadSharedPapers();
    renderSharedPapers();
  });

  /* ---------------- 发布 / PIN ---------------- */
  async function publishPaper(id) {
    const p = state.papers.find((x) => x.id === id);
    if (!p) return;
    if (!state.myClasses.length) return App.toast('请先在顶部勾选并保存你任教的班级，否则学生无法选择班级');
    if (!confirm('发布「' + p.name + '」将生成新的 4 位 PIN；正在进行中的其他考试（你的 PIN）会立即失效。确定发布吗？')) return;
    try {
      const d = await App.api('/api/teacher/publish', { method: 'POST', body: { paperId: id } });
      state.pin = d.session;
      renderPin();
      await loadResults();
      $('pin-live').scrollIntoView({ behavior: 'smooth', block: 'center' });
      App.toast('发布成功！把 PIN 码 ' + d.session.pin + ' 和学生端地址告诉学生');
    } catch (e) { App.toast('发布失败：' + e.message); }
  }

  $('copy-pin-btn').addEventListener('click', async () => {
    if (!state.pin) return;
    const text = '考试 PIN 码：' + state.pin.pin + '\n学生端地址：' + studentUrl() +
      '\n考试：' + state.pin.paperName;
    try {
      await navigator.clipboard.writeText(text);
      App.toast('已复制 PIN 和学生端地址');
    } catch (e) {
      // 兼容非 https 环境
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); App.toast('已复制 PIN 和学生端地址'); }
      catch (err) { App.toast('复制失败，请手动抄写 PIN：' + state.pin.pin); }
      document.body.removeChild(ta);
    }
  });

  $('stop-pin-btn').addEventListener('click', async () => {
    if (!state.pin) return;
    if (!confirm('停止答题后 PIN ' + state.pin.pin + ' 立即失效，学生无法再进入或提交。已提交的答卷会保留。确定停止吗？')) return;
    try {
      await App.api('/api/teacher/stop-pin', { method: 'POST' });
      state.pin = null;
      renderPin();
      App.toast('已停止答题，PIN 已作废');
    } catch (e) { App.toast(e.message); }
  });

  function studentUrl() {
    const a = state.lan[0] ? state.lan[0].address : (location.hostname || '教师机IP');
    return 'http://' + a + ':' + (location.port || 9000) + '/student';
  }

  async function loadPin() {
    try {
      const d = await App.api('/api/teacher/pin');
      state.pin = d.session;
    } catch (e) { state.pin = null; }
  }

  function renderPin() {
    const live = $('pin-live'), empty = $('pin-empty');
    if (!state.pin || !state.pin.active) {
      state.pin = null;
      live.style.display = 'none';
      empty.style.display = 'block';
      $('publish-status').textContent = '当前没有进行中的考试';
      return;
    }
    empty.style.display = 'none';
    live.style.display = 'block';
    $('pin-code').textContent = state.pin.pin;
    $('pin-paper').textContent = state.pin.paperName + ' · ' + state.pin.title;
    $('pin-time').textContent = App.fmtTime(state.pin.publishedAt);
    $('pin-count').textContent = state.pin.questionCount;
    $('pin-full').textContent = state.pin.fullScore;
    $('pin-url').textContent = studentUrl();
    $('publish-status').textContent = '● 考试进行中（PIN ' + state.pin.pin + '）';
  }

  /* ---------------- AI 批改 ---------------- */
  async function loadAiConfig() {
    try {
      const d = await App.api('/api/teacher/ai-config');
      state.aiConfig = d;
    } catch (e) { state.aiConfig = { configured: false, baseURL: '', model: '', keyHint: '' }; }
  }

  function renderAiConfig() {
    const c = state.aiConfig || {};
    $('ai-baseurl').value = c.baseURL || '';
    $('ai-model').value = c.model || '';
    $('ai-key').value = '';
    $('ai-key-hint').textContent = c.keyHint ? ('已配置（' + c.keyHint + '），留空不修改') : '未配置';
    $('ai-status').textContent = c.configured
      ? '已配置（' + (c.model || '未知模型') + '）— 简答题可用 AI 先打分，解析失败可 AI 兜底'
      : '未配置 — 简答题由教师人工给分';
    $('detail-ai-tip').textContent = c.configured ? '' : '未配置 AI 接口，简答题请人工给分';
  }

  $('ai-save-btn').addEventListener('click', async () => {
    const baseURL = $('ai-baseurl').value.trim();
    const model = $('ai-model').value.trim();
    const key = $('ai-key').value.trim();
    if (!baseURL && !state.aiConfig.baseURL) return App.toast('请填写接口地址 baseURL');
    if (key && key.length < 8) return App.toast('API Key 看起来不完整');
    try {
      const d = await App.api('/api/teacher/ai-config', {
        method: 'POST', body: { baseURL, model, key }
      });
      state.aiConfig = d;
      renderAiConfig();
      App.toast(d.configured ? 'AI 设置已保存，可对简答题执行 AI 批改' : 'AI 设置已保存（信息不完整时 AI 批改不可用）');
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  $('ai-grade-all-btn').addEventListener('click', async () => {
    const pending = state.results.filter((r) => r.needManual).length;
    if (!pending) return App.toast('没有待批改的答卷');
    if (!state.aiConfig || !state.aiConfig.configured) return App.toast('请先在「AI 批改设置」里配置接口');
    if (!confirm('对 ' + pending + ' 份待批改答卷逐份调用 AI 批改简答题？\n教师手动给过分的题目不会被覆盖。视题目数量可能需要一些时间。')) return;
    const btn = $('ai-grade-all-btn');
    btn.disabled = true;
    btn.textContent = 'AI 批改中…';
    try {
      const d = await App.api('/api/teacher/ai-grade-all', { method: 'POST' });
      await loadResults();
      const s = d.summary || {};
      let msg = 'AI 批改完成：处理 ' + s.processed + ' 份，打分 ' + s.graded + ' 题';
      if (s.failed) msg += '，失败 ' + s.failed + ' 题（保持待人工批改）';
      if (s.errors && s.errors.length) msg += '\n' + s.errors[0];
      App.toast(msg, 5000);
    } catch (e) {
      App.toast('AI 批改失败：' + e.message, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = 'AI 批改全部待批';
    }
  });

  /* ---------------- 删除记录 ---------------- */
  $('clear-btn').addEventListener('click', async () => {
    if (!confirm('确定删除您的全部答题记录吗？删除后这些学生可以重新答题，且不可恢复。建议先导出 CSV。')) return;
    try {
      const d = await App.api('/api/teacher/reset', { method: 'POST', body: { only: 'submissions' } });
      await loadResults();
      App.toast('已删除 ' + (d.removed || 0) + ' 条答题记录');
    } catch (e) { App.toast(e.message); }
  });

  $('delete-class-btn').addEventListener('click', async () => {
    const cls = state.classFilter;
    if (!cls || cls === '__all__') return App.toast('请先在「按班级」里选一个具体班级');
    if (!confirm('确定删除「' + cls + '」的全部答题记录吗？这些学生将重新获得一次答题机会，且不可恢复。建议先导出 CSV。')) return;
    try {
      const d = await App.api('/api/teacher/delete-class-submissions', {
        method: 'POST', body: { className: cls }
      });
      await loadResults();
      App.toast('已删除「' + cls + '」的 ' + (d.removed || 0) + ' 条记录');
    } catch (e) { App.toast(e.message); }
  });

  /* ---------------- 成绩 ---------------- */
  async function loadResults() {
    try {
      const d = await App.api('/api/teacher/results?class=' + encodeURIComponent(state.classFilter) +
        '&session=' + encodeURIComponent(state.sessionFilter));
      state.results = d.results || [];
      state.rosterStudents = d.rosterStudents || [];
      if (state.sessionFilter === '__all__') {
        state.allSessions = [...new Map(state.results.filter((r) => r.sessionId)
          .map((r) => [r.sessionId, { id: r.sessionId, label: (r.paperName || r.examTitle || '未命名') + '（PIN ' + (r.pin || '—') + '）' }]))
          .values()];
      }
      renderClassFilter();
      renderSessionFilter();
      renderResults();
    } catch (e) { App.toast('读取成绩失败：' + e.message); }
  }
  $('refresh-btn').addEventListener('click', loadResults);

  function renderResults() {
    const submittedRows = state.results.filter((r) =>
      state.sessionFilter === '__all__' || r.sessionId === state.sessionFilter);
    if (state.classFilter === '__all__') {
      state.rosterStudents = [];
    }
    const absentRows = state.rosterStudents;
    const rows = [...submittedRows, ...absentRows];
    $('stat-count').textContent = submittedRows.length;
    $('stat-time').textContent = submittedRows.length
      ? (state.classFilter === '__all__' ? '' : '未参加 ' + absentRows.length + ' 人 · ') + '最近提交：' + App.fmtTime(submittedRows[0].submittedAt)
      : (state.classFilter === '__all__' ? '暂无提交记录' : '未参加 ' + absentRows.length + ' 人');
    const scored = rows.filter((r) => r.score !== null && r.score !== undefined);
    $('stat-avg').textContent = scored.length ? (scored.reduce((a, b) => a + b.score, 0) / scored.length).toFixed(1) : '—';
    $('stat-max').textContent = scored.length ? Math.max(...scored.map((r) => r.score)) : '—';
    $('stat-min').textContent = scored.length ? Math.min(...scored.map((r) => r.score)) : '—';
    $('stat-manual').textContent = rows.filter((r) => r.needManual).length;

    $('result-body').innerHTML = rows.length ? rows.map((r) =>
      '<tr>' +
      '<td>' + App.esc(r.className || '未分班') + '</td>' +
      '<td>' + App.esc(r.studentId) + '</td>' +
      '<td><b>' + App.esc(r.name) + '</b></td>' +
      '<td>' + App.esc(r.seat || '—') + '</td>' +
      '<td class="small">' + App.esc((r.paperName || r.examTitle || '—') + (r.pin ? ' · PIN ' + r.pin : '')) + '</td>' +
      '<td class="small">' + (r.absent ? '<span class="muted">未提交</span>' : App.fmtTime(r.submittedAt)) + '</td>' +
      '<td class="small">' + (r.absent ? '—' : App.fmtDuration(r.elapsedSec)) + '</td>' +
      '<td class="num">' + (r.absent ? '—' : (r.score === null ? '—' : r.score) + ' / ' + r.fullScore) + '</td>' +
      '<td>' + (r.absent
        ? '<span class="badge badge-off">未参加</span>'
        : r.needManual
          ? '<span class="badge badge-warn">待批改</span>'
          : (hasManualQuestions(r) ? '<span class="badge badge-on">已批改</span>' : '<span class="badge badge-on">已自动判分</span>')) + '</td>' +
      '<td>' + (r.absent ? '<span class="muted">无答卷</span>' :
        '<div class="btn-row" style="gap:6px">' +
        '<button class="btn btn-sm" data-view="' + App.esc(r.id) + '">查看 / 评分</button>' +
        '<button class="btn btn-sm btn-danger" data-del="' + App.esc(r.id) + '">删除</button>' +
        '</div>') + '</td>' +
      '</tr>').join('')
      : '<tr><td colspan="10" class="empty"><div class="big">📭</div>该筛选条件下没有学生记录</td></tr>';

    document.querySelectorAll('[data-view]').forEach((b) =>
      b.addEventListener('click', () => openDetail(b.getAttribute('data-view'))));
    document.querySelectorAll('[data-del]').forEach((b) =>
      b.addEventListener('click', () => deleteOne(b.getAttribute('data-del'))));
  }

  async function deleteOne(id) {
    const r = findResult(id);
    if (!r) return;
    if (!confirm('确定删除 ' + r.name + '（' + r.studentId + '）的答题记录吗？删除后该学生在同一场考试（PIN）里可以重新答题，不可恢复。')) return;
    try {
      await App.api('/api/teacher/delete-submission', { method: 'POST', body: { id } });
      await loadResults();
      App.toast('已删除该学生的答题记录');
    } catch (e) { App.toast('删除失败：' + e.message); }
  }

  /* ---------------- 答卷详情 / 人工评分 / AI ---------------- */
  function findResult(id) { return state.results.find((r) => r.id === id); }

  function questionsOf(r) {
    return ((r && r.questions) || []).flatMap((q, i) => {
      const parentLabel = '第 ' + (q.order || q.no || i + 1) + ' 题';
      if (Array.isArray(q.parts) && q.parts.length) {
        return q.parts.map((part, j) => ({ ...part, parentQuestion: q,
          displayLabel: parentLabel + ' · 子问 ' + (part.no || j + 1) }));
      }
      return [{ ...q, displayLabel: parentLabel }];
    });
  }

  function isManualQuestion(q) {
    return q.manualOnly || q.type === 'short' || (q.type === 'fill' && !q.answer);
  }

  function hasManualQuestions(r) {
    return questionsOf(r).some(isManualQuestion);
  }

  function formatAnswer(q, ans) {
    if (ans === undefined || ans === null || String(ans).trim() === '') return '<span class="muted">未作答</span>';
    if (q.type === 'single' || q.type === 'multiple') {
      return String(ans).toUpperCase().split('').map((ch) => {
        const o = (q.options || []).find((x) => x.key === ch);
        return '<span class="badge badge-single" style="margin-right:5px">' + App.esc(ch) + (o ? '. ' + App.esc(o.text) : '') + '</span>';
      }).join('');
    }
    return App.esc(ans);
  }

  function aiInfoHtml(r, q) {
    const ai = r.aiScores && r.aiScores[q.id];
    if (!ai) return '';
    const src = (r.scoreSource && r.scoreSource[q.id]) || '';
    const srcLabel = src === 'manual' ? '教师已采用 / 覆盖' : 'AI 分数已计入';
    return '<div class="ai-info">' +
      '<span class="badge badge-ai">AI · ' + App.esc(ai.model || '') + '</span> ' +
      '<b>AI 给分 ' + ai.score + '</b> / ' + q.points + ' · ' + App.esc(srcLabel) +
      '<div class="ai-reason">理由：' + App.esc(ai.reason || '（无）') + '</div>' +
    '</div>';
  }

  function openDetail(id) {
    const r = findResult(id);
    if (!r) return;
    state.detailId = id;
    $('detail-title').textContent = (r.className ? r.className + ' · ' : '') +
      r.name + '（' + r.studentId + '）的答卷 · ' +
      ((r.paperName || r.examTitle ? (r.paperName || r.examTitle) + ' · ' : '')) + App.fmtTime(r.submittedAt);
    const qs = questionsOf(r);
    $('detail-body').innerHTML = qs.map((q, i) => {
      const ans = r.answers ? r.answers[q.id] : '';
      const manualScore = r.manualScores && r.manualScores[q.id];
      const aiScore = r.aiScores && r.aiScores[q.id];
      const got = manualScore != null ? manualScore :
        (r.scores && r.scores[q.id] != null ? r.scores[q.id] : (aiScore ? aiScore.score : null));
      const manual = isManualQuestion(q);
      const src = (r.scoreSource && r.scoreSource[q.id]) || '';
      const srcBadge = manual && got !== null && src
        ? '<span class="badge ' + (src === 'ai' ? 'badge-ai' : 'badge-on') + '">' + (src === 'ai' ? '来源 AI' : '来源 人工') + '</span>'
        : '';
      const status = got === null ? '<span class="muted">待评分</span>'
        : got === Number(q.points) ? '<span class="good">✔ 得分 ' + got + ' / ' + q.points + '</span>'
        : '<span class="bad">✘ 得分 ' + got + ' / ' + q.points + '</span>';
      return '<div class="review-item">' +
        '<div><span class="q-no">' + App.esc(q.displayLabel) + '</span> ' + App.typeBadge(q.type) + ' <span class="muted small">' + App.esc(q.points) + ' 分</span> ' + srcBadge + '</div>' +
        (q.parentQuestion && (!qs[i - 1] || qs[i - 1].parentQuestion !== q.parentQuestion)
          ? App.renderQuestionContent(q.parentQuestion) : '') +
        App.renderQuestionContent(q) +
        '<div class="ans-row"><span>学生作答：' + formatAnswer(q, ans) + '</span></div>' +
        (manual ? '' : '<div class="ans-row"><span>正确答案：<b>' + (q.answer ? App.esc(q.answer) : '（无标准答案）') + '</b></span>' +
        '<span>' + status + '</span></div>') +
        (manual ? aiInfoHtml(r, q) : '') +
        (manual ? '<div style="margin-top:8px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">' +
          '<label class="field-label" style="margin:0">给分（满分 ' + q.points + '，可反复修改，人工改分优先于 AI）</label>' +
          '<input type="number" class="manual-score" data-qid="' + App.esc(q.id) + '" min="0" max="' + q.points + '" step="0.5" ' +
          'style="width:100px" value="' + (got === null || got === undefined ? '' : got) + '" placeholder="未给分">' +
          status + '</div>' : '') +
        '</div>';
    }).join('') || '<div class="empty">该试卷没有题目</div>';

    const showAi = hasManualQuestions(r) && state.aiConfig && state.aiConfig.configured;
    $('ai-grade-btn').style.display = showAi ? 'inline-flex' : 'none';
    $('detail-save').style.display = hasManualQuestions(r) ? 'inline-flex' : 'none';
    $('detail-mask').classList.add('show');
  }

  function closeDetail() { $('detail-mask').classList.remove('show'); state.detailId = null; }
  $('detail-close').addEventListener('click', closeDetail);
  $('detail-cancel').addEventListener('click', closeDetail);
  $('detail-mask').addEventListener('click', (e) => { if (e.target === $('detail-mask')) closeDetail(); });

  $('ai-grade-btn').addEventListener('click', async () => {
    const r = findResult(state.detailId);
    if (!r) return;
    const btn = $('ai-grade-btn');
    btn.disabled = true;
    btn.textContent = 'AI 批改中…';
    try {
      const d = await App.api('/api/teacher/ai-grade', { method: 'POST', body: { id: r.id } });
      await loadResults();
      openDetail(r.id);
      const s = d.result || {};
      if (s.failed) App.toast('AI 打分 ' + s.graded + ' 题，失败 ' + s.failed + ' 题：' + (s.errors[0] || ''), 5000);
      else App.toast('AI 批改完成：' + s.graded + ' 道主观题已打分（可在下方输入框修改）');
    } catch (e) {
      App.toast('AI 批改失败：' + e.message, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = 'AI 批改此卷';
    }
  });

  $('detail-save').addEventListener('click', async () => {
    const r = findResult(state.detailId);
    if (!r) return;
    const scores = {};
    try {
      $('detail-body').querySelectorAll('.manual-score').forEach((input) => {
        const v = input.value.trim();
        const q = questionsOf(r).find((x) => x.id === input.getAttribute('data-qid'));
        const max = q ? Number(q.points) : 100;
        const num = v === '' ? null : Number(v);
        if (num !== null && (!isFinite(num) || num < 0 || num > max)) {
          throw new Error('给分必须在 0 到 ' + max + ' 之间');
        }
        scores[input.getAttribute('data-qid')] = v === '' ? null : num;
      });
      await App.api('/api/teacher/grade', { method: 'POST', body: { id: r.id, scores } });
      await loadResults();
      openDetail(r.id); // 保持弹窗打开，可继续反复修改给分
      App.toast('评分已保存（人工给分优先于 AI），可继续修改');
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  /* ---------------- CSV ---------------- */
  $('export-btn').addEventListener('click', () => {
    const submittedRows = state.results.filter((r) =>
      state.sessionFilter === '__all__' || r.sessionId === state.sessionFilter);
    const absentRows = state.classFilter === '__all__' ? [] : (state.rosterStudents || []);
    const rows = [...submittedRows, ...absentRows];
    if (!rows.length) return App.toast('还没有可导出的成绩');
    const allQ = new Map();
    submittedRows.forEach((r) => questionsOf(r).forEach((q) => allQ.set(q.id, q)));
    const head = ['班级', '学号', '姓名', '座位', '状态', '场次', 'PIN', '考试标题', '提交时间', '用时(秒)', '总分', '满分'];
    allQ.forEach((q) => head.push(q.displayLabel + '(' + q.points + '分)'));
    const cell = (v) => '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
    const lines = [head.map(cell).join(',')];
    rows.forEach((r) => {
      const row = r.absent
        ? [r.className || '未分班', r.studentId, r.name, '', '未参加', '', '', '', '', '', '', '']
        : [r.className || '未分班', r.studentId, r.name, r.seat, '已参加', r.paperName || '', r.pin || '', r.examTitle || '', App.fmtTime(r.submittedAt), r.elapsedSec, r.score, r.fullScore];
      allQ.forEach((q) => row.push(!r.absent && r.answers && r.answers[q.id] !== undefined ? r.answers[q.id] : ''));
      lines.push(row.map(cell).join(','));
    });
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '答题成绩_' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  });

  /* ---------------- 定时刷新 ---------------- */
  setInterval(() => {
    if (!$('detail-mask').classList.contains('show') && document.visibilityState === 'visible') loadResults();
  }, 10000);

  boot();
})();
