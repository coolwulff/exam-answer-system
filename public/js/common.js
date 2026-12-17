/* 公共工具：请求、提示、转义 */
window.App = (function () {
  let TOKEN_KEY = 'exam_teacher_token';

  /* 不同端使用不同的 sessionStorage 键（教师端 / 管理端互不干扰） */
  function useTokenKey(key) { TOKEN_KEY = String(key || 'exam_teacher_token'); }
  // 教师端 token 同时写 localStorage：试卷编辑子标签页与教师端主标签页共享登录态；
  // 管理端 useTokenKey('exam_admin_token') 仍只走 sessionStorage，行为不变
  const shareAcrossTabs = () => TOKEN_KEY === 'exam_teacher_token';
  function getToken() { return shareAcrossTabs() ? localStorage.getItem(TOKEN_KEY) || '' : sessionStorage.getItem(TOKEN_KEY) || ''; }
  function setToken(t) {
    if (shareAcrossTabs()) localStorage.setItem(TOKEN_KEY, t);
    else sessionStorage.setItem(TOKEN_KEY, t);
  }
  function clearToken() {
    sessionStorage.removeItem(TOKEN_KEY);
    if (shareAcrossTabs()) localStorage.removeItem(TOKEN_KEY);
  }

  async function api(path, options = {}) {
    const opts = { method: options.method || 'GET', headers: { ...(options.headers || {}) } };
    if (options.token !== false && getToken()) opts.headers['Authorization'] = 'Bearer ' + getToken();
    if (options.body !== undefined) {
      if (options.body instanceof FormData) {
        opts.body = options.body;
      } else {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(options.body);
      }
    }
    const res = await fetch(path, opts);
    let data;
    try { data = await res.json(); } catch (e) { data = { ok: false, error: '服务器返回了无法解析的内容' }; }
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || ('请求失败 ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    let el = document.getElementById('app-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'app-toast';
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtDuration(sec) {
    sec = Number(sec) || 0;
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ' 分 ' + String(s).padStart(2, '0') + ' 秒';
  }

  function typeBadge(type, label) {
    const map = { single: '单选题', multiple: '多选题', judge: '判断题', fill: '填空题', short: '简答题' };
    return '<span class="badge badge-' + esc(type) + '">' + esc(label || map[type] || type) + '</span>';
  }

  function renderQuestionContent(q) {
    const imageHtml = (image) => {
      if (!image || !/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(image.dataUrl || '')) return '';
      return '<div class="q-image"><img src="' + esc(image.dataUrl) + '" alt="' + esc(image.name || '题目图片') + '" loading="lazy"></div>';
    };
    const hasContent = Array.isArray(q.content) && q.content.length > 0;
    const blocks = hasContent ? q.content : [{ type: 'text', text: q.stem }];
    const seenImages = new Set();
    let html = blocks.map((block) => {
      if (!block) return '';
      if (block.type === 'text') return '<div class="stem">' + esc(block.text).replace(/\n/g, '<br>') + '</div>';
      if (block.type === 'image') {
        if (block.image) seenImages.add(block.image.dataUrl);
        return imageHtml(block.image);
      }
      if (block.type === 'table') {
        return '<div class="table-scroll"><table class="question-table"><tbody>' +
          (Array.isArray(block.rows) ? block.rows : []).map((row) => '<tr>' +
            (Array.isArray(row) ? row : []).map((cell) => {
              const span = Number(cell && cell.colSpan);
              const colSpan = Number.isInteger(span) && span > 0 && span <= 1000 ? span : 1;
              return '<td colspan="' + colSpan + '">' + esc(cell && cell.text).replace(/\n/g, '<br>') + '</td>';
            }).join('') + '</tr>').join('') + '</tbody></table></div>';
      }
      return '';
    }).join('');
    (q.images || []).forEach((image) => {
      if (image && !seenImages.has(image.dataUrl)) {
        html += imageHtml(image);
        seenImages.add(image.dataUrl);
      }
    });
    return html;
  }

  return { api, toast, esc, renderQuestionContent, fmtTime, fmtDuration, getToken, setToken, clearToken, typeBadge, useTokenKey };
})();
