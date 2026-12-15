/* 试卷编辑子页（/teacher/edit）：上传解析 + 题目校对 + 保存（个人库 / 公共库） */
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    me: null,
    draft: null,           // {paperId, paperName, title, fileName, questions}
    aiConfigured: false
  };

  const TYPE_OPTIONS = [
    ['single', '单选题'], ['multiple', '多选题'], ['judge', '判断题'], ['fill', '填空题'], ['short', '简答题']
  ];
  const TYPE_LABELS = { single: '单选题', multiple: '多选题', judge: '判断题', fill: '填空题', short: '简答题' };

  /* ---------------- 启动 ---------------- */
  async function boot() {
    try {
      const me = await App.api('/api/teacher/me');
      state.me = me.teacher;
      $('teacher-name').style.display = 'inline-flex';
      $('teacher-name').textContent = state.me.name;
      $('main-screen').style.display = 'block';
      $('login-hint').style.display = 'none';
    } catch (e) {
      $('main-screen').style.display = 'none';
      $('login-hint').style.display = 'grid';
      return;
    }
    try {
      const ai = await App.api('/api/teacher/ai-config');
      state.aiConfigured = !!ai.configured;
    } catch (e) { state.aiConfigured = false; }
    $('parse-ai-btn').style.display = state.aiConfigured ? 'inline-flex' : 'none';
    const params = new URLSearchParams(location.search);
    if (params.has('new')) {
      state.draft = { paperId: null, paperName: null, title: '期末考试答题', fileName: '', questions: [] };
    } else if (params.has('paper')) {
      try {
        const { paper } = await App.api('/api/teacher/papers/' + encodeURIComponent(params.get('paper')));
        state.draft = { ...paper, paperId: paper.id, paperName: paper.name };
      } catch (e) {
        App.toast('无法打开试卷：' + e.message);
        $('main-screen').style.display = 'none';
        return;
      }
    } else {
      await loadDraft();
    }
    renderDraftInfo();
    renderQuestions();
  }

  /* ---------------- 草稿 ---------------- */
  async function loadDraft() {
    try {
      const d = await App.api('/api/teacher/draft');
      state.draft = d.draft;
    } catch (e) { state.draft = null; }
    if (!state.draft) {
      state.draft = { paperId: null, paperName: null, title: '期末考试答题', fileName: '', questions: [] };
    }
    if (!Array.isArray(state.draft.questions)) state.draft.questions = [];
  }

  function renderDraftInfo() {
    const d = state.draft;
    $('draft-name').textContent = d.paperName
      ? '「' + d.paperName + '」（修改后点「保存修改到当前试卷」）'
      : (d.questions && d.questions.length ? '未命名草稿（点「保存为试卷」进入试卷库）' : '未命名草稿');
    $('exam-title').value = d.title || '期末考试答题';
    $('target-score').value = d.settings && d.settings.targetFullScore ? d.settings.targetFullScore : 100;
    const hasPaper = !!d.paperId;
    $('save-changes-btn').style.display = hasPaper ? 'inline-flex' : 'none';
    $('save-paper-btn').textContent = hasPaper ? '另存为新试卷…' : '保存为试卷…';
    if ((d.questions || []).length) $('questions-card').style.display = 'block';
  }

  /* ---------------- 解析 ---------------- */
  $('sample-btn').addEventListener('click', () => {
    $('raw-text').value = [
      '一、单选题（每题2分）',
      '1. 信息科技课程中，关于数据的说法正确的是（ ）。',
      'A. 数据只能是数字',
      'B. 数据是对客观事物的记录',
      'C. 数据与信息完全没有关系',
      'D. 数据不能被加工处理',
      '答案：B',
      '',
      '二、判断题（每题2分）',
      '2. 人工智能就等于机器人。（ ）',
      '答案：错',
      '',
      '三、简答题',
      '3. 简要说说算法应当具备的基本特征。',
      '解析：有穷性、确定性、输入、输出、可行性。'
    ].join('\n');
    App.toast('示例题目已填入，点「解析并预览题目」试试');
  });

  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      dropzone.querySelector('strong').textContent = '已选择：' + fileInput.files[0].name;
    }
  });
  ['dragenter', 'dragover'].forEach((t) => dropzone.addEventListener(t, (e) => {
    e.preventDefault(); dropzone.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach((t) => dropzone.addEventListener(t, (e) => {
    e.preventDefault(); dropzone.classList.remove('dragover');
  }));
  dropzone.addEventListener('drop', (e) => {
    if (e.dataTransfer.files.length) {
      fileInput.files = e.dataTransfer.files;
      dropzone.querySelector('strong').textContent = '已选择：' + fileInput.files[0].name;
    }
  });

  $('parse-btn').addEventListener('click', () => parseExam('local'));
  $('reparse-btn').addEventListener('click', () => parseExam('local'));
  $('parse-ai-btn').addEventListener('click', () => {
    if (!state.aiConfigured) {
      App.toast('请先在教师端「AI 批改设置」里配置接口，再使用 AI 解析');
      return;
    }
    parseExam('ai');
  });

  let scoreVersion = 0;
  let parsing = false;

  function cancelScoreSuggestion() {
    scoreVersion++;
    const status = $('score-suggestion');
    if (status.dataset.pending === '1') {
      status.dataset.pending = '';
      status.textContent = '已保留当前分值，可继续手动调整。';
    }
  }

  function targetScore() {
    const n = Number($('target-score').value);
    return Number.isFinite(n) && n > 0 ? n : 100;
  }

  async function suggestPoints() {
    const status = $('score-suggestion');
    const version = ++scoreVersion;
    const questions = state.draft.questions;
    const inputs = [...$('question-list').querySelectorAll('.q-points')];
    if (!state.aiConfigured) {
      status.textContent = 'AI 未配置，已保留解析分值。';
      return;
    }
    status.dataset.pending = '1';
    status.textContent = '正在建议分值，可先校对题目或手动给分。';
    try {
      const { scores } = await App.api('/api/teacher/suggest-points', {
        method: 'POST', body: { targetScore: targetScore(), questions: questions.map(({ id, type, points }) => ({ id, type, points })) }
      });
      if (version !== scoreVersion) return;
      const byId = new Map(scores.map(q => [q.id, q.points]));
      if (inputs.length !== questions.length || !questions.every(q => byId.has(q.id))) throw new Error('分值与题目不匹配');
      questions.forEach((q, i) => { inputs[i].value = q.points = byId.get(q.id); });
      $('question-summary').textContent = questions.length + ' 道题 · 总分 ' + targetScore() + ' 分';
      status.textContent = '已建议分值（共 ' + targetScore() + ' 分），可手动调整。点击保存后才写入。';
    } catch {
      if (version === scoreVersion) status.textContent = '未能获取 AI 分值建议，已保留解析分值，可手动调整。';
    } finally {
      if (version === scoreVersion) status.dataset.pending = '';
    }
  }

  $('target-score').addEventListener('input', () => cancelScoreSuggestion());
  $('question-list').addEventListener('input', (e) => {
    if (e.target.matches('.q-points, .q-type')) cancelScoreSuggestion();
    if (e.target.matches('.q-points')) {
      const questions = collectQuestions();
      const total = Number(questions.reduce((sum, q) => sum + q.points, 0).toFixed(8));
      $('question-summary').textContent = questions.length + ' 道题 · 总分 ' + total + ' 分';
    }
  });

  async function parseExam(mode) {
    if (parsing) return;
    parsing = true;
    cancelScoreSuggestion();
    const btn = mode === 'ai' ? $('parse-ai-btn') : $('parse-btn');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = (mode === 'ai' ? 'AI 解析中…（可能需要几十秒）' : '解析中…');
    try {
      let d;
      if (fileInput.files.length) {
        const fd = new FormData();
        fd.append('file', fileInput.files[0]);
        if (mode === 'ai') fd.append('ai', '1');
        d = await App.api('/api/teacher/parse', { method: 'POST', body: fd });
      } else {
        const text = $('raw-text').value;
        if (!text.trim()) throw new Error('请先选择文档或粘贴题目文字');
        d = await App.api('/api/teacher/parse', { method: 'POST', body: { text, ai: mode === 'ai' ? 1 : 0 } });
      }
      const previousImages = (state.draft.questions || []).map((q) => q.images || []);
      state.draft.questions = d.questions.map((q, i) => ({
        ...q,
        images: d.questions.length === previousImages.length ? (previousImages[i] || []) : []
      }));
      state.draft.fileName = d.filename || '';
      state.draft.title = $('exam-title').value.trim() || '期末考试答题';
      renderDraftInfo();
      renderQuestions();
      $('questions-card').style.display = 'block';
      $('questions-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      void suggestPoints();
      if (d.source === 'ai') {
        App.toast('AI 解析出 ' + d.questions.length + ' 道题。AI 可能漏字或误判，务必逐题核对答案和分值', 5000);
      } else {
        App.toast('识别到 ' + d.questions.length + ' 道题，请校对答案和分值');
      }
    } catch (e) {
      App.toast('解析失败：' + e.message, 5000);
    } finally {
      parsing = false;
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* ---------------- 题目校对 ---------------- */
  function answerHint(q) {
    if (q.type === 'single') return '如：B';
    if (q.type === 'multiple') return '如：ABD（不分先后顺序）';
    if (q.type === 'judge') return '填 对 / 错';
    if (q.type === 'fill') return '多个空用英文分号 ; 隔开，如：沪;苏';
    return '主观题，可 AI 批改或人工给分';
  }

  function renderQuestions() {
    const list = $('question-list');
    const qs = (state.draft && state.draft.questions) || [];
    if (!qs.length) {
      list.innerHTML = '<div class="empty">还没有导入题目</div>';
      $('question-summary').textContent = '';
      return;
    }
    let total = 0;
    list.innerHTML = qs.map((q, i) => {
      total += Number(q.points) || 0;
      const opts = (q.options || []).map((o) => '<div>' + App.esc(o.key) + '. ' + App.esc(o.text) + '</div>').join('');
      const typeSelect = TYPE_OPTIONS.map(([v, l]) =>
        '<option value="' + v + '"' + (q.type === v ? ' selected' : '') + '>' + l + '</option>').join('');
      return '<div class="q-editor" data-q-index="' + i + '">' +
        '<div class="q-editor-head">' +
          '<span class="q-no">第 ' + (i + 1) + ' 题</span>' +
          App.typeBadge(q.type, TYPE_LABELS[q.type]) +
          '<select class="q-type" style="width:auto;padding:5px 9px;font-size:13px;margin-left:auto">' + typeSelect + '</select>' +
        '</div>' +
        '<div class="q-stem">' + App.esc(q.stem) + '</div>' +
        (opts ? '<div class="q-options">' + opts + '</div>' : '') +
        '<div class="q-editor-fields">' +
          '<div><label class="field-label">正确答案 <span class="muted" style="font-weight:400">· ' + answerHint(q) + '</span></label>' +
            '<input type="text" class="q-answer" value="' + App.esc(q.answer || '') + '" placeholder="留空表示无标准答案"></div>' +
          '<div class="pts"><label class="field-label">分值</label>' +
            '<input type="number" class="q-points" min="0" max="100" step="any" value="' + App.esc(q.points) + '"></div>' +
        '</div>' +
        '<div class="q-image-editor" data-img-editor="' + i + '"></div>' +
      '</div>';
    }).join('');
    $('question-summary').textContent = qs.length + ' 道题 · 总分 ' + total + ' 分';
    qs.forEach((q, i) => renderQuestionImages(i));
  }

  function renderQuestionImages(i) {
    const q = state.draft.questions[i];
    const box = document.querySelector('[data-img-editor="' + i + '"]');
    if (!q || !box) return;
    const imgs = q.images || [];
    box.innerHTML =
      '<div class="q-image-toolbar">' +
        '<span class="muted small">题目图片（学生端会显示，可多选，单张 ≤ 2MB，每题最多 8 张）</span>' +
        '<label class="btn btn-sm">＋ 添加图片' +
          '<input type="file" accept="image/*" multiple class="q-image-file" style="display:none"></label>' +
      '</div>' +
      (imgs.length ? '<div class="q-image-thumbs">' + imgs.map((im, j) =>
        '<div class="thumb">' +
          '<img src="' + im.dataUrl + '" alt="' + App.esc(im.name) + '">' +
          '<button type="button" class="thumb-del" data-img-del="' + j + '" title="移除图片">×</button>' +
          '<span class="thumb-name" title="' + App.esc(im.name) + '">' + App.esc(im.name) + '</span>' +
        '</div>').join('') + '</div>' : '');

    box.querySelector('.q-image-file').addEventListener('change', async (e) => {
      const files = [...e.target.files];
      for (const f of files) {
        if (!f.type.startsWith('image/')) { App.toast(f.name + ' 不是图片，已跳过'); continue; }
        if (f.size > 2 * 1024 * 1024) { App.toast(f.name + ' 超过 2MB，已跳过'); continue; }
        if (!q.images) q.images = [];
        if (q.images.length >= 8) { App.toast('每题最多 8 张图片'); break; }
        try {
          const dataUrl = await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result));
            fr.onerror = () => reject(new Error('读取图片失败'));
            fr.readAsDataURL(f);
          });
          q.images.push({ name: f.name, dataUrl });
        } catch (err) { App.toast(err.message); }
      }
      e.target.value = '';
      renderQuestionImages(i);
    });

    box.querySelectorAll('[data-img-del]').forEach((btn) => btn.addEventListener('click', () => {
      const j = Number(btn.getAttribute('data-img-del'));
      if (q.images) q.images.splice(j, 1);
      renderQuestionImages(i);
    }));
  }

  function collectQuestions() {
    return [...document.querySelectorAll('.q-editor')].map((el, i) => ({
      ...state.draft.questions[i],
      type: el.querySelector('.q-type').value,
      answer: el.querySelector('.q-answer').value.trim(),
      points: Math.max(0, Number(el.querySelector('.q-points').value) || 0)
    }));
  }

  function collectDraft() {
    // 页面渲染的题目数量与内存一致时才从 DOM 收集；不一致以内存为准，避免静默清空
    const domCount = document.querySelectorAll('.q-editor').length;
    const memCount = (state.draft.questions || []).length;
    const questions = (domCount > 0 && domCount === memCount)
      ? collectQuestions()
      : JSON.parse(JSON.stringify(state.draft.questions || []));
    return {
      title: $('exam-title').value.trim() || '期末考试答题',
      fileName: state.draft.fileName || '',
      settings: Object.assign({}, state.draft.settings || {}, { targetFullScore: targetScore() }),
      questions
    };
  }

  async function saveDraftRequest(extra) {
    const body = { ...collectDraft(), paperId: state.draft.paperId, paperName: state.draft.paperName, ...(extra || {}) };
    const d = await App.api('/api/teacher/draft', { method: 'POST', body });
    state.draft = d.draft;
    if (!Array.isArray(state.draft.questions)) state.draft.questions = [];
    return d;
  }

  /* ---------------- 保存 ---------------- */
  for (const id of ['save-draft-btn', 'save-paper-btn', 'save-changes-btn', 'save-shared-btn']) {
    $(id).addEventListener('click', cancelScoreSuggestion, { capture: true });
  }
  $('save-draft-btn').addEventListener('click', async () => {
    try {
      await saveDraftRequest();
      renderDraftInfo();
      renderQuestions();
      App.toast('草稿已保存到服务器（换电脑登录也不会丢）');
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  $('save-paper-btn').addEventListener('click', async () => {
    const defaultName = state.draft.paperName || '';
    const name = prompt('给这份试卷起个名字（例如：试卷 1）：', defaultName || '试卷 1');
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return App.toast('试卷名称不能为空');
    try {
      if (state.draft.paperId && trimmed === state.draft.paperName) {
        await App.api('/api/teacher/papers/' + encodeURIComponent(state.draft.paperId), {
          method: 'POST', body: collectDraft()
        });
        App.toast('已保存修改到「' + trimmed + '」');
      } else {
        const d = await App.api('/api/teacher/papers', {
          method: 'POST', body: { name: trimmed, ...collectDraft() }
        });
        await saveDraftRequest({ paperId: d.paper.id, paperName: d.paper.name });
        App.toast('已保存为试卷「' + d.paper.name + '」，可在教师端试卷库发布');
      }
      renderDraftInfo();
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  $('save-changes-btn').addEventListener('click', async () => {
    if (!state.draft.paperId) return App.toast('当前草稿没有关联试卷');
    try {
      await App.api('/api/teacher/papers/' + encodeURIComponent(state.draft.paperId), {
        method: 'POST', body: collectDraft()
      });
      await saveDraftRequest();
      renderDraftInfo();
      App.toast('已保存修改到「' + state.draft.paperName + '」');
    } catch (e) { App.toast('保存失败：' + e.message); }
  });

  /* ---------------- 公共试卷库 ---------------- */
  $('save-shared-btn').addEventListener('click', async () => {
    const questions = collectQuestions();
    if (!questions.length) return App.toast('还没有题目，先解析并校对');
    const grade = $('paper-grade').value;
    const defaultName = state.draft.paperName || $('exam-title').value.trim() || '公共试卷';
    const name = prompt('存入公共试卷库的名称（全体老师可见，建议带上学期/年份）：', defaultName);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed) return App.toast('试卷名称不能为空');
    if (!confirm('存入公共试卷库后，全体老师都能查看并发布这份试卷（其他老师不能修改或删除它）。确定存入吗？')) return;
    try {
      const d = await App.api('/api/teacher/shared-papers', {
        method: 'POST',
        body: { name: trimmed, grade, title: $('exam-title').value.trim() || '期末考试答题', fileName: state.draft.fileName || '', questions }
      });
      await saveDraftRequest({ paperName: trimmed });
      renderDraftInfo();
      App.toast((d.updated ? '公共库同名试卷已更新：' : '已存入公共试卷库：') + trimmed + '（全体老师可用）', 4500);
    } catch (e) { App.toast('存入失败：' + e.message, 5000); }
  });

  boot();
})();
