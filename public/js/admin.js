/* 管理端逻辑 v3：运维概览 / 学生名单 / 名单导入导出 / 年度升级 / 修改密码 */
(function () {
  // 管理端使用独立的 sessionStorage 键，与教师端登录态互不干扰
  App.useTokenKey('exam_admin_token');

  const $ = (id) => document.getElementById(id);
  const state = {
    overview: null,
    classes: [],
    roster: { total: 0, page: 1, pageSize: 20, students: [] },
    filter: { q: '', class: '', grade: '' }
  };

  function nz(v, fallback) {
    return (v === undefined || v === null || v === '') ? (fallback === undefined ? '—' : fallback) : String(v);
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(2) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function fmtUptime(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return (d ? d + ' 天 ' : '') + h + ' 小时 ' + m + ' 分';
  }

  /* ---------------- 登录 / 会话 ---------------- */
  function showLogin() {
    $('main-screen').style.display = 'none';
    $('logout-btn').style.display = 'none';
    $('admin-name').style.display = 'none';
    $('login-screen').style.display = 'grid';
    $('login-error').style.display = 'none';
    $('login-btn').disabled = false;
    $('login-btn').textContent = '进入管理端';
    $('admin-pass').value = '';
  }

  function showLoginError(msg) {
    $('login-error').textContent = msg;
    $('login-error').style.display = 'block';
  }

  async function doLogin() {
    const username = $('admin-user').value.trim();
    const password = $('admin-pass').value;
    if (!username) return showLoginError('请输入用户名');
    if (!password) return showLoginError('请输入密码');
    $('login-btn').disabled = true;
    $('login-btn').textContent = '登录中…';
    try {
      const d = await App.api('/api/admin/login', { method: 'POST', body: { username, password }, token: false });
      App.setToken(d.token);
      await boot();
    } catch (e) {
      showLoginError(e.message);
      $('login-btn').disabled = false;
      $('login-btn').textContent = '进入管理端';
    }
  }

  $('login-btn').addEventListener('click', doLogin);
  ['admin-user', 'admin-pass'].forEach((id) =>
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); }));
  $('logout-btn').addEventListener('click', () => { App.clearToken(); location.reload(); });

  function handle401(e) {
    if (e && e.status === 401) { showLogin(); return true; }
    return false;
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    $('login-screen').style.display = 'none';
    $('main-screen').style.display = 'block';
    $('logout-btn').style.display = 'inline-flex';
    $('admin-name').style.display = 'inline-flex';
    await loadOverview();
    await loadRoster();
  }

  /* ---------------- ① 运维概览 ---------------- */
  async function loadOverview() {
    try {
      const d = await App.api('/api/admin/overview');
      state.overview = d;
      registerClasses((d.teachers || []).reduce((a, t) => a.concat(t.classes || []), []));
      renderOverview(d);
    } catch (e) {
      if (!handle401(e)) App.toast('读取概览失败：' + e.message);
    }
  }

  function renderOverview(d) {
    const c = d.counts || {};
    // 服务端 counts.students 为 { active, total } 对象；兼容旧的标量写法
    const stu = (c.students && typeof c.students === 'object') ? c.students : { active: c.studentsActive, total: c.students };
    $('ov-students').textContent = nz(stu.total, '0');
    $('ov-students-active').textContent = nz(stu.active, '0');
    $('ov-teachers').textContent = nz(c.teachers, '0');
    $('ov-papers').textContent = nz(c.papers, '0');
    $('ov-submissions').textContent = nz(c.submissions, '0');
    $('ov-pins').textContent = nz(c.activePins, '0');
    $('ov-version').textContent = nz(d.version);
    $('ov-year').textContent = nz(d.academicYear);
    $('ov-uptime').textContent = (d.uptimeSec !== undefined && d.uptimeSec !== null) ? fmtUptime(d.uptimeSec) : '—';
    $('ov-started').textContent = d.startedAt ? App.fmtTime(d.startedAt) : '—';
    $('ov-store').textContent = fmtBytes(d.storeBytes);
    $('ov-roster').textContent = fmtBytes(d.rosterBytes);
    $('ov-datadir').textContent = nz(d.dataDir);
    $('up-year').textContent = nz(d.academicYear);
    const teachers = d.teachers || [];
    $('ov-teacher-body').innerHTML = teachers.length
      ? teachers.map((t) =>
          '<tr><td><b>' + App.esc(t.name) + '</b></td><td>' +
          App.esc((t.classes || []).join('、') || '未设置任教班级') + '</td></tr>').join('')
      : '<tr><td colspan="2" class="empty">暂无教师数据</td></tr>';
  }

  $('ov-refresh-btn').addEventListener('click', async () => {
    await loadOverview();
    App.toast('概览已刷新');
  });

  /* ---------------- 班级选项（来自概览的教师任教班级） ---------------- */
  function registerClasses(list) {
    (list || []).forEach((c) => {
      const name = String(c || '').trim();
      if (name && !state.classes.includes(name)) state.classes.push(name);
    });
    state.classes.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const sel = $('roster-class');
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部班级</option>' +
      state.classes.map((c) => '<option value="' + App.esc(c) + '">' + App.esc(c) + '</option>').join('');
    sel.value = state.classes.includes(cur) ? cur : '';
    $('class-options').innerHTML = state.classes.map((c) => '<option value="' + App.esc(c) + '"></option>').join('');
  }

  /* ---------------- ② 学生名单 ---------------- */
  async function loadRoster() {
    const f = state.filter;
    const q = '/api/admin/roster?class=' + encodeURIComponent(f.class) +
      '&grade=' + encodeURIComponent(f.grade) + '&q=' + encodeURIComponent(f.q) +
      '&page=' + state.roster.page + '&pageSize=' + state.roster.pageSize;
    try {
      const d = await App.api(q);
      state.roster.total = Number(d.total) || 0;
      state.roster.students = d.students || [];
      if (d.pageSize) state.roster.pageSize = Number(d.pageSize) || state.roster.pageSize;
      renderRoster();
    } catch (e) {
      if (!handle401(e)) App.toast('读取名单失败：' + e.message);
    }
  }

  function totalPages() {
    return Math.max(1, Math.ceil(state.roster.total / state.roster.pageSize));
  }

  function statusBadge(s) {
    if (s.graduatedYear) return '<span class="badge badge-off">已毕业 ' + App.esc(s.graduatedYear) + '</span>';
    if (s.active === false) return '<span class="badge badge-warn">已停用</span>';
    return '<span class="badge badge-on">在读</span>';
  }

  function renderRoster() {
    const list = state.roster.students;
    $('roster-body').innerHTML = list.length ? list.map((s) =>
      '<tr>' +
      '<td>' + App.esc(s.studentId) + '</td>' +
      '<td><b>' + App.esc(s.name) + '</b></td>' +
      '<td>' + App.esc(s.className || '—') + '</td>' +
      '<td>' + App.esc(nz(s.grade)) + '</td>' +
      '<td>' + App.esc(nz(s.enrollmentYear)) + '</td>' +
      '<td>' + statusBadge(s) + '</td>' +
      '<td><div class="btn-row" style="gap:6px">' +
      '<button class="btn btn-sm" data-rename="' + App.esc(s.uid) + '">改名</button>' +
      '<button class="btn btn-sm btn-danger" data-del="' + App.esc(s.uid) + '">删除</button>' +
      '</div></td></tr>').join('')
      : '<tr><td colspan="7" class="empty"><div class="big">📋</div>没有查询到学生</td></tr>';

    $('roster-hint').textContent = '共 ' + state.roster.total + ' 人';
    $('roster-page-info').textContent = '第 ' + state.roster.page + ' / ' + totalPages() + ' 页 · 共 ' + state.roster.total + ' 人';
    $('roster-prev').disabled = state.roster.page <= 1;
    $('roster-next').disabled = state.roster.page >= totalPages();

    document.querySelectorAll('#roster-body [data-rename]').forEach((b) =>
      b.addEventListener('click', () => renameStudent(b.getAttribute('data-rename'))));
    document.querySelectorAll('#roster-body [data-del]').forEach((b) =>
      b.addEventListener('click', () => deleteStudent(b.getAttribute('data-del'))));
  }

  function applyFilter() {
    state.filter.q = $('roster-q').value.trim();
    state.filter.class = $('roster-class').value;
    state.filter.grade = $('roster-grade').value;
    state.roster.page = 1;
    loadRoster();
  }

  $('roster-search-btn').addEventListener('click', applyFilter);
  $('roster-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyFilter(); });
  $('roster-class').addEventListener('change', applyFilter);
  $('roster-grade').addEventListener('change', applyFilter);
  $('roster-prev').addEventListener('click', () => {
    if (state.roster.page > 1) { state.roster.page--; loadRoster(); }
  });
  $('roster-next').addEventListener('click', () => {
    if (state.roster.page < totalPages()) { state.roster.page++; loadRoster(); }
  });

  async function renameStudent(uid) {
    const s = state.roster.students.find((x) => String(x.uid) === String(uid));
    if (!s) return;
    const name = prompt('修改姓名（' + (s.className || '—') + ' · 学号 ' + s.studentId + '）：', s.name);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return App.toast('姓名不能为空');
    if (trimmed === s.name) return;
    try {
      // 与新增同一接口：同一「班级 + 学号」再次提交即更新姓名
      await App.api('/api/admin/roster/student', {
        method: 'POST',
        body: { className: s.className, studentId: s.studentId, name: trimmed }
      });
      App.toast('已改名为「' + trimmed + '」');
      await loadRoster();
    } catch (e) {
      if (!handle401(e)) App.toast('改名失败：' + e.message);
    }
  }

  async function deleteStudent(uid) {
    const s = state.roster.students.find((x) => String(x.uid) === String(uid));
    if (!s) return;
    if (!confirm('确定删除学生「' + s.name + '」（' + (s.className || '—') + ' · 学号 ' + s.studentId + '）吗？\n删除后不可恢复，该学生将无法用名单直登。')) return;
    try {
      await App.api('/api/admin/roster/student/delete', { method: 'POST', body: { uid } });
      App.toast('已删除学生「' + s.name + '」');
      await loadRoster();
    } catch (e) {
      if (!handle401(e)) App.toast('删除失败：' + e.message);
    }
  }

  $('add-student-btn').addEventListener('click', async () => {
    const className = $('add-class').value.trim();
    const studentId = $('add-id').value.trim();
    const name = $('add-name').value.trim();
    if (!className) return App.toast('请填写班级');
    if (!studentId) return App.toast('请填写学号');
    if (!name) return App.toast('请填写姓名');
    try {
      await App.api('/api/admin/roster/student', { method: 'POST', body: { className, studentId, name } });
      App.toast('已新增学生：' + name + '（' + className + '）');
      $('add-id').value = '';
      $('add-name').value = '';
      registerClasses([className]);
      await loadRoster();
    } catch (e) {
      if (!handle401(e)) App.toast('新增失败：' + e.message);
    }
  });

  /* ---------------- ③ 导入 / 下载 ---------------- */
  const dropzone = $('csv-dropzone');
  const fileInput = $('csv-file');
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      $('csv-file-name').textContent = '已选择：' + fileInput.files[0].name;
    }
  });

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result));
      fr.onerror = () => reject(new Error('无法读取所选文件'));
      fr.readAsText(file, 'utf-8');
    });
  }

  $('import-btn').addEventListener('click', doImport);

  async function doImport() {
    const modeEl = document.querySelector('input[name="import-mode"]:checked');
    const mode = (modeEl && modeEl.value) || 'merge';
    let csv = $('csv-text').value;
    const file = fileInput.files[0];
    if (!file && !csv.trim()) return App.toast('请先选择 CSV 文件或粘贴名单文本');
    if (file) {
      try {
        csv = await readFileText(file);
      } catch (e) {
        return App.toast('读取文件失败：' + e.message);
      }
    }
    csv = String(csv).replace(/^\uFEFF/, '').trim();
    if (!csv) return App.toast('文件或文本内容是空的');
    if (mode === 'replace' &&
      !confirm('⚠️ 全量替换会先清空现有全部学生名单，再导入新名单！\n\n不在新名单里的学生都会被删除，此操作不可恢复。\n确定继续吗？')) return;
    const btn = $('import-btn');
    btn.disabled = true;
    btn.textContent = '导入中…';
    $('import-result').innerHTML = '';
    try {
      const d = await App.api('/api/admin/roster/import', { method: 'POST', body: { mode, csv } });
      $('import-result').innerHTML =
        '<div class="notice notice-ok" style="margin-bottom:0">导入完成（' + (mode === 'replace' ? '全量替换' : '合并') + '）：' +
        '新增 <b>' + App.esc(nz(d.added, '0')) + '</b> 人 · 更新 <b>' + App.esc(nz(d.updated, '0')) + '</b> 人 · 跳过 <b>' +
        App.esc(nz(d.skipped, '0')) + '</b> 行（共 ' + App.esc(nz(d.total, '0')) + ' 行数据）· 注册班级 <b>' +
        App.esc(nz(d.classesRegistered, '0')) + '</b> 个</div>';
      App.toast('名单导入完成');
      $('csv-text').value = '';
      fileInput.value = '';
      $('csv-file-name').textContent = '点击选择 .csv 文件';
      await loadOverview();
      await loadRoster();
    } catch (e) {
      if (!handle401(e)) {
        $('import-result').innerHTML =
          '<div class="notice notice-error" style="margin-bottom:0">导入失败：' + App.esc(e.message) + '</div>';
        App.toast('导入失败：' + e.message, 4000);
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '开始导入';
    }
  }

  $('export-btn').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/admin/roster/export', {
        headers: { 'Authorization': 'Bearer ' + App.getToken() }
      });
      if (res.status === 401) { showLogin(); return; }
      if (!res.ok) throw new Error('下载失败（状态 ' + res.status + '）');
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '学生名单_' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      App.toast('名单已开始下载');
    } catch (e) {
      if (!handle401(e)) App.toast(e.message);
    }
  });

  /* ---------------- ④ 年度升级 ---------------- */
  $('upgrade-btn').addEventListener('click', async () => {
    if (!confirm('确定执行年度升级吗？\n\n· 全部在读学生升一个年级（班级名称同步变更，如七年级(1)班 → 八年级(1)班）\n· 九年级学生标记为已毕业并归档\n· 执行后不可自动撤销')) return;
    const btn = $('upgrade-btn');
    btn.disabled = true;
    btn.textContent = '升级中…';
    try {
      const d = await App.api('/api/admin/upgrade-year', { method: 'POST' });
      if (d && d.alreadyDone) {
        $('upgrade-result').innerHTML =
          '<div class="notice notice-info" style="margin-bottom:0">本学年已执行过升级，无需重复执行。</div>';
      } else {
        const promoted = (d && d.promoted) || {};
        const keys = Object.keys(promoted);
        $('upgrade-result').innerHTML =
          '<div class="notice notice-ok">升级完成：学年 ' + App.esc(nz(d.from)) + ' → ' + App.esc(nz(d.to)) +
          ' · 毕业归档 <b>' + App.esc(nz(d.graduatedCount, '0')) + '</b> 人 · 更新 <b>' +
          App.esc(nz(d.updatedCount, '0')) + '</b> 名学生</div>' +
          (keys.length
            ? '<div class="table-scroll"><table class="data"><thead><tr><th>原班级</th><th style="width:44px"></th><th>升级后班级</th></tr></thead><tbody>' +
              keys.map((k) =>
                '<tr><td>' + App.esc(k) + '</td><td class="muted">→</td><td><b>' + App.esc(promoted[k]) + '</b></td></tr>').join('') +
              '</tbody></table></div>'
            : '');
      }
      await loadOverview();
    } catch (e) {
      if (!handle401(e)) {
        $('upgrade-result').innerHTML =
          '<div class="notice notice-error" style="margin-bottom:0">升级失败：' + App.esc(e.message) + '</div>';
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '执行年度升级';
    }
  });

  /* ---------------- ⑤ 修改密码 ---------------- */
  $('pwd-btn').addEventListener('click', async () => {
    const oldPassword = $('pwd-old').value;
    const newPassword = $('pwd-new').value;
    const confirmPwd = $('pwd-confirm').value;
    if (!oldPassword) return App.toast('请输入旧密码');
    if (!newPassword || newPassword.length < 6) return App.toast('新密码至少需要 6 位');
    if (newPassword !== confirmPwd) return App.toast('两次输入的新密码不一致');
    try {
      await App.api('/api/admin/password', { method: 'POST', body: { oldPassword, newPassword } });
      App.toast('密码已修改，请重新登录', 3200);
      App.clearToken();
      ['pwd-old', 'pwd-new', 'pwd-confirm'].forEach((id) => { $(id).value = ''; });
      showLogin();
    } catch (e) {
      if (!handle401(e)) App.toast('修改失败：' + e.message);
    }
  });

  /* ---------------- 启动 ---------------- */
  (async function init() {
    if (App.getToken()) {
      await boot();
    } else {
      showLogin();
    }
  })();
})();
