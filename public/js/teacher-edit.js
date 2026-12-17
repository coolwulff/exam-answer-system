/* 试卷编辑子页（/teacher/edit）：上传解析 + 全自由题目/小题编辑 + 保存（个人库 / 公共库） */
(function () {
  const $ = (id) => document.getElementById(id);
  const state = {
    me: null,
    draft: null,           // {paperId, paperName, title, fileName, settings, questions}
    aiConfigured: false
  };

  const TYPE_OPTIONS = [
    ['single', '单选题'], ['multiple', '多选题'], ['judge', '判断题'], ['fill', '填空题'], ['short', '简答题']
  ];
  const TYPE_LABELS = { single: '单选题', multiple: '多选题', judge: '判断题', fill: '填空题', short: '简答题' };
  const OPT_KEYS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

  let idSeq = 1;
  function nextId(prefix) {
    return (prefix || 'q') + '_' + Date.now().toString(36) + '_' + (idSeq++);
  }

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
      '三、简答题（共10分）',
      '3. 请结合生活实例完成下列两小题：（10分）',
      '（1）举例说明一个身边的闭环控制系统。（5分）',
      '（2）简要说说闭环控制系统中“反馈”的作用。（5分）'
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

  let parsing = false;

  function targetScore() {
    const n = Number($('target-score').value);
    return Number.isFinite(n) && n > 0 ? n : 100;
  }

  async function parseExam(mode) {
    if (parsing) return;
    if ((state.draft.questions || []).length && !confirm('重新解析会用新识别结果替换当前页面上的题目，确定继续吗？')) return;
    parsing = true;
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
      state.draft.questions = d.questions;
      state.draft.fileName = d.filename || '';
      state.draft.title = $('exam-title').value.trim() || '期末考试答题';
      renderDraftInfo();
      renderQuestions();
      $('questions-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('score-status').textContent = '分值按原卷标注保留，未标分的题目请手动填写。';
      if (d.source === 'ai') {
        App.toast('AI 解析出 ' + d.questions.length + ' 道题。AI 可能漏字或误判，务必逐题核对答案和分值', 5000);
      } else {
        App.toast('识别到 ' + d.questions.length + ' 道题，可自由编辑每道题与小题', 3500);
      }
    } catch (e) {
      App.toast('解析失败：' + e.message, 5000);
    } finally {
      parsing = false;
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  /* ---------------- 全自由题目与小题编辑器 ---------------- */

  function defaultOptionsFor(type, existing) {
    if (type === 'single' || type === 'multiple') {
      if (Array.isArray(existing) && existing.length >= 2) {
        return existing.map((o, idx) => ({ key: OPT_KEYS[idx] || o.key || 'A', text: o.text || '' }));
      }
      return [
        { key: 'A', text: '选项A' },
        { key: 'B', text: '选项B' },
        { key: 'C', text: '选项C' },
        { key: 'D', text: '选项D' }
      ];
    }
    if (type === 'judge') {
      return [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }];
    }
    return [];
  }

  function answerHint(q) {
    if (q.type === 'single') return '单选填选项字母，如：B';
    if (q.type === 'multiple') return '多选填字母组合，如：ABD';
    if (q.type === 'judge') return '填 对 或 错';
    if (q.type === 'fill') return '多个空用分号 ; 隔开，如：沪;苏';
    return '主观题参考答案（可留空，供人工或 AI 批改参考）';
  }

  function tablesOf(item) {
    return (item.content || []).filter(b => b && b.type === 'table' && Array.isArray(b.rows));
  }

  function renderTablesEditor(item, scopeAttr) {
    const tables = tablesOf(item);
    if (!tables.length) return '';
    return tables.map((tbl, ti) =>
      '<div class="q-table-edit-wrap" data-tbl-idx="' + ti + '">' +
        '<div class="q-table-edit-head">' +
          '<span class="muted small">题内表格（可直接修改单元格文字；需要学生填空的格可写 ____）</span>' +
          '<button type="button" class="btn btn-sm btn-danger" data-action="del-table" ' + scopeAttr + ' data-tbl="' + ti + '">删除表格</button>' +
        '</div>' +
        '<div class="table-scroll"><table class="question-table q-table-edit"><tbody>' +
          tbl.rows.map((row, ri) => '<tr>' + row.map((cell, ci) => {
            const span = Number(cell && cell.colSpan);
            const colSpan = Number.isInteger(span) && span > 0 && span <= 32 ? span : 1;
            return '<td colspan="' + colSpan + '">' +
              '<input type="text" data-cell-r="' + ri + '" data-cell-c="' + ci + '" value="' + App.esc((cell && cell.text) || '') + '">' +
            '</td>';
          }).join('') + '</tr>').join('') +
        '</tbody></table></div>' +
      '</div>'
    ).join('');
  }

  function renderOptionsEditor(item, scopeAttr) {
    if (item.type !== 'single' && item.type !== 'multiple') return '';
    const opts = Array.isArray(item.options) ? item.options : [];
    return '<div class="field-label" style="margin-top:10px">选项设置</div>' +
      '<div class="q-opt-editor">' +
        opts.map((o, oi) =>
          '<div class="q-opt-row" data-opt-idx="' + oi + '">' +
            '<span class="q-opt-key">' + App.esc(o.key || OPT_KEYS[oi] || 'A') + '.</span>' +
            '<input type="text" class="q-opt-text" value="' + App.esc(o.text || '') + '" placeholder="请输入选项内容">' +
            (opts.length > 2
              ? '<button type="button" class="btn btn-sm btn-danger" data-action="del-opt" ' + scopeAttr + ' data-opt="' + oi + '" title="删除此选项">×</button>'
              : '') +
          '</div>'
        ).join('') +
        (opts.length < 8
          ? '<div><button type="button" class="btn btn-sm" data-action="add-opt" ' + scopeAttr + '>＋ 添加选项</button></div>'
          : '') +
      '</div>';
  }

  function renderAnswerControl(item) {
    if (item.type === 'judge') {
      const cur = item.answer === '对' || item.answer === '错' ? item.answer : '';
      return '<select class="q-answer">' +
        '<option value=""' + (cur === '' ? ' selected' : '') + '>请选择答案（对 / 错）</option>' +
        '<option value="对"' + (cur === '对' ? ' selected' : '') + '>对（正确）</option>' +
        '<option value="错"' + (cur === '错' ? ' selected' : '') + '>错（错误）</option>' +
      '</select>';
    }
    if (item.type === 'single' || item.type === 'multiple' || item.type === 'fill') {
      return '<input type="text" class="q-answer" value="' + App.esc(item.answer || '') + '" placeholder="留空表示无标准答案">';
    }
    return '<textarea class="q-answer" rows="2" placeholder="留空表示无标准答案">' + App.esc(item.answer || '') + '</textarea>';
  }

  function renderImagesBar(item, scopeKey) {
    const imgs = item.images || [];
    return '<div class="q-image-editor" data-img-scope="' + scopeKey + '">' +
      '<div class="q-image-toolbar">' +
        '<span class="muted small">配图（学生端显示，单张 ≤ 2MB，最多 8 张）</span>' +
        '<label class="btn btn-sm">＋ 添加图片' +
          '<input type="file" accept="image/*" multiple class="q-image-file" data-img-scope="' + scopeKey + '" style="display:none">' +
        '</label>' +
      '</div>' +
      (imgs.length ? '<div class="q-image-thumbs">' + imgs.map((im, j) =>
        '<div class="thumb">' +
          App.renderQuestionContent({ images: [im] }) +
          '<button type="button" class="thumb-del" data-action="del-img" data-img-scope="' + scopeKey + '" data-img-idx="' + j + '" title="移除图片">×</button>' +
          '<span class="thumb-name" title="' + App.esc(im.name) + '">' + App.esc(im.name) + '</span>' +
        '</div>').join('') + '</div>' : '') +
    '</div>';
  }

  function editorFields(item, mode, qi, pi) {
    const isParent = mode === 'parent';
    const scopeAttr = mode === 'part'
      ? ('data-qi="' + qi + '" data-pi="' + pi + '"')
      : ('data-qi="' + qi + '"');
    const scopeKey = mode === 'part' ? (qi + '_' + pi) : String(qi);

    if (isParent) {
      const incomplete = item.parts.some(p => p.points === null || p.points === undefined || p.points === '');
      const sumPts = incomplete ? item.points : (item.parts || []).reduce((sum, p) => sum + Number(p.points), 0);
      return '<div class="q-item-body">' +
        '<label class="field-label">大题公共题干 / 背景材料（可留空，也可直接修改）</label>' +
        '<textarea class="q-stem-input" rows="' + (String(item.stem || '').includes('\n') ? 4 : 2) + '" placeholder="此处填写所有小题共用的背景描述或规则…">' + App.esc(item.stem || '') + '</textarea>' +
        renderTablesEditor(item, scopeAttr) +
        renderImagesBar(item, scopeKey) +
        '<div class="q-editor-fields">' +
          '<div class="pts"><label class="field-label">大题总分' + (incomplete ? '（原卷）' : '（小题合计）') + '</label>' +
          '<output class="q-total-points" style="font-weight:800;font-size:16px;color:var(--primary)">' + (Number.isFinite(sumPts) ? App.esc(Number(sumPts.toFixed(8))) : '待填写') + '</output> 分</div>' +
        '</div>' +
      '</div>';
    }

    const types = TYPE_OPTIONS.map(([value, label]) =>
      '<option value="' + value + '"' + (item.type === value ? ' selected' : '') + '>' + label + '</option>').join('');
    const offlineToggle = item.type === 'short'
      ? '<label class="checkbox-line small muted" style="margin-top:8px">' +
          '<input type="checkbox" class="q-offline-chk"' + (item.offlineWork ? ' checked' : '') + '>' +
          '<span>上机实操题（如 Linkboy 作品，学生无需在线填字，交卷不提示未答）</span>' +
        '</label>'
      : '';

    return '<div class="q-item-body">' +
      '<div class="form-row" style="margin-top:8px;margin-bottom:0">' +
        '<div class="form-group" style="margin:0;max-width:180px">' +
          '<label class="field-label">题型</label>' +
          '<select class="q-type" ' + scopeAttr + '>' + types + '</select>' +
        '</div>' +
        '<div class="form-group pts" style="margin:0;max-width:120px">' +
          '<label class="field-label">分值</label>' +
          '<input type="number" class="q-points" min="0" step="any" placeholder="原卷未标分" value="' + App.esc(item.points) + '">' +
          (item.points === null || item.points === undefined ? '<span class="small muted">待手动填写</span>' : '') +
        '</div>' +
      '</div>' +
      '<label class="field-label">' + (mode === 'part' ? '小题题干' : '完整题干') + '</label>' +
      '<textarea class="q-stem-input" rows="' + (String(item.stem || '').includes('\n') ? 4 : 3) + '" placeholder="请输入题干内容…">' + App.esc(item.stem || '') + '</textarea>' +
      renderTablesEditor(item, scopeAttr) +
      renderOptionsEditor(item, scopeAttr) +
      '<div class="q-editor-fields">' +
        '<div><label class="field-label">正确答案 · <span class="muted" style="font-weight:400">' + answerHint(item) + '</span></label>' +
          renderAnswerControl(item) +
        '</div>' +
      '</div>' +
      offlineToggle +
      renderImagesBar(item, scopeKey) +
    '</div>';
  }

  function updateSummary(questions) {
    const total = Number(questions.reduce((sum, q) => sum + (Number(q.points) || 0), 0).toFixed(8));
    const missing = questions.flatMap(q => q.parts?.length ? q.parts : [q]).filter(q => !Number.isFinite(q.points)).length;
    $('question-summary').textContent = questions.length + ' 道大题 · 已标分合计 ' + total + ' 分' + (missing ? ' · ' + missing + ' 道小题/题目待填分' : '');
    document.querySelectorAll('.q-editor').forEach((el, i) => {
      const output = el.querySelector('.q-total-points');
      if (output && questions[i]) output.textContent = Number.isFinite(questions[i].points) ? questions[i].points : '待填写';
    });
  }

  function renderQuestions() {
    const qs = (state.draft && state.draft.questions) || [];
    $('question-list').innerHTML = qs.map((q, i) => {
      const hasParts = Array.isArray(q.parts) && q.parts.length > 0;
      return '<div class="q-editor" data-q-index="' + i + '">' +
        '<div class="q-editor-head">' +
          '<span class="q-no">第 ' + (i + 1) + ' 题</span>' +
          (hasParts
            ? '<span class="badge badge-short">复合大题 · ' + q.parts.length + ' 小题</span>'
            : App.typeBadge(q.type, TYPE_LABELS[q.type])) +
          '<input type="text" class="q-section-input" value="' + App.esc(q.sectionTitle || '') + '" placeholder="章节标题（可选，如：一、单选题）">' +
          '<div class="q-head-actions">' +
            '<button type="button" class="btn btn-sm" data-action="add-part" data-qi="' + i + '">＋ 添加小题</button>' +
            '<button type="button" class="btn btn-sm" data-action="move-q" data-qi="' + i + '" data-dir="-1"' + (i === 0 ? ' disabled' : '') + ' title="上移本题">↑</button>' +
            '<button type="button" class="btn btn-sm" data-action="move-q" data-qi="' + i + '" data-dir="1"' + (i === qs.length - 1 ? ' disabled' : '') + ' title="下移本题">↓</button>' +
            '<button type="button" class="btn btn-sm btn-danger" data-action="del-q" data-qi="' + i + '" data-delete-question="' + i + '">删除本题</button>' +
          '</div>' +
        '</div>' +
        '<div class="q-parent-fields">' + editorFields(q, hasParts ? 'parent' : 'single', i) + '</div>' +
        (hasParts ? q.parts.map((part, j) =>
          '<div class="q-part-editor" data-part-index="' + j + '">' +
            '<div class="q-editor-head">' +
              '<span class="q-no" style="background:#475569">小题 ' + (j + 1) + '</span>' +
              App.typeBadge(part.type, TYPE_LABELS[part.type]) +
              '<div class="q-head-actions">' +
                (q.parts.length === 1
                  ? '<button type="button" class="btn btn-sm" data-action="flatten-part" data-qi="' + i + '">合并为单题</button>'
                  : '') +
                '<button type="button" class="btn btn-sm" data-action="move-part" data-qi="' + i + '" data-pi="' + j + '" data-dir="-1"' + (j === 0 ? ' disabled' : '') + ' title="上移此小题">↑</button>' +
                '<button type="button" class="btn btn-sm" data-action="move-part" data-qi="' + i + '" data-pi="' + j + '" data-dir="1"' + (j === q.parts.length - 1 ? ' disabled' : '') + ' title="下移此小题">↓</button>' +
                '<button type="button" class="btn btn-sm btn-danger" data-action="del-part" data-qi="' + i + '" data-pi="' + j + '">删除此小题</button>' +
              '</div>' +
            '</div>' +
            editorFields(part, 'part', i, j) +
          '</div>'
        ).join('') : '') +
      '</div>';
    }).join('') || '<div class="empty">还没有题目，可上方上传试卷解析，或点击下方「＋ 新增一道题」直接创建</div>';

    updateSummary(qs);
    bindImageInputs();
  }

  function resolveScopeItem(scopeKey) {
    const segs = String(scopeKey || '').split('_');
    const qi = Number(segs[0]);
    const q = state.draft.questions[qi];
    if (!q) return null;
    if (segs.length > 1) {
      const pi = Number(segs[1]);
      return q.parts && q.parts[pi] ? q.parts[pi] : null;
    }
    return q;
  }

  function bindImageInputs() {
    $('question-list').querySelectorAll('.q-image-file').forEach((input) => {
      input.addEventListener('change', async (e) => {
        syncFromDom();
        const scopeKey = input.getAttribute('data-img-scope');
        const target = resolveScopeItem(scopeKey);
        if (!target) return;
        const files = [...e.target.files];
        for (const f of files) {
          if (!f.type.startsWith('image/')) { App.toast(f.name + ' 不是图片，已跳过'); continue; }
          if (f.size > 2 * 1024 * 1024) { App.toast(f.name + ' 超过 2MB，已跳过'); continue; }
          if (!target.images) target.images = [];
          if (target.images.length >= 8) { App.toast('每题最多 8 张图片'); break; }
          try {
            const dataUrl = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => resolve(String(fr.result));
              fr.onerror = () => reject(new Error('读取图片失败'));
              fr.readAsDataURL(f);
            });
            const im = { name: f.name, dataUrl };
            target.images.push(im);
            if (Array.isArray(target.content) && target.content.length) {
              target.content.push({ type: 'image', image: im });
            }
          } catch (err) { App.toast(err.message); }
        }
        e.target.value = '';
        renderQuestions();
      });
    });
  }

  /* ---------------- DOM → 内存同步 ---------------- */

  function collectItemFromDom(containerEl, orig, isParent) {
    const stemEl = containerEl.querySelector('.q-stem-input');
    const stem = stemEl ? stemEl.value : (orig.stem || '');
    const typeEl = containerEl.querySelector('.q-type');
    const type = isParent ? 'short' : (typeEl ? typeEl.value : (orig.type || 'short'));
    const ansEl = containerEl.querySelector('.q-answer');
    const ptsEl = containerEl.querySelector('.q-points');
    const offEl = containerEl.querySelector('.q-offline-chk');

    let options = [];
    if (!isParent) {
      if (type === 'single' || type === 'multiple') {
        const optRows = [...containerEl.querySelectorAll('.q-opt-row')];
        if (optRows.length) {
          options = optRows.map((row, idx) => ({
            key: OPT_KEYS[idx] || 'A',
            text: row.querySelector('.q-opt-text').value.trim()
          }));
        } else {
          options = defaultOptionsFor(type, orig.options);
        }
      } else if (type === 'judge') {
        options = [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }];
      }
    }

    const result = {
      ...orig,
      type,
      stem,
      options,
      answer: isParent ? '' : (ansEl ? ansEl.value.trim() : (orig.answer || '')),
      analysis: '',
      points: isParent ? (orig.points ?? null) : (ptsEl && ptsEl.value !== '' ? Math.max(0, Number(ptsEl.value)) : null),
      images: Array.isArray(orig.images) ? [...orig.images] : []
    };

    if (!isParent && type === 'short' && offEl && offEl.checked) {
      result.offlineWork = true;
    } else {
      delete result.offlineWork;
    }
    if (!isParent && type !== 'short') {
      delete result.manualOnly;
    }

    // 同步可编辑表格与有序 content 块
    if (Array.isArray(orig.content) && orig.content.length) {
      const tblWraps = [...containerEl.querySelectorAll('.q-table-edit-wrap')];
      let tblCursor = 0;
      let textReplaced = false;
      const stemChanged = stem !== (orig.stem || '');
      const nextContent = [];

      for (const block of orig.content) {
        if (!block) continue;
        if (block.type === 'table') {
          const wrap = tblWraps[tblCursor++];
          if (wrap && Array.isArray(block.rows)) {
            const newRows = block.rows.map((row, ri) => row.map((cell, ci) => {
              const inp = wrap.querySelector('[data-cell-r="' + ri + '"][data-cell-c="' + ci + '"]');
              return { ...cell, text: inp ? inp.value : (cell && cell.text) || '' };
            }));
            nextContent.push({ type: 'table', rows: newRows });
          } else {
            nextContent.push(block);
          }
        } else if (block.type === 'text') {
          if (!stemChanged) {
            nextContent.push(block);
          } else if (!textReplaced) {
            textReplaced = true;
            if (stem.trim()) nextContent.push({ type: 'text', text: stem });
          }
        } else if (block.type === 'image') {
          nextContent.push(block);
        }
      }
      if (stemChanged && !textReplaced && stem.trim()) {
        nextContent.unshift({ type: 'text', text: stem });
      }
      result.content = nextContent;
    }

    return result;
  }

  function collectQuestions() {
    const cards = [...$('question-list').querySelectorAll('.q-editor')];
    return cards.map((cardEl, i) => {
      const orig = state.draft.questions[i];
      const hasParts = Array.isArray(orig.parts) && orig.parts.length > 0;
      const secEl = cardEl.querySelector('.q-section-input');
      const result = collectItemFromDom(cardEl.querySelector('.q-parent-fields'), orig, hasParts);
      result.sectionTitle = secEl ? secEl.value.trim() : (orig.sectionTitle || '');
      result.order = i + 1;
      if (hasParts) {
        const partEls = [...cardEl.querySelectorAll('.q-part-editor')];
        result.parts = partEls.map((partEl, j) => {
          const p = collectItemFromDom(partEl, orig.parts[j], false);
          p.no = j + 1;
          p.order = j + 1;
          return p;
        });
        if (result.parts.every(p => Number.isFinite(p.points))) {
          result.points = Number(result.parts.reduce((sum, part) => sum + part.points, 0).toFixed(8));
        }
      } else {
        delete result.parts;
      }
      return result;
    });
  }

  function syncFromDom() {
    const domCount = document.querySelectorAll('.q-editor').length;
    const memCount = (state.draft.questions || []).length;
    if (domCount === memCount) {
      state.draft.questions = collectQuestions();
    }
  }

  /* ---------------- 交互事件代理 ---------------- */

  $('question-list').addEventListener('input', (e) => {
    if (e.target.matches('.q-points')) {
      syncFromDom();
      updateSummary(state.draft.questions);
    }
  });

  $('question-list').addEventListener('change', (e) => {
    if (e.target.matches('.q-type')) {
      syncFromDom();
      const qi = Number(e.target.getAttribute('data-qi'));
      const piAttr = e.target.getAttribute('data-pi');
      const newType = e.target.value;
      const item = piAttr !== null ? state.draft.questions[qi].parts[Number(piAttr)] : state.draft.questions[qi];
      if (!item) return;
      item.type = newType;
      item.options = defaultOptionsFor(newType, item.options);
      if (newType === 'judge' && item.answer !== '对' && item.answer !== '错') item.answer = '';
      if (newType !== 'short') { delete item.offlineWork; delete item.manualOnly; }
      renderQuestions();
    }
  });

  $('question-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const qi = Number(btn.getAttribute('data-qi'));
    const piAttr = btn.getAttribute('data-pi');
    const pi = piAttr !== null ? Number(piAttr) : null;

    if (action === 'del-q') {
      if (!confirm('确定删除第 ' + (qi + 1) + ' 题（含其全部小题）吗？点击下方保存后才写入服务器。')) return;
      syncFromDom();
      state.draft.questions.splice(qi, 1);
      state.draft.questions.forEach((q, idx) => { q.order = idx + 1; });
      renderQuestions();
      return;
    }

    if (action === 'move-q') {
      const dir = Number(btn.getAttribute('data-dir'));
      const targetIdx = qi + dir;
      syncFromDom();
      const qs = state.draft.questions;
      if (targetIdx < 0 || targetIdx >= qs.length) return;
      const tmp = qs[qi]; qs[qi] = qs[targetIdx]; qs[targetIdx] = tmp;
      qs.forEach((q, idx) => { q.order = idx + 1; });
      renderQuestions();
      return;
    }

    if (action === 'add-part') {
      syncFromDom();
      const q = state.draft.questions[qi];
      if (!q) return;
      if (!Array.isArray(q.parts) || !q.parts.length) {
        // 普通单题转为复合大题：原题目内容迁移为小题 1，同时追加小题 2
        const firstPart = {
          id: q.id + '_p1',
          no: 1,
          order: 1,
          type: q.type || 'short',
          stem: q.stem || '',
          options: Array.isArray(q.options) ? JSON.parse(JSON.stringify(q.options)) : [],
          answer: q.answer || '',
          analysis: '',
          points: q.points ?? null,
          images: Array.isArray(q.images) ? [...q.images] : [],
          ...(q.offlineWork ? { offlineWork: true } : {}),
          ...(Array.isArray(q.content) ? { content: JSON.parse(JSON.stringify(q.content)) } : {})
        };
        const secondPart = {
          id: nextId(q.id + '_p'),
          no: 2,
          order: 2,
          type: 'short',
          stem: '',
          options: [],
          answer: '',
          analysis: '',
          points: null,
          images: []
        };
        q.type = 'short';
        q.stem = '';
        q.content = [];
        q.options = [];
        q.answer = '';
        q.images = [];
        delete q.offlineWork;
        q.parts = [firstPart, secondPart];
        q.points = firstPart.points;
      } else {
        const nextNo = q.parts.length + 1;
        q.parts.push({
          id: nextId(q.id + '_p'),
          no: nextNo,
          order: nextNo,
          type: 'short',
          stem: '',
          options: [],
          answer: '',
          analysis: '',
          points: null,
          images: []
        });
        // 新增小题留空等待教师填写，保留当前大题总分。
      }
      renderQuestions();
      return;
    }

    if (action === 'del-part') {
      const q = state.draft.questions[qi];
      if (!q || !Array.isArray(q.parts) || !q.parts[pi]) return;
      if (!confirm('确定删除第 ' + (qi + 1) + ' 题中的「小题 ' + (pi + 1) + '」吗？点击保存后才写入服务器。')) return;
      syncFromDom();
      const curQ = state.draft.questions[qi];
      curQ.parts.splice(pi, 1);
      if (!curQ.parts.length) {
        delete curQ.parts;
        curQ.points = null;
      } else {
        curQ.parts.forEach((p, idx) => { p.no = idx + 1; p.order = idx + 1; });
        curQ.points = curQ.parts.every(p => Number.isFinite(p.points))
          ? Number(curQ.parts.reduce((sum, part) => sum + part.points, 0).toFixed(8)) : null;
      }
      renderQuestions();
      return;
    }

    if (action === 'flatten-part') {
      syncFromDom();
      const q = state.draft.questions[qi];
      if (!q || !Array.isArray(q.parts) || q.parts.length !== 1) return;
      const p = q.parts[0];
      const combinedStem = [q.stem, p.stem].map(s => String(s || '').trim()).filter(Boolean).join('\n');
      const combinedImages = [...(q.images || []), ...(p.images || [])];
      const combinedContent = [...(q.content || []), ...(p.content || [])];
      q.type = p.type;
      q.stem = combinedStem;
      q.options = p.options || [];
      q.answer = p.answer || '';
      q.points = p.points;
      q.images = combinedImages;
      if (combinedContent.length) q.content = combinedContent;
      else delete q.content;
      if (p.offlineWork) q.offlineWork = true;
      else delete q.offlineWork;
      delete q.parts;
      renderQuestions();
      return;
    }

    if (action === 'move-part') {
      const dir = Number(btn.getAttribute('data-dir'));
      syncFromDom();
      const q = state.draft.questions[qi];
      if (!q || !Array.isArray(q.parts)) return;
      const targetIdx = pi + dir;
      if (targetIdx < 0 || targetIdx >= q.parts.length) return;
      const tmp = q.parts[pi]; q.parts[pi] = q.parts[targetIdx]; q.parts[targetIdx] = tmp;
      q.parts.forEach((p, idx) => { p.no = idx + 1; p.order = idx + 1; });
      renderQuestions();
      return;
    }

    if (action === 'add-opt') {
      syncFromDom();
      const item = pi !== null ? state.draft.questions[qi].parts[pi] : state.draft.questions[qi];
      if (!item) return;
      if (!Array.isArray(item.options)) item.options = [];
      if (item.options.length >= 8) return App.toast('最多支持 8 个选项');
      const nextKey = OPT_KEYS[item.options.length] || 'H';
      item.options.push({ key: nextKey, text: '新选项' });
      renderQuestions();
      return;
    }

    if (action === 'del-opt') {
      const oi = Number(btn.getAttribute('data-opt'));
      syncFromDom();
      const item = pi !== null ? state.draft.questions[qi].parts[pi] : state.draft.questions[qi];
      if (!item || !Array.isArray(item.options) || item.options.length <= 2) return;
      item.options.splice(oi, 1);
      item.options.forEach((o, idx) => { o.key = OPT_KEYS[idx] || o.key; });
      renderQuestions();
      return;
    }

    if (action === 'del-table') {
      if (!confirm('确定移除该题目中的这个表格吗？')) return;
      syncFromDom();
      const tblIdx = Number(btn.getAttribute('data-tbl'));
      const item = pi !== null ? state.draft.questions[qi].parts[pi] : state.draft.questions[qi];
      if (!item || !Array.isArray(item.content)) return;
      let cursor = 0;
      item.content = item.content.filter((b) => {
        if (b && b.type === 'table') return (cursor++) !== tblIdx;
        return true;
      });
      renderQuestions();
      return;
    }

    if (action === 'del-img') {
      syncFromDom();
      const scopeKey = btn.getAttribute('data-img-scope');
      const imgIdx = Number(btn.getAttribute('data-img-idx'));
      const target = resolveScopeItem(scopeKey);
      if (!target || !Array.isArray(target.images) || !target.images[imgIdx]) return;
      const removedUrl = target.images[imgIdx].dataUrl;
      target.images.splice(imgIdx, 1);
      if (Array.isArray(target.content)) {
        target.content = target.content.filter(b => !(b && b.type === 'image' && b.image && b.image.dataUrl === removedUrl));
      }
      renderQuestions();
    }
  });

  $('add-question-btn').addEventListener('click', () => {
    syncFromDom();
    if (!Array.isArray(state.draft.questions)) state.draft.questions = [];
    const last = state.draft.questions[state.draft.questions.length - 1];
    const type = last && !last.parts ? last.type : 'single';
    const newNo = state.draft.questions.length + 1;
    state.draft.questions.push({
      id: nextId('q'),
      no: newNo,
      order: newNo,
      sectionTitle: last ? (last.sectionTitle || '') : '',
      type,
      stem: '',
      options: defaultOptionsFor(type),
      answer: '',
      analysis: '',
      points: null,
      images: []
    });
    renderQuestions();
    const cards = $('question-list').querySelectorAll('.q-editor');
    const lastCard = cards[cards.length - 1];
    if (lastCard) {
      lastCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const inp = lastCard.querySelector('.q-stem-input');
      if (inp) inp.focus();
    }
  });

  /* ---------------- 收集与保存 ---------------- */

  function collectDraft() {
    const domCount = document.querySelectorAll('.q-editor').length;
    const memCount = (state.draft.questions || []).length;
    const questions = (domCount === memCount)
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
    syncFromDom();
    const draftPayload = collectDraft();
    if (!draftPayload.questions.length) return App.toast('还没有题目，先解析或新增题目');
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
        body: { name: trimmed, grade, ...draftPayload }
      });
      await saveDraftRequest({ paperName: trimmed });
      renderDraftInfo();
      App.toast((d.updated ? '公共库同名试卷已更新：' : '已存入公共试卷库：') + trimmed + '（全体老师可用）', 4500);
    } catch (e) { App.toast('存入失败：' + e.message, 5000); }
  });

  boot();
})();
