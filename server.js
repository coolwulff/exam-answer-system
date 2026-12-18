'use strict';
/**
 * 期末答题系统 v3 —— 本地局域网服务器
 * 零第三方依赖，Node.js 内置模块即可运行（需 Node 18+，内置 fetch）。
 *
 *   教师端：http://<本机IP>:9000/teacher
 *   学生端：http://<教师机IP>:9000/student
 *   管理端：http://<本机IP>:9000/admin
 *
 * v2 新增：
 *   1. 数据按教师隔离：试卷 / 草稿 / PIN / 答卷归属教师，换电脑同口令看到同样内容
 *   2. 试卷库：保存 / 命名 / 加载 / 重命名 / 删除 / 另存为
 *   3. PIN 发布：发布生成 4 位 PIN，学生先输 PIN 才能答题，一次机会按 PIN 会话判定
 *   4. AI 批改简答题（兼容 OpenAI Chat Completions 接口，服务端调用）
 *
 * v3 新增：
 *   1. 8 位教师口令固定（data/config.json + FIXED_TEACHERS，重启 / 重新部署都不变）
 *   2. 管理员账户与 /api/admin/*：总览 / 名单库管理 / 年度升级 / 修改密码
 *   3. 学生名单库 data/roster.json：导入 / 增删改查 / 导出，唯一键 = 班级#学号（去前导零）
 *   4. 学生端学号直登：PIN 校验 → 学号查名单 → 直接进入考试；manual=1 为名单外备用通道
 *   5. 年度升级：年级 +1 平移班级、九年级毕业归档，幂等可重复执行
 *   6. 延迟批改：学生端任何响应不再返回分数，成绩只在教师端可见
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { extractParagraphs, extractDocumentBlocks } = require('./lib/docx');
const { parseQuestions, parseDocumentQuestions, answerItems, gradeSubmission, letters, normJudge } = require('./lib/quiz');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ROSTER_FILE = path.join(DATA_DIR, 'roster.json');
const STARTED_AT = new Date().toISOString();
const PORT = Number(process.env.PORT || 9000);
const MAX_BODY = 24 * 1024 * 1024;
const UNASSIGNED_CLASS = '未分班';
const DEFAULT_CLASSES = [
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => '六年级(' + n + ')班'),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => '七年级(' + n + ')班'),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => '八年级(' + n + ')班'),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => '九年级(' + n + ')班')
];

/**
 * v3：8 位教师口令固定表（顺序固定，与 data/config.json 保持一致）。
 * 仅当 config.json 缺失 / 损坏 / 教师数不是 8 时才按此表重建；
 * 正常启动时 config.teachers 已存在且为 8 位 → 永不改写口令（见 ensureTeachers）。
 */
const FIXED_TEACHERS = [
  { id: 'teacher1', name: '谢晓杨', code: '280314' },
  { id: 'teacher2', name: '张颖', code: '305917' },
  { id: 'teacher3', name: '吴俊丽', code: '416208' },
  { id: 'teacher4', name: '陈梦洁', code: '532749' },
  { id: 'teacher5', name: '马杨暘', code: '604183' },
  { id: 'teacher6', name: '王泽恒', code: '718502' },
  { id: 'teacher7', name: '李莹', code: '841936' },
  { id: 'teacher8', name: '陈守萍', code: '957261' }
];

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function defaultStore() {
  return {
    version: 2,
    classes: [...DEFAULT_CLASSES],
    submissions: [],
    teachers: {},
    migratedExamId: null
  };
}

/* ------------------------------ 配置 ------------------------------ */

let config = readJson(CONFIG_FILE, null) || {};
if (!config.teacherCode) config.teacherCode = FIXED_TEACHERS[0].code;
if (!config.ai || typeof config.ai !== 'object') config.ai = { baseURL: '', apiKey: '', model: '' };

/**
 * v3 口令保护（重要约定，勿改）：
 * 只要 config.teachers 已存在且恰好 8 位，就【永不】重新生成口令——
 * 重启、重新部署、覆盖升级都必须保持原有口令不变，口令以 data/config.json 为准。
 * 只有配置缺失 / 损坏 / 教师数不是 8 时，才按上方 FIXED_TEACHERS 固定名单整体重建。
 */
function ensureTeachers() {
  let changed = false;
  if (!Array.isArray(config.teachers) || config.teachers.length !== 8) {
    const old = Array.isArray(config.teachers) ? config.teachers : [];
    config.teachers = FIXED_TEACHERS.map((f) => {
      const prev = old.find((t) => t && t.id === f.id);
      return {
        id: f.id,
        name: f.name,
        code: f.code,
        classes: Array.isArray(prev && prev.classes) ? prev.classes : []
      };
    });
    config.teacherCode = FIXED_TEACHERS[0].code;
    changed = true;
  }
  for (const t of config.teachers) {
    if (!Array.isArray(t.classes)) { t.classes = []; changed = true; }
    if (!t.name) { t.name = '教师' + t.id.replace(/\D/g, ''); changed = true; }
  }
  // 断言（防御性检查）：8 位教师口令必须齐备且互不相同；异常只告警，绝不自动改写口令
  const codes = config.teachers.map((t) => String(t.code || ''));
  if (codes.some((c) => !/^\d{6}$/.test(c)) || new Set(codes).size !== 8) {
    console.error('[配置警告] 教师口令存在缺失或重复，请立即检查 data/config.json！');
  }
  if (!config.ai || typeof config.ai !== 'object') { config.ai = { baseURL: '', apiKey: '', model: '' }; changed = true; }
  if (changed) writeJson(CONFIG_FILE, config);
  writeTeacherCodesFile();
}

function writeTeacherCodesFile() {
  const lines = [
    '期末答题系统 · 8 位教师登录口令',
    '================================',
    '',
    ...config.teachers.map((t) => '  ' + t.name + '：' + t.code),
    '',
    '说明：打开 http://localhost:' + PORT + '/teacher ，输入任意一位教师的口令即可进入。',
    '每位教师进入后请先勾选自己任教的班级；发布试卷生成 PIN 后，学生端只会出现这些班级。',
    '口令保存在 data\\config.json，本文件在服务器启动时自动更新。'
  ];
  try { fs.writeFileSync(path.join(ROOT, '教师口令.txt'), lines.join('\r\n'), 'utf8'); } catch (e) { /* ignore */ }
}

ensureTeachers();

/* ------------------------- v3：管理员账户 ------------------------- */

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/** 启动时确保管理员账户存在；初始密码 admin（只存 sha256，不存明文），请登录后尽快修改 */
function ensureAdmin() {
  let changed = false;
  if (!config.admin || typeof config.admin !== 'object' || !config.admin.passwordHash) {
    config.admin = {
      username: 'admin',
      passwordHash: sha256Hex('admin'),
      createdAt: new Date().toISOString()
    };
    changed = true;
  }
  if (!config.admin.username) { config.admin.username = 'admin'; changed = true; }
  if (changed) writeJson(CONFIG_FILE, config);
}

ensureAdmin();

/* ------------------------- v3：学生名单库 ------------------------- */

let roster = readJson(ROSTER_FILE, null);

/** 学年推算：8-12 月 = 当年，1-7 月 = 上一年（例如 2026-12 → 2026 学年） */
function calcAcademicYear(d = new Date()) {
  const y = d.getFullYear();
  return d.getMonth() + 1 >= 8 ? y : y - 1;
}

/** 班级名规范化：三年级2班 → 三年级(2)班；其余 trim 后原样返回 */
function normalizeClassName(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  const m = /^([一二三四五六七八九十]+年级)(\d+)班$/.exec(s);
  return m ? m[1] + '(' + m[2] + ')班' : s;
}

const CN_GRADE_DIGITS = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const GRADE_TO_CN = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '七', 8: '八', 9: '九' };

function cnGradeToNum(word) {
  const s = String(word || '').trim();
  if (CN_GRADE_DIGITS[s]) return CN_GRADE_DIGITS[s];
  if (s === '十') return 10;
  let m = /^十([一二三四五六七八九])$/.exec(s);
  if (m) return 10 + CN_GRADE_DIGITS[m[1]];
  m = /^([一二三四五六七八九])十([一二三四五六七八九])$/.exec(s);
  if (m) return CN_GRADE_DIGITS[m[1]] * 10 + CN_GRADE_DIGITS[m[2]];
  m = /^([一二三四五六七八九])十$/.exec(s);
  if (m) return CN_GRADE_DIGITS[m[1]] * 10;
  return null;
}

/** 从班级名提取年级数字：八年级(3)班 → 8；解析不了返回 null */
function gradeFromClassName(className) {
  const m = /^([一二三四五六七八九十]+)年级/.exec(String(className || '').trim());
  return m ? cnGradeToNum(m[1]) : null;
}

/** 名单唯一键：班级#学号（学号去前导零，01 与 1 视为同一人） */
function uidOf(className, studentId) {
  return String(className || '').trim() + '#' + normalizeStudentId(studentId);
}

function saveRoster() { writeJson(ROSTER_FILE, roster); }

/** 新建名单学生：年级由班级名推算，入学年份按「一年级入学」口径推算（仅供参考展示） */
function makeRosterStudent(className, name, studentId) {
  const grade = gradeFromClassName(className);
  return {
    uid: uidOf(className, studentId),
    studentId: String(studentId || '').trim(),
    name: String(name || '').trim(),
    className,
    grade,
    enrollmentYear: grade ? roster.academicYear - (grade - 1) : null,
    active: true,
    graduatedYear: null
  };
}

function findRosterByUid(uid) {
  return roster.students.find((s) => s.uid === uid) || null;
}

/** 启动时确保名单库存在；缺失则按当前日期推算学年并建空库 */
function ensureRoster() {
  let changed = false;
  if (!roster || typeof roster !== 'object' || Array.isArray(roster)) {
    roster = { version: 1, academicYear: calcAcademicYear(), updatedAt: null, students: [] };
    changed = true;
  }
  if (!Number.isInteger(roster.academicYear)) { roster.academicYear = calcAcademicYear(); changed = true; }
  if (!Array.isArray(roster.students)) { roster.students = []; changed = true; }
  for (const s of roster.students) {
    if (!s.uid) { s.uid = uidOf(s.className, s.studentId); changed = true; }
    if (typeof s.active !== 'boolean') { s.active = s.active !== false; changed = true; }
    if (!('grade' in s)) { s.grade = gradeFromClassName(s.className); changed = true; }
    if (!('graduatedYear' in s)) { s.graduatedYear = null; changed = true; }
  }
  if (changed) { roster.updatedAt = new Date().toISOString(); saveRoster(); }
}

ensureRoster();

/* ------------------------------ 数据加载与迁移 ------------------------------ */

let store = readJson(STORE_FILE, null);

function teacherBucket(id) {
  if (!store.teachers[id]) store.teachers[id] = { papers: [], draft: null, activePin: null };
  const b = store.teachers[id];
  if (!Array.isArray(b.papers)) b.papers = [];
  if (b.draft === undefined) b.draft = null;
  if (b.activePin === undefined) b.activePin = null;
  return b;
}

function saveStore() { writeJson(STORE_FILE, store); }

/** v3.1：公共试卷库（全体教师共用）。grade 为年级筛选标签（'六'/'七'/…或 '' 不限） */
function ensureSharedPapers() {
  if (!Array.isArray(store.sharedPapers)) { store.sharedPapers = []; return true; }
  return false;
}

/** v1 → v2 迁移：全局试卷归教师 1，旧答卷按班级推断归属；幂等，可反复执行 */
function migrateStore() {
  let changed = false;
  if (!store || typeof store !== 'object' || Array.isArray(store)) { store = defaultStore(); changed = true; }
  if (!Array.isArray(store.classes) || !store.classes.length) { store.classes = [...DEFAULT_CLASSES]; changed = true; }
  if (!Array.isArray(store.submissions)) { store.submissions = []; changed = true; }
  if (!store.teachers || typeof store.teachers !== 'object') { store.teachers = {}; changed = true; }
  if (ensureSharedPapers()) changed = true;
  for (const t of config.teachers) teacherBucket(t.id);

  if (store.version !== 2) {
    // 首次迁移前备份原始文件
    if (fs.existsSync(STORE_FILE) && !fs.existsSync(STORE_FILE.replace(/\.json$/, '.v1.backup.json'))) {
      try { fs.copyFileSync(STORE_FILE, STORE_FILE.replace(/\.json$/, '.v1.backup.json')); } catch (e) { /* ignore */ }
    }
    const oldExam = store.exam;
    // 全局试卷 → 教师 1 的试卷库（migratedExamId 做幂等标记，防止重启后重复迁移）
    if (oldExam && Array.isArray(oldExam.questions) && oldExam.questions.length && store.migratedExamId !== oldExam.id) {
      const first = config.teachers[0];
      const b = teacherBucket(first.id);
      b.papers.push({
        id: 'paper-' + Date.now(),
        name: '迁移的试卷',
        title: oldExam.title || '期末考试答题',
        fileName: oldExam.fileName || '',
        questions: JSON.parse(JSON.stringify(oldExam.questions)),
        settings: Object.assign({ showScoreToStudent: false }, oldExam.settings || {}),
        createdAt: oldExam.publishedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        migrated: true
      });
      store.migratedExamId = oldExam.id;
      changed = true;
    }
    // 旧答卷：补快照（用旧全局试卷），按班级推断归属；推不出的标「未分班」，所有教师可见
    for (const s of store.submissions) {
      if (!s.questions || !s.questions.length) {
        s.questions = oldExam ? JSON.parse(JSON.stringify(oldExam.questions || [])) : [];
        s.examTitle = s.examTitle || (oldExam && oldExam.title) || '';
      }
      if (!s.className) s.className = UNASSIGNED_CLASS;
      if (!s.teacherId) {
        const owner = config.teachers.find((t) => (t.classes || []).includes(s.className));
        if (owner) s.teacherId = owner.id;
        else s.className = UNASSIGNED_CLASS;
      }
      changed = true;
    }
    delete store.exam;
    store.version = 2;
    changed = true;
  }
  if (changed) saveStore();
}

migrateStore();

const sessions = new Map(); // token -> { createdAt, role: 'teacher'|'admin', teacherId?, username? }

/* ------------------------------ HTTP 工具 ------------------------------ */

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extra
  });
  res.end(buf);
}

function json(res, status, obj) { send(res, status, obj); }
function ok(res, data) { json(res, 200, { ok: true, ...(data || {}) }); }
function fail(res, status, msg) { json(res, status, { ok: false, error: msg }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('上传内容过大（上限 24 MB）'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req);
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new Error('请求不是合法的 JSON');
  }
}

function parseMultipart(buf, boundary) {
  const parts = {};
  const first = Buffer.from('--' + boundary);
  const nextMark = Buffer.from('\r\n--' + boundary);
  let pos = buf.indexOf(first);
  while (pos >= 0) {
    let start = pos + first.length;
    if (buf.slice(start, start + 2).toString() === '--') break;
    if (buf.slice(start, start + 2).toString() === '\r\n') start += 2;
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd < 0) break;
    const header = buf.slice(start, headerEnd).toString('utf8');
    const cd = /Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i.exec(header);
    const dataStart = headerEnd + 4;
    const next = buf.indexOf(nextMark, dataStart);
    if (next < 0) break;
    if (cd) parts[cd[1]] = { filename: cd[2] || '', data: buf.slice(dataStart, next), contentType: /Content-Type:\s*([^\r\n]+)/i.exec(header)?.[1] || '' };
    pos = next + 2;
  }
  return parts;
}

function lanAddresses() {
  const list = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const it of ifs[name] || []) {
      if (it.family === 'IPv4' && !it.internal) list.push({ name, address: it.address });
    }
  }
  return list;
}

/* ------------------------------ 鉴权 ------------------------------ */

function teacherFromReq(req) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const session = token ? sessions.get(token) : null;
  if (!session) return null;
  return config.teachers.find((t) => t.id === session.teacherId) || null;
}

function requireTeacher(req, res) {
  const teacher = teacherFromReq(req);
  if (!teacher) {
    fail(res, 401, '请先输入教师端口令登录');
    return null;
  }
  return teacher;
}

function teacherView(t) {
  return { id: t.id, name: t.name, code: t.code, classes: [...(t.classes || [])] };
}

/** 管理员鉴权：无 token → 401；教师 token 访问管理接口 → 403 */
function requireAdmin(req, res) {
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const session = token ? sessions.get(token) : null;
  if (!session) {
    fail(res, 401, '请先登录管理员账户');
    return null;
  }
  if (session.role !== 'admin') {
    fail(res, 403, '需要管理员权限，教师口令无法访问管理接口');
    return null;
  }
  return session;
}

/** 题目附图：只允许内嵌图片，单张约 2MB 以内，每题最多 8 张 */
function cleanImages(images) {
  if (!Array.isArray(images)) return [];
  return images.slice(0, 8).filter((im) =>
    im && typeof im.dataUrl === 'string' &&
    /^data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/.test(im.dataUrl) &&
    im.dataUrl.length <= 3 * 1024 * 1024
  ).map((im) => ({ name: String(im.name || '').slice(0, 120), dataUrl: im.dataUrl }));
}

function cleanContentBlocks(content) {
  if (!Array.isArray(content)) return undefined;
  const out = [];
  for (const b of content.slice(0, 60)) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') {
      const text = String(b.text || '');
      if (text) out.push({ type: 'text', text: text.slice(0, 8000) });
    } else if (b.type === 'image') {
      const imgs = cleanImages(b.image ? [b.image] : []);
      if (imgs.length) out.push({ type: 'image', image: imgs[0] });
    } else if (b.type === 'table' && Array.isArray(b.rows)) {
      const rows = b.rows.slice(0, 24).filter(Array.isArray).map((row) =>
        row.slice(0, 16).map((cell) => {
          const span = Number(cell && cell.colSpan);
          return {
            text: String((cell && cell.text) || '').slice(0, 1000),
            colSpan: Number.isInteger(span) && span > 0 && span <= 32 ? span : 1
          };
        })
      );
      if (rows.length) out.push({ type: 'table', rows });
    }
  }
  return out;
}

function cleanOptions(options, type) {
  const VALID_KEYS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  if (type === 'judge') {
    if (!Array.isArray(options) || options.length < 2) {
      return [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }];
    }
  }
  if (type !== 'single' && type !== 'multiple' && type !== 'judge') return [];
  if (!Array.isArray(options)) return [];
  const used = new Set();
  return options.slice(0, 8).map((o, idx) => {
    const rawKey = String((o && o.key) || '').trim().toUpperCase().slice(0, 1);
    const key = (/^[A-H]$/.test(rawKey) && !used.has(rawKey))
      ? rawKey
      : (VALID_KEYS.find((k) => !used.has(k)) || VALID_KEYS[idx] || 'A');
    used.add(key);
    return { key, text: String((o && o.text) || '').trim().slice(0, 1000) };
  }).filter((o) => o.text);
}

function cleanSingleItem(raw, fallbackId, order) {
  const VALID_TYPES = ['single', 'multiple', 'judge', 'fill', 'short'];
  const type = VALID_TYPES.includes(raw.type) ? raw.type : 'short';
  const item = {
    ...raw,
    id: String(raw.id || fallbackId),
    type,
    order,
    stem: String(raw.stem || ''),
    options: cleanOptions(raw.options, type),
    answer: type === 'single' || type === 'multiple'
      ? letters(raw.answer)
      : type === 'judge'
        ? (normJudge(raw.answer) || '')
        : String(raw.answer || '').trim(),
    analysis: '',
    points: raw.points === null || raw.points === undefined || raw.points === ''
      ? null : Math.max(0, Number(raw.points) || 0),
    images: cleanImages(raw.images)
  };
  if (type !== 'short') {
    delete item.manualOnly;
    delete item.offlineWork;
  } else {
    if (raw.offlineWork) item.offlineWork = true;
    else delete item.offlineWork;
  }
  if (Array.isArray(raw.content)) item.content = cleanContentBlocks(raw.content);
  return item;
}

/** 清洗一组题目（试卷库 / 草稿 / 发布快照共用，兼容普通题与带 parts 的复杂大题） */
function cleanQuestions(questions) {
  if (!Array.isArray(questions)) return [];
  return questions.map((q, i) => {
    const id = String(q.id || 'q' + (q.no || i + 1) + '_' + i);
    const cleaned = cleanSingleItem(q, id, i + 1);
    if (Array.isArray(q.parts) && q.parts.length) {
      cleaned.parts = q.parts.map((p, j) => {
        const part = cleanSingleItem(p, id + '_p' + (j + 1), j + 1);
        part.no = j + 1;
        return part;
      });
      if (cleaned.parts.every(p => Number.isFinite(p.points))) {
        cleaned.points = Number(cleaned.parts.reduce((sum, p) => sum + p.points, 0).toFixed(8));
      }
      cleaned.options = [];
      cleaned.answer = '';
    } else {
      delete cleaned.parts;
    }
    return cleaned;
  });
}

/** 在所有教师里查找试卷（用于跨教师访问时给出明确的 403） */
function findPaperGlobal(id) {
  for (const tid of Object.keys(store.teachers)) {
    const p = (store.teachers[tid].papers || []).find((x) => x.id === id);
    if (p) return { paper: p, owner: tid };
  }
  return null;
}

function paperFullScore(paper) {
  return (paper.questions || []).reduce((sum, q) => sum + (Number(q.points) || 0), 0);
}

function paperView(p) {
  return {
    id: p.id,
    name: p.name,
    title: p.title || '',
    fileName: p.fileName || '',
    grade: p.grade || '',
    owner: p.owner || '',
    ownerName: p.ownerName || '',
    questionCount: (p.questions || []).length,
    fullScore: paperFullScore(p),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    migrated: !!p.migrated
  };
}

/* ------------------------------ 业务：答卷与归属 ------------------------------ */

/** 学号比较时去掉前导零：01 与 1 视为同一学号 */
function normalizeStudentId(v) {
  return String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=\d)/, '');
}

function submissionKey(className, name, studentId) {
  return JSON.stringify([
    String(className || UNASSIGNED_CLASS).trim(),
    String(name || '').trim(),
    normalizeStudentId(studentId)
  ]);
}

/** 答卷可见性：
 *  · 未分班（迁移旧数据，无法推断归属）→ 所有教师可见
 *  · 有 teacherId → 只有归属教师可见（强制隔离）
 *  · 无 teacherId 的旧数据 → 按任教班级判断（v1 兼容） */
function canAccess(sub, teacher) {
  if ((sub.className || UNASSIGNED_CLASS) === UNASSIGNED_CLASS) return true;
  if (sub.teacherId) return sub.teacherId === teacher.id;
  return (teacher.classes || []).includes(sub.className);
}

/** 同一 PIN 会话内，班级+姓名+学号 相同即视为重复（学号忽略前导零） */
function findSessionSubmission(sessionId, className, name, studentId) {
  const key = submissionKey(className, name, studentId);
  return store.submissions.find((s) =>
    s.sessionId === sessionId && submissionKey(s.className, s.name, s.studentId) === key) || null;
}

function findSubmissionById(id) {
  return store.submissions.find((s) => s.id === id) || null;
}

/** 按班级查看成绩时，用名单库补齐未参加考试的学生；已提交记录原样保留 */
function bucketForAbsence(teacherId) { return teacherBucket(teacherId); }
function classRosterView(teacher, classFilter, sessionFilter) {
  const cls = String(classFilter || '').trim();
  if (!cls || cls === '__all__' || cls === UNASSIGNED_CLASS) return [];
  if (!(teacher.classes || []).includes(cls)) return [];

  const explicitSession = sessionFilter && sessionFilter !== '__all__' ? String(sessionFilter).trim() : '';
  const activeSession = (bucketForAbsence(teacher.id).activePin || {}).sessionId || '';
  const sessionId = explicitSession || activeSession;
  const submitted = new Set();
  for (const s of store.submissions) {
    if ((s.className || UNASSIGNED_CLASS) !== cls || !canAccess(s, teacher)) continue;
    if (sessionId && s.sessionId !== sessionId) continue;
    submitted.add(submissionKey(s.className, s.name, s.studentId));
  }
  return roster.students
    .filter((s) => s.active && s.className === cls)
    .filter((s) => !submitted.has(submissionKey(s.className, s.name, s.studentId)))
    .map((s) => ({
      absent: true,
      uid: s.uid,
      className: s.className,
      studentId: s.studentId,
      name: s.name,
      seat: ''
    }))
    .sort((a, b) => normalizeStudentId(a.studentId).localeCompare(normalizeStudentId(b.studentId), 'zh-CN', { numeric: true }));
}

/** 主观题（需要人工/AI 给分）：简答题 + 无标准答案的填空题 + 标记 manualOnly 的题 */
function isManualQuestion(q) {
  return !!(q && q.manualOnly) || q.type === 'short' || (q.type === 'fill' && !String(q.answer || '').trim());
}

function resultsView(teacher, classFilter, sessionFilter) {
  return store.submissions
    .filter((s) => canAccess(s, teacher))
    .filter((s) => !classFilter || classFilter === '__all__' || (s.className || UNASSIGNED_CLASS) === classFilter)
    .filter((s) => !sessionFilter || sessionFilter === '__all__' || s.sessionId === sessionFilter)
    .map((s) => ({
      id: s.id,
      name: s.name,
      studentId: s.studentId,
      studentUid: s.studentUid || null,
      className: s.className || UNASSIGNED_CLASS,
      seat: s.seat,
      submittedAt: s.submittedAt,
      elapsedSec: s.elapsedSec,
      score: s.score,
      fullScore: s.fullScore,
      needManual: s.needManual,
      examId: s.examId || '',
      examTitle: s.examTitle || '',
      paperId: s.paperId || '',
      paperName: s.paperName || '',
      sessionId: s.sessionId || '',
      pin: s.pin || '',
      questions: s.questions || [],
      answers: s.answers,
      scores: s.scores,
      manualScores: s.manualScores || {},
      aiScores: s.aiScores || {},
      scoreSource: s.scoreSource || {}
    }))
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
}

/* ------------------------------ 业务：PIN 会话 ------------------------------ */

function generatePin(used) {
  let pin;
  do { pin = String(Math.floor(1000 + Math.random() * 9000)); } while (used.has(pin));
  return pin;
}

/** 发布：为教师创建考试会话（同一时刻每位教师最多一个有效 PIN） */
function publishPin(teacher, paper) {
  const b = teacherBucket(teacher.id);
  const used = new Set();
  for (const id of Object.keys(store.teachers)) {
    const ap = store.teachers[id].activePin;
    if (ap && ap.active && ap.pin) used.add(ap.pin);
  }
  const session = {
    pin: generatePin(used),
    sessionId: 'sess-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
    teacherId: teacher.id,
    paperId: paper.id,
    paperName: paper.name,
    title: paper.title || paper.name,
    settings: JSON.parse(JSON.stringify(paper.settings || { showScoreToStudent: false })),
    questions: cleanQuestions(paper.questions),
    publishedAt: new Date().toISOString(),
    active: true
  };
  b.activePin = session;
  saveStore();
  return session;
}

function sessionView(s) {
  return {
    pin: s.pin,
    sessionId: s.sessionId,
    paperId: s.paperId,
    paperName: s.paperName,
    title: s.title,
    publishedAt: s.publishedAt,
    active: !!s.active,
    settings: s.settings || {},
    questionCount: (s.questions || []).length,
    fullScore: answerItems(s.questions || []).reduce((a, q) => a + (Number(q.points) || 0), 0)
  };
}

function findActivePin(pin) {
  const p = String(pin || '').trim();
  for (const id of Object.keys(store.teachers)) {
    const ap = store.teachers[id].activePin;
    if (ap && ap.active && ap.pin === p) return ap;
  }
  return null;
}

function sessionTeacher(session) {
  return config.teachers.find((t) => t.id === session.teacherId) || null;
}

/** 该教师的任教班级是否全部在名单库中有在读学生（决定学生端是否启用学号直登）；班级为空时 false */
function rosterModeFor(teacher) {
  const classes = (teacher && teacher.classes) || [];
  if (!classes.length) return false;
  return classes.every((c) => roster.students.some((s) => s.active && s.className === c));
}

/**
 * 名单模式解析：在该教师任教班级的在读学生中，按学号（去前导零）匹配。
 * 返回 { ok:true, student } | { ok:false, status, msg } | { ok:false, needClass:true, classes }
 */
function resolveRosterStudent(teacher, studentId, className) {
  const nid = normalizeStudentId(studentId);
  if (!nid) return { ok: false, status: 400, msg: '请填写学号' };
  const allowed = (teacher && teacher.classes) || [];
  if (className && !allowed.includes(className)) {
    return { ok: false, status: 403, msg: '所选班级不在本场考试的班级中，请重新选择或联系教师' };
  }
  const pool = roster.students.filter((s) =>
    s.active &&
    allowed.includes(s.className) &&
    (!className || s.className === className) &&
    normalizeStudentId(s.studentId) === nid);
  if (!pool.length) {
    return { ok: false, status: 404, msg: '学号不在本场考试的名单中，请核对后重试或联系教师' };
  }
  if (!className) {
    const classes = allowed.filter((c) => pool.some((s) => s.className === c));
    if (classes.length > 1) return { ok: false, needClass: true, classes };
  }
  return { ok: true, student: pool[0] };
}

/* PIN 防爆破：同一 IP 连续错 10 次锁定 60 秒（成功即清零） */
const pinAttempts = new Map(); // ip -> { fails, lockedUntil }

function pinThrottle(ip) {
  const rec = pinAttempts.get(ip);
  if (rec && rec.lockedUntil && Date.now() < rec.lockedUntil) {
    return { ok: false, retryAfter: Math.ceil((rec.lockedUntil - Date.now()) / 1000) };
  }
  return { ok: true };
}

function pinRecordFail(ip) {
  const rec = pinAttempts.get(ip) || { fails: 0, lockedUntil: 0 };
  rec.fails++;
  if (rec.fails >= 10) { rec.lockedUntil = Date.now() + 60 * 1000; rec.fails = 0; }
  pinAttempts.set(ip, rec);
}

function pinRecordSuccess(ip) { pinAttempts.delete(ip); }

function studentContentView(content) {
  if (!Array.isArray(content)) return [];
  return content.map((b) => {
    if (b.type === 'text') return { type: 'text', text: String(b.text || '') };
    if (b.type === 'image') return { type: 'image', image: b.image ? { name: b.image.name || '', dataUrl: b.image.dataUrl || '' } : null };
    if (b.type === 'table') return { type: 'table', rows: (b.rows || []).map(row => row.map(c => ({ text: c.text || '', colSpan: c.colSpan || 1 }))) };
    return null;
  }).filter(Boolean);
}

function studentQuestionView(q) {
  const TYPE_MAP = { single: '单选题', multiple: '多选题', judge: '判断题', fill: '填空题', short: '简答题' };
  const hasParts = Array.isArray(q.parts) && q.parts.length > 0;
  const view = {
    id: q.id,
    no: q.no,
    order: q.order,
    type: q.type,
    typeLabel: TYPE_MAP[q.type] || q.type,
    stem: q.stem || '',
    options: Array.isArray(q.options) ? q.options.map((o) => ({ key: o.key, text: o.text })) : [],
    points: hasParts ? Number(q.parts.reduce((sum, p) => sum + (Number(p.points) || 0), 0).toFixed(8)) : q.points,
    images: (q.images || []).map((im) => ({ name: im.name || '', dataUrl: im.dataUrl || '' }))
  };
  if (q.sectionTitle) view.sectionTitle = String(q.sectionTitle);
  if (q.offlineWork) view.offlineWork = true;
  if (Array.isArray(q.content) && q.content.length) view.content = studentContentView(q.content);
  if (hasParts) view.parts = q.parts.map(studentQuestionView);
  return view;
}

function studentExamView(session, className, name, studentId) {
  const mine = findSessionSubmission(session.sessionId, className, name, studentId);
  return {
    sessionId: session.sessionId,
    title: session.title,
    paperName: session.paperName,
    published: !!session.active,
    settings: session.settings || {},
    submitted: !!mine,
    submittedAt: mine ? mine.submittedAt : null,
    // v3 延迟批改：学生端永不返回成绩（submittedScore 已移除，showScoreToStudent 字段保留但不再读取）
    questions: (session.questions || []).map(studentQuestionView)
  };
}

/* ---------------- 业务：AI 解析试卷（本地解析失败时兜底） ---------------- */

const AI_PARSE_PROMPT_MAX = 80000;

function buildParseMessages(text) {
  const user = [
    '请从下面的试卷文本中提取全部题目，严格按原文内容，不要自己编造或改写题干、选项和答案。',
    '对每道题输出：no（卷面题号数字）、type（single=单选 / multiple=多选 / judge=判断 / fill=填空 / short=简答）、stem（题干，去掉答案括号本身）、options（选择题/判断题的选项数组 [{"key":"A","text":"选项内容"}]，判断题可用 [{"key":"A","text":"正确"},{"key":"B","text":"错误"}]，填空和简答给空数组）、answer（客观题给标准答案如 C / ABC / 对 / 错，填空多个空用英文分号 ; 分隔；主观题或原文没有答案给空字符串）。只抽取题目，不输出或估计分值。',
    '只输出一个 JSON 对象，格式：{"questions":[...]}，不要输出任何其他文字。',
    '',
    '试卷文本：',
    String(text || '').slice(0, AI_PARSE_PROMPT_MAX)
  ].join('\n');
  return [
    { role: 'system', content: '你是专业的试卷数字化助手，从试卷文本中抽取结构化题目，只输出 JSON。' },
    { role: 'user', content: user }
  ];
}

/** AI 返回的题目数组 → 服务端标准题目结构（非法项跳过） */
function parseAiQuestions(content, sourceText) {
  let raw = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const m = raw.match(/\{[\s\S]*\}/);
  let list;
  try {
    const obj = m ? JSON.parse(m[0]) : JSON.parse(raw);
    list = Array.isArray(obj) ? obj : (Array.isArray(obj.questions) ? obj.questions : null);
  } catch (e) {
    throw new Error('AI 返回的 JSON 无法解析');
  }
  if (!list || !list.length) throw new Error('AI 没有提取到题目');
  const out = [];
  const sourceQuestions = parseQuestions(String(sourceText || '').split(/\r?\n/));
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const stem = String(item.stem || item.title || '').trim();
    if (!stem) continue;
    const options = Array.isArray(item.options)
      ? item.options.filter((o) => o && typeof o === 'object').slice(0, 8)
        .map((o) => ({ key: String(o.key || '').trim().toUpperCase().slice(0, 1), text: String(o.text || '').trim() }))
        .filter((o) => o.key && /^[A-H]$/.test(o.key) && o.text)
      : [];
    let answer = item.answer === undefined || item.answer === null ? '' : String(item.answer).trim();
    let type = String(item.type || '').trim();
    const VALID = ['single', 'multiple', 'judge', 'fill', 'short'];
    if (!VALID.includes(type)) {
      // 按内容推断题型（与本地解析同口径）
      if (options.length >= 2) type = letters(answer).length > 1 ? 'multiple' : 'single';
      else if (answer && (normJudge(answer) || /判断|是非/.test(stem))) type = 'judge';
      else if (answer) type = 'fill';
      else type = 'short';
    }
    if (type === 'judge') {
      answer = normJudge(answer) || '';
      if (options.length === 0) options.push({ key: 'A', text: '正确' }, { key: 'B', text: '错误' });
    } else if (type === 'single' || type === 'multiple') {
      answer = letters(answer);
      if (options.length < 2) continue;
    }
    // AI 只识别题目内容，分值由本地规则从原文按题号匹配，忽略 AI 返回的 points。
    const no = Number(item.no) || out.length + 1;
    const sameNo = sourceQuestions.filter(q => q.no === no);
    const sameType = sameNo.filter(q => q.type === type);
    const selected = sameType.length ? sameType : sameNo;
    const points = selected.length === 1 ? selected[0].points : null;
    out.push({
      id: 'q' + (out.length + 1) + '_' + out.length,
      no: Number(item.no) || out.length + 1,
      type,
      stem,
      options,
      answer,
      analysis: '',
      points
    });
  }
  if (!out.length) throw new Error('AI 返回的题目都缺少有效题干');
  return out.map((q, i) => ({ ...q, order: i + 1 }));
}

/** 本地解析失败时的 AI 兜底入口（整卷解析耗时更长，超时放宽到 90 秒） */
async function aiParseText(text) {
  const content = await callChatAI(buildParseMessages(text), 90000);
  return parseAiQuestions(content, text);
}

function parseDocText(buf, filename) {
  const ext = path.extname(filename || '').toLowerCase();
  if (ext === '.docx') return extractParagraphs(buf).join('\n');
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

/* ------------------------------ 业务：AI 批改 ------------------------------ */

function aiCfg() {
  const a = config.ai || {};
  return { baseURL: String(a.baseURL || '').trim(), apiKey: String(a.apiKey || ''), model: String(a.model || '').trim() };
}

function aiConfigured() {
  const a = aiCfg();
  return !!(a.baseURL && a.apiKey && a.model);
}

/** 兼容 OpenAI Chat Completions 的调用：默认 20 秒超时（整卷 AI 解析用更长超时），失败重试 1 次；日志不打印 key */
async function callChatAI(messages, timeoutMs = 20000, maxAttempts = 2) {
  const a = aiCfg();
  if (!a.baseURL || !a.apiKey || !a.model) {
    throw Object.assign(new Error('尚未配置 AI 接口，请先在教师端「AI 批改设置」填写'), { status: 400 });
  }
  const url = a.baseURL.replace(/\/+$/, '') + '/chat/completions';
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + a.apiKey },
        body: JSON.stringify({ model: a.model, temperature: 0, messages }),
        signal: ctrl.signal
      });
      if (!res.ok) throw new Error('AI 服务返回状态 ' + res.status);
      const data = await res.json().catch(() => null);
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (typeof content !== 'string' || !content.trim()) throw new Error('AI 返回内容为空');
      return content;
    } catch (e) {
      lastErr = e;
      console.error('[AI] 调用失败（第 ' + (attempt + 1) + ' 次）：' + (e.name === 'AbortError' ? '超时（' + Math.round(timeoutMs / 1000) + ' 秒）' : e.message));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('AI 调用失败');
}

function buildAiMessages(q, studentAnswer) {
  const user = [
    '题目：' + (q.stem || ''),
    String(q.answer || '').trim() ? ('参考答案：' + q.answer) : '（无标准答案，按答案合理程度给分）',
    '满分：' + q.points,
    '学生答案：' + ((studentAnswer === undefined || studentAnswer === null || String(studentAnswer).trim() === '') ? '（未作答）' : studentAnswer),
    '请严格只返回一个 JSON 对象，格式：{"score": 数字, "maxScore": ' + q.points + ', "reason": "简短理由"}，不要输出任何其他文字。'
  ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: '你是一位严谨的阅卷老师，根据题目和参考答案给学生答案打分。只输出 JSON，不输出其他内容。' },
    { role: 'user', content: user }
  ];
}

function parseAiVerdict(content, maxPoints) {
  let text = String(content).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('AI 未返回 JSON');
  let obj;
  try { obj = JSON.parse(m[0]); } catch (e) { throw new Error('AI 返回的 JSON 无法解析'); }
  const score = Number(obj.score);
  if (!isFinite(score) || score < 0) throw new Error('AI 分数非法');
  return {
    score: Math.min(score, Number(maxPoints) || 0),
    reason: String(obj.reason || '').slice(0, 200)
  };
}

/** 教师手动给过分的主观题，AI 不覆盖（手动优先） */
function aiShouldGrade(q, sub) {
  const src = sub.scoreSource && sub.scoreSource[q.id];
  const mv = sub.manualScores ? sub.manualScores[q.id] : undefined;
  if (src === 'manual' && mv !== null && mv !== undefined && mv !== '') return false;
  return true;
}

/** 对一份答卷执行 AI 批改（只处理简答题等主观题；线下实操题如 Linkboy 跳过留给教师手工打分） */
async function aiGradeSubmission(sub) {
  const questions = answerItems((sub.questions && sub.questions.length) ? sub.questions : []);
  const manual = questions.filter((q) => isManualQuestion(q) && !q.offlineWork);
  const targets = manual.filter((q) => aiShouldGrade(q, sub));
  const result = { graded: 0, skipped: manual.length - targets.length, failed: 0, errors: [] };
  for (const q of targets) {
    try {
      const questionForGrading = { ...q, stem: q.stem || (q.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n') };
      const content = await callChatAI(buildAiMessages(questionForGrading, sub.answers ? sub.answers[q.id] : ''));
      const v = parseAiVerdict(content, q.points);
      sub.manualScores = sub.manualScores || {};
      sub.aiScores = sub.aiScores || {};
      sub.scoreSource = sub.scoreSource || {};
      sub.manualScores[q.id] = v.score;
      sub.aiScores[q.id] = { score: v.score, reason: v.reason, model: aiCfg().model, at: new Date().toISOString() };
      sub.scoreSource[q.id] = 'ai';
      result.graded++;
    } catch (e) {
      result.failed++;
      result.errors.push('第 ' + (q.order || q.no) + ' 题：' + e.message);
    }
  }
  if (targets.length) {
    const examForGrading = { questions: sub.questions };
    const graded = gradeSubmission(examForGrading, sub.answers, sub.manualScores);
    Object.assign(sub, graded);
  }
  return result;
}

/* ------------------------------ 路由 ------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
};

/* ------------------------------ 教师端接口 ------------------------------ */

function getDraft(teacher) { return teacherBucket(teacher.id).draft; }

async function handleTeacherApi(req, res, teacher, route, url) {
  const method = req.method;
  const bucket = () => teacherBucket(teacher.id);

  if (route === '/api/teacher/me' && method === 'GET') {
    return ok(res, {
      teacher: teacherView(teacher),
      myClasses: [...(teacher.classes || [])],
      allClasses: [...(store.classes || [])],
      codes: config.teachers.map((t) => ({ name: t.name, code: t.code }))
    });
  }

  if (route === '/api/teacher/classes' && method === 'POST') {
    const body = await readJsonBody(req);
    const valid = new Set(store.classes || []);
    teacher.classes = [...new Set((Array.isArray(body.classes) ? body.classes : [])
      .map((c) => String(c).trim()).filter((c) => valid.has(c)))];
    writeJson(CONFIG_FILE, config);
    return ok(res, { teacher: teacherView(teacher), myClasses: [...teacher.classes] });
  }

  if (route === '/api/teacher/add-class' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = String(body.className || '').trim();
    if (!name) return fail(res, 400, '请填写班级名称');
    if (name.length > 30) return fail(res, 400, '班级名称太长');
    if (!store.classes.includes(name)) {
      store.classes.push(name);
      saveStore();
    }
    return ok(res, { classes: [...store.classes] });
  }

  /* ---------- 草稿（当前编辑的试卷） ---------- */

  if (route === '/api/teacher/draft' && method === 'GET') {
    return ok(res, { draft: getDraft(teacher) });
  }

  if (route === '/api/teacher/draft' && method === 'POST') {
    const body = await readJsonBody(req);
    const draft = getDraft(teacher) || {
      paperId: null, paperName: null, title: '期末考试答题',
      fileName: '', questions: [], settings: { showScoreToStudent: false }
    };
    if (body.paperId !== undefined) draft.paperId = body.paperId || null;
    if (body.paperName !== undefined) draft.paperName = body.paperName || null;
    if (body.title !== undefined) draft.title = String(body.title).trim() || '期末考试答题';
    if (body.fileName !== undefined) draft.fileName = String(body.fileName);
    if (body.settings) draft.settings = Object.assign(draft.settings || {}, body.settings);
    if (Array.isArray(body.questions)) draft.questions = cleanQuestions(body.questions);
    draft.updatedAt = new Date().toISOString();
    bucket().draft = draft;
    saveStore();
    return ok(res, { draft });
  }

  /* ---------- 试卷库 ---------- */

  if (route === '/api/teacher/papers' && method === 'GET') {
    return ok(res, { papers: bucket().papers.map(paperView) });
  }

  if (route === '/api/teacher/papers' && method === 'POST') {
    const body = await readJsonBody(req);
    let paper;
    if (body.copyFrom) {
      const src = bucket().papers.find((p) => p.id === body.copyFrom);
      if (!src) return fail(res, 404, '找不到要另存为的试卷');
      paper = JSON.parse(JSON.stringify(src));
      delete paper.migrated;
    } else {
      paper = {
        title: '期末考试答题',
        fileName: '',
        questions: [],
        settings: { showScoreToStudent: false }
      };
      if (Array.isArray(body.questions)) paper.questions = cleanQuestions(body.questions);
      if (body.title !== undefined) paper.title = String(body.title).trim() || '期末考试答题';
      if (body.fileName !== undefined) paper.fileName = String(body.fileName);
      if (body.settings) paper.settings = Object.assign({ showScoreToStudent: false }, body.settings);
    }
    const name = String(body.name || '').trim();
    if (!name) return fail(res, 400, '请填写试卷名称');
    if (name.length > 40) return fail(res, 400, '试卷名称不能超过 40 个字');
    if (bucket().papers.some((p) => p.name === name)) return fail(res, 409, '已经有同名的试卷了，请换一个名字');
    paper.id = 'paper-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    paper.name = name;
    paper.createdAt = new Date().toISOString();
    paper.updatedAt = new Date().toISOString();
    bucket().papers.push(paper);
    saveStore();
    return ok(res, { paper: paperView(paper) });
  }

  const paperIdMatch = route.match(/^\/api\/teacher\/papers\/([^/]+)$/);
  if (paperIdMatch) {
    const found = findPaperGlobal(decodeURIComponent(paperIdMatch[1]));
    const paper = found && found.owner === teacher.id ? found.paper : null;
    if (method === 'GET') {
      if (!found) return fail(res, 404, '找不到该试卷（它可能已被删除）');
      if (!paper) return fail(res, 403, '该试卷不属于您的账号');
      return ok(res, { paper });
    }
    if (method === 'POST') {
      if (!found) return fail(res, 404, '找不到该试卷（它可能已被删除）');
      if (!paper) return fail(res, 403, '该试卷不属于您的账号');
      const body = await readJsonBody(req);
      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name) return fail(res, 400, '试卷名称不能为空');
        if (name.length > 40) return fail(res, 400, '试卷名称不能超过 40 个字');
        if (bucket().papers.some((p) => p.name === name && p.id !== paper.id)) {
          return fail(res, 409, '已经有同名的试卷了，请换一个名字');
        }
        paper.name = name;
      }
      if (body.title !== undefined) paper.title = String(body.title).trim() || '期末考试答题';
      if (body.fileName !== undefined) paper.fileName = String(body.fileName);
      if (body.settings) paper.settings = Object.assign(paper.settings || {}, body.settings);
      if (Array.isArray(body.questions)) paper.questions = cleanQuestions(body.questions);
      paper.updatedAt = new Date().toISOString();
      saveStore();
      return ok(res, { paper: paperView(paper) });
    }
  }

  const paperDeleteMatch = route.match(/^\/api\/teacher\/papers\/([^/]+)\/delete$/);
  if (paperDeleteMatch && method === 'POST') {
    const found = findPaperGlobal(decodeURIComponent(paperDeleteMatch[1]));
    if (!found) return fail(res, 404, '找不到该试卷（它可能已被删除）');
    if (found.owner !== teacher.id) return fail(res, 403, '该试卷不属于您的账号');
    const b = bucket();
    const idx = b.papers.findIndex((p) => p.id === found.paper.id);
    if (idx < 0) return fail(res, 404, '找不到该试卷');
    const [removed] = b.papers.splice(idx, 1);
    saveStore();
    return ok(res, { removed: removed.name });
  }

  /* ---------- 公共试卷库（全体教师共用；grade 为年级标签） ---------- */

  if (route === '/api/teacher/shared-papers' && method === 'GET') {
    ensureSharedPapers();
    const grade = String(url.searchParams.get('grade') || '').trim();
    const list = store.sharedPapers
      .filter((p) => !grade || grade === '__all__' || p.grade === grade)
      .map((p) => ({
        id: p.id,
        name: p.name,
        grade: p.grade || '',
        title: p.title || '',
        fileName: p.fileName || '',
        questionCount: (p.questions || []).length,
        fullScore: paperFullScore(p),
        owner: p.owner,
        ownerName: p.ownerName || '',
        createdAt: p.createdAt,
        updatedAt: p.updatedAt
      }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const grades = [...new Set(store.sharedPapers.map((p) => p.grade).filter(Boolean))];
    return ok(res, { papers: list, grades });
  }

  if (route === '/api/teacher/shared-papers' && method === 'POST') {
    ensureSharedPapers();
    const body = await readJsonBody(req);
    // copyFrom：把公共试卷复制一份到自己名下（编辑不影响公共原卷）
    if (body.copyFrom) {
      const src = store.sharedPapers.find((p) => p.id === body.copyFrom);
      if (!src) return fail(res, 404, '公共试卷库中找不到该试卷');
      const b = bucket();
      let name = String(body.name || '').trim() || (src.name + '（副本）');
      if (name.length > 40) name = name.slice(0, 40);
      let finalName = name;
      let n = 2;
      while (b.papers.some((p) => p.name === finalName)) { finalName = name + '(' + n + ')'; n++; }
      const copy = {
        id: 'paper-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
        name: finalName,
        title: src.title || '期末考试答题',
        fileName: src.fileName || '',
        questions: JSON.parse(JSON.stringify(src.questions || [])),
        settings: Object.assign({ showScoreToStudent: false }, src.settings || {}),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        copiedFromShared: src.id
      };
      b.papers.push(copy);
      // 草稿直接载入副本，方便教师继续编辑
      b.draft = {
        paperId: copy.id, paperName: copy.name, title: copy.title,
        fileName: copy.fileName, questions: JSON.parse(JSON.stringify(copy.questions))
      };
      saveStore();
      return ok(res, { paper: paperView(copy), draft: b.draft });
    }
    // 新建 / 更新公共试卷（owner 可覆盖更新自己的同名卷）
    const name = String(body.name || '').trim();
    if (!name) return fail(res, 400, '请填写试卷名称');
    if (name.length > 40) return fail(res, 400, '试卷名称不能超过 40 个字');
    const grade = String(body.grade || '').trim().slice(0, 4);
    const questions = cleanQuestions(body.questions);
    if (!questions.length) return fail(res, 400, '这份试卷还没有题目');
    const now = new Date().toISOString();
    const existing = store.sharedPapers.find((p) => p.name === name);
    if (existing && existing.owner !== teacher.id) {
      return fail(res, 409, '公共试卷库已有同名试卷（' + existing.ownerName + ' 上传），请换一个名字');
    }
    if (existing) {
      existing.grade = grade;
      existing.title = String(body.title !== undefined ? body.title : existing.title).trim() || '期末考试答题';
      existing.fileName = body.fileName !== undefined ? String(body.fileName) : existing.fileName;
      existing.questions = questions;
      if (body.settings) existing.settings = Object.assign(existing.settings || {}, body.settings);
      existing.updatedAt = now;
      saveStore();
      return ok(res, { paper: paperView(existing), updated: true });
    }
    const paper = {
      id: 'shared-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      name,
      grade,
      title: String(body.title !== undefined ? body.title : '期末考试答题').trim() || '期末考试答题',
      fileName: String(body.fileName || ''),
      questions,
      settings: Object.assign({ showScoreToStudent: false }, body.settings || {}),
      owner: teacher.id,
      ownerName: teacher.name,
      createdAt: now,
      updatedAt: now
    };
    store.sharedPapers.push(paper);
    saveStore();
    return ok(res, { paper: paperView(paper) });
  }

  const sharedDeleteMatch = route.match(/^\/api\/teacher\/shared-papers\/([^/]+)\/delete$/);
  if (sharedDeleteMatch && method === 'POST') {
    ensureSharedPapers();
    const idx = store.sharedPapers.findIndex((p) => p.id === decodeURIComponent(sharedDeleteMatch[1]));
    if (idx < 0) return fail(res, 404, '公共试卷库中找不到该试卷');
    if (store.sharedPapers[idx].owner !== teacher.id) {
      return fail(res, 403, '该试卷由 ' + store.sharedPapers[idx].ownerName + ' 上传，只有上传者可以删除');
    }
    const [removed] = store.sharedPapers.splice(idx, 1);
    saveStore();
    return ok(res, { removed: removed.name });
  }

  /* ---------- PIN 发布 ---------- */

  if (route === '/api/teacher/publish' && method === 'POST') {
    const body = await readJsonBody(req);
    let paper = bucket().papers.find((p) => p.id === body.paperId);
    // 公共试卷库直发：不需要先复制到自己名下
    if (!paper && body.fromShared) {
      ensureSharedPapers();
      const shared = store.sharedPapers.find((p) => p.id === body.paperId);
      if (!shared) return fail(res, 404, '公共试卷库中找不到该试卷');
      paper = shared;
    }
    if (!paper) return fail(res, 404, '找不到要发布的试卷，请先在试卷库保存试卷');
    if (!paper.questions.length) return fail(res, 400, '这份试卷还没有题目，请先编辑并保存');
    if (answerItems(paper.questions).some(q => q.points === null || q.points === undefined || q.points === '' || !Number.isFinite(Number(q.points)))) {
      return fail(res, 400, '试卷有题目或小题未填写分值，请在校对页手动填写后保存');
    }
    const session = publishPin(teacher, paper);
    return ok(res, { session: sessionView(session), classes: [...(teacher.classes || [])] });
  }

  if (route === '/api/teacher/stop-pin' && method === 'POST') {
    bucket().activePin = null;
    saveStore();
    return ok(res, { stopped: true });
  }

  if (route === '/api/teacher/pin' && method === 'GET') {
    const ap = bucket().activePin;
    return ok(res, { session: ap ? sessionView(ap) : null, classes: [...(teacher.classes || [])] });
  }

  /* ---------- 成绩 ---------- */

  if (route === '/api/teacher/results' && method === 'GET') {
    const classFilter = url.searchParams.get('class');
    const sessionFilter = url.searchParams.get('session');
    return ok(res, {
      results: resultsView(teacher, classFilter, sessionFilter),
      rosterStudents: classRosterView(teacher, classFilter, sessionFilter)
    });
  }

  if (route === '/api/teacher/grade' && method === 'POST') {
    const body = await readJsonBody(req);
    const sub = findSubmissionById(body.id);
    if (!sub) return fail(res, 404, '找不到该学生的答卷');
    if (!canAccess(sub, teacher)) return fail(res, 403, '该答卷不属于您的账号');
    sub.manualScores = { ...(sub.manualScores || {}), ...(body.scores || {}) };
    sub.scoreSource = sub.scoreSource || {};
    for (const qid of Object.keys(body.scores || {})) sub.scoreSource[qid] = 'manual';
    const examForGrading = sub.questions && sub.questions.length
      ? { questions: sub.questions }
      : null;
    if (!examForGrading) return fail(res, 400, '该答卷缺少题目快照，无法重算成绩');
    const graded = gradeSubmission(examForGrading, sub.answers, sub.manualScores);
    Object.assign(sub, graded);
    saveStore();
    return ok(res, { result: resultsView(teacher, '__all__', '__all__').find((r) => r.id === sub.id) || null });
  }

  if (route === '/api/teacher/delete-submission' && method === 'POST') {
    const body = await readJsonBody(req);
    const idx = store.submissions.findIndex((s) => s.id === body.id);
    if (idx < 0) return fail(res, 404, '找不到该答题记录');
    if (!canAccess(store.submissions[idx], teacher)) return fail(res, 403, '该答卷不属于您的账号');
    const removed = store.submissions.splice(idx, 1)[0];
    saveStore();
    return ok(res, { removed: removed.studentId });
  }

  if (route === '/api/teacher/delete-class-submissions' && method === 'POST') {
    const body = await readJsonBody(req);
    const className = String(body.className || '').trim();
    if (!className || className === '__all__') return fail(res, 400, '请先选择要删除的班级');
    if (className !== UNASSIGNED_CLASS && !(teacher.classes || []).includes(className)) {
      return fail(res, 403, '该班级不属于您任教的班级');
    }
    const before = store.submissions.length;
    store.submissions = store.submissions.filter((s) =>
      !((s.className || UNASSIGNED_CLASS) === className && canAccess(s, teacher)));
    saveStore();
    return ok(res, { removed: before - store.submissions.length });
  }

  if (route === '/api/teacher/reset' && method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    if (body.only === 'submissions') {
      const before = store.submissions.length;
      store.submissions = store.submissions.filter((s) => !canAccess(s, teacher));
      saveStore();
      return ok(res, { removed: before - store.submissions.length });
    }
    // 整体重置：只清空本人试卷库 / 草稿 / PIN / 本人答卷
    const b = bucket();
    b.papers = [];
    b.draft = null;
    b.activePin = null;
    store.submissions = store.submissions.filter((s) => !canAccess(s, teacher));
    saveStore();
    return ok(res, {});
  }

  /* ---------- AI 批改 ---------- */

  if (route === '/api/teacher/ai-config' && method === 'GET') {
    const a = aiCfg();
    return ok(res, {
      configured: aiConfigured(),
      baseURL: a.baseURL,
      model: a.model,
      keyHint: a.apiKey ? (a.apiKey.slice(0, 4) + '****') : ''
    });
  }

  if (route === '/api/teacher/ai-config' && method === 'POST') {
    const body = await readJsonBody(req);
    if (body.baseURL !== undefined) config.ai.baseURL = String(body.baseURL).trim();
    if (body.model !== undefined) config.ai.model = String(body.model).trim();
    // key 留空表示保持原值；前端任何情况下都不会收到完整 key
    if (body.key !== undefined && String(body.key).trim() !== '') {
      config.ai.apiKey = String(body.key).trim();
    }
    writeJson(CONFIG_FILE, config);
    const a = aiCfg();
    return ok(res, {
      configured: aiConfigured(),
      baseURL: a.baseURL,
      model: a.model,
      keyHint: a.apiKey ? (a.apiKey.slice(0, 4) + '****') : ''
    });
  }

  if (route === '/api/teacher/ai-grade' && method === 'POST') {
    const body = await readJsonBody(req);
    const sub = findSubmissionById(body.id);
    if (!sub) return fail(res, 404, '找不到该学生的答卷');
    if (!canAccess(sub, teacher)) return fail(res, 403, '该答卷不属于您的账号');
    saveStore();
    const result = await aiGradeSubmission(sub);
    saveStore();
    return ok(res, { result, submission: resultsView(teacher, '__all__', '__all__').find((r) => r.id === sub.id) || null });
  }

  if (route === '/api/teacher/ai-grade-all' && method === 'POST') {
    const targets = store.submissions.filter((s) => canAccess(s, teacher) && s.needManual);
    const summary = { processed: 0, graded: 0, failed: 0, skipped: 0, errors: [] };
    for (const sub of targets) {
      const r = await aiGradeSubmission(sub);
      summary.processed++;
      summary.graded += r.graded;
      summary.skipped += r.skipped;
      summary.failed += r.failed;
      for (const err of r.errors.slice(0, 3)) summary.errors.push(sub.name + '：' + err);
      if (summary.errors.length > 10) summary.errors.length = 10;
    }
    saveStore();
    return ok(res, { summary });
  }

  /* ---------- 解析文档（本地优先，AI 兜底，人工校对） ---------- */

  if (route === '/api/teacher/parse' && method === 'POST') {
    const ct = String(req.headers['content-type'] || '');
    let text = '';
    let filename = '';
    let partsFileBuffer = null;
    let forceAi = false;
    const readAiFlag = (v) => v === '1' || v === 1 || v === true || v === 'true';
    if (ct.includes('multipart/form-data')) {
      const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
      if (!boundary) return fail(res, 400, '上传格式错误');
      const buf = await readBody(req);
      const parts = parseMultipart(buf, boundary[1] || boundary[2]);
      const file = parts.file || parts.docx || parts.upload;
      if (file && file.data.length) {
        filename = file.filename;
        partsFileBuffer = file.data;
        text = parseDocText(file.data, filename);
      } else if (parts.text) {
        text = parts.text.data.toString('utf8');
      }
      forceAi = readAiFlag(parts.ai && parts.ai.data ? parts.ai.data.toString('utf8') : '');
    } else {
      const body = await readJsonBody(req);
      text = String(body.text || '');
      filename = String(body.filename || '手工录入');
      forceAi = readAiFlag(body.ai);
    }
    if (!text.trim()) return fail(res, 400, '文档是空的，或者没有可识别的文字');

    const localParse = () => {
      if (partsFileBuffer && /\.docx$/i.test(filename)) {
        return parseDocumentQuestions(extractDocumentBlocks(partsFileBuffer));
      }
      const blocks = text.split(/\r?\n/).map(text => ({ type: 'paragraph', text }));
      return /(?:^|\n)\s*[一二三四五六七八九十]+[、.．]\s*(?:简答|问答|主观|实践|综合|操作|材料)/.test(text)
        ? parseDocumentQuestions(blocks) : parseQuestions(text.split(/\r?\n/));
    };
    if (!forceAi) {
      const questions = localParse();
      if (questions.length) {
        return ok(res, { questions, filename, rawText: text.slice(0, 20000), source: 'local' });
      }
      // 本地解析失败 → AI 兜底（未配置则给出明确指引）
      if (!aiConfigured()) {
        return fail(res, 400, '本地没有识别到题目，请检查编号格式（例如 1. 题目……）；也可在「AI 批改设置」配置接口后使用 AI 解析');
      }
      try {
        const questions2 = await aiParseText(text);
        return ok(res, { questions: questions2, filename, rawText: text.slice(0, 20000), source: 'ai', aiFallback: true });
      } catch (e) {
        return fail(res, e.status || 502, '本地没有识别到题目，AI 解析也失败了：' + e.message + '。可改用手工粘贴题目后校对。');
      }
    }
    // 强制 AI 解析（教师看到本地解析效果不佳时重试）
    if (!aiConfigured()) return fail(res, 400, '尚未配置 AI 接口，请先在「AI 批改设置」填写 baseURL / 模型 / Key');
    try {
      const questions3 = await aiParseText(text);
      return ok(res, { questions: questions3, filename, rawText: text.slice(0, 20000), source: 'ai' });
    } catch (e) {
      return fail(res, e.status || 502, 'AI 解析失败：' + e.message + '。可改用手工粘贴题目后校对。');
    }
  }

  return fail(res, 404, '接口不存在');
}

/* ------------------------------ 学生端接口 ------------------------------ */

async function handleStudentApi(req, res, route, url) {
  const method = req.method;

  if (route === '/api/student/pin-check' && method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    const gate = pinThrottle(ip);
    if (!gate.ok) return fail(res, 429, '尝试次数过多，请 ' + gate.retryAfter + ' 秒后再试');
    const body = await readJsonBody(req);
    const session = findActivePin(body.pin);
    if (!session) {
      pinRecordFail(ip);
      return fail(res, 403, 'PIN 码不正确，或考试已结束 / 已停止，请核对教师给出的 4 位 PIN');
    }
    pinRecordSuccess(ip);
    const t = sessionTeacher(session);
    return ok(res, {
      title: session.title,
      paperName: session.paperName,
      questionCount: (session.questions || []).length,
      fullScore: answerItems(session.questions || []).reduce((a, q) => a + (Number(q.points) || 0), 0),
      classes: t ? [...(t.classes || [])] : [],
      rosterMode: rosterModeFor(t)
    });
  }

  /* 学号查询：roster 模式下先确认身份再进入考试 */
  if (route === '/api/student/lookup' && method === 'POST') {
    const body = await readJsonBody(req);
    const session = findActivePin(body.pin);
    if (!session) return fail(res, 403, 'PIN 码不正确，或考试已结束 / 已停止');
    const t = sessionTeacher(session);
    const r = resolveRosterStudent(t, body.studentId, String(body.className || '').trim());
    if (!r.ok) {
      if (r.needClass) return ok(res, { needClass: true, classes: r.classes });
      return fail(res, r.status, r.msg);
    }
    return ok(res, { name: r.student.name, className: r.student.className });
  }

  if (route === '/api/student/exam' && method === 'GET') {
    const session = findActivePin(url.searchParams.get('pin'));
    if (!session) return fail(res, 403, 'PIN 码不正确，或考试已结束 / 已停止');
    const t = sessionTeacher(session);
    const className = String(url.searchParams.get('className') || '').trim();
    const name = String(url.searchParams.get('name') || '').trim();
    const studentId = String(url.searchParams.get('studentId') || '').trim();

    if (url.searchParams.get('manual') === '1') {
      // 备用通道：名单外学生（如转学生）沿用 v2 的「班级 + 姓名」方式
      if (!className) return fail(res, 400, '请选择班级');
      if (!name) return fail(res, 400, '请填写姓名');
      const allowed = t ? (t.classes || []) : [];
      if (!allowed.includes(className)) {
        return fail(res, 403, '所选班级不在本场考试的班级中，请重新选择或联系教师');
      }
      return ok(res, { exam: studentExamView(session, className, name, studentId) });
    }

    // 名单模式（默认）：按学号解析名单库中的唯一学生，姓名 / 班级以名单库为准
    const r = resolveRosterStudent(t, studentId, className);
    if (!r.ok) {
      if (r.needClass) return fail(res, 400, '该学号在多个班级中都有学生，请先选择班级');
      return fail(res, r.status, r.msg);
    }
    return ok(res, { exam: studentExamView(session, r.student.className, r.student.name, r.student.studentId) });
  }

  if (route === '/api/student/submit' && method === 'POST') {
    const body = await readJsonBody(req);
    const session = findActivePin(body.pin);
    if (!session) return fail(res, 409, '考试已结束或 PIN 已失效，答卷没有提交，请联系教师');
    const t = sessionTeacher(session);
    const allowed = t ? (t.classes || []) : [];
    let name, studentId, className;
    let studentUid = null;

    if (body.manual) {
      // 备用通道（名单外学生）：班级 + 姓名 + 学号 必填
      name = String(body.name || '').trim();
      studentId = String(body.studentId || '').trim();
      className = String(body.className || '').trim();
      if (!name) return fail(res, 400, '请填写姓名');
      if (!studentId) return fail(res, 400, '请填写学号');
      if (!className) return fail(res, 400, '请选择班级');
      if (!allowed.includes(className)) {
        return fail(res, 403, '所选班级不在本场考试的班级中，请重新选择或联系教师');
      }
    } else {
      // 名单模式：学号 → 名单库唯一学生
      const r = resolveRosterStudent(t, body.studentId, String(body.className || '').trim());
      if (!r.ok) {
        if (r.needClass) return fail(res, 400, '该学号在多个班级中都有学生，请先选择班级后再提交');
        return fail(res, r.status, r.msg);
      }
      name = r.student.name;
      studentId = r.student.studentId;
      className = r.student.className;
      studentUid = r.student.uid;
    }

    // 一次答题机会：本 PIN 会话内 班级+姓名+学号 相同即拦截（学号忽略前导零）
    if (findSessionSubmission(session.sessionId, className, name, studentId)) {
      return fail(res, 409, '该班级的这位姓名与学号已经提交过答卷，只有一次答题机会。若需重考，请让教师删除你的答题记录。');
    }

    const answers = body.answers && typeof body.answers === 'object' ? body.answers : {};
    const questionsSnapshot = JSON.parse(JSON.stringify(session.questions || []));
    const graded = gradeSubmission({ questions: questionsSnapshot }, answers, {});
    const record = {
      id: 'sub-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'),
      name,
      studentId,
      studentUid,
      className,
      seat: String(body.seat || '').trim(),
      submittedAt: new Date().toISOString(),
      elapsedSec: Number(body.elapsedSec) || 0,
      teacherId: session.teacherId,
      pin: session.pin,
      sessionId: session.sessionId,
      paperId: session.paperId,
      paperName: session.paperName,
      examId: session.sessionId,
      examTitle: session.title,
      questions: questionsSnapshot,
      answers,
      manualScores: {},
      aiScores: {},
      scoreSource: {},
      ...graded
    };
    store.submissions.push(record);
    saveStore();

    // v3 延迟批改：提交响应不返回任何分数，成绩只在教师端可见
    return ok(res, { id: record.id, replaced: false });
  }

  return fail(res, 404, '接口不存在');
}

/* ------------------------------ 管理员端接口 ------------------------------ */

function rosterStudentView(s) {
  return {
    uid: s.uid,
    studentId: s.studentId,
    name: s.name,
    className: s.className,
    grade: s.grade === undefined ? null : s.grade,
    enrollmentYear: s.enrollmentYear === undefined ? null : s.enrollmentYear,
    active: !!s.active,
    graduatedYear: s.graduatedYear === undefined ? null : s.graduatedYear
  };
}

/** 名单展示顺序：按班级、学号（数字优先）、姓名排序 */
function cmpRoster(a, b) {
  const c = String(a.className).localeCompare(String(b.className), 'zh-Hans-CN');
  if (c) return c;
  const i = String(a.studentId).localeCompare(String(b.studentId), 'zh-Hans-CN', { numeric: true });
  if (i) return i;
  return String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
}

/** 新班级注册进 store.classes（教师端才能勾选），返回注册数量 */
function registerRosterClasses(classNames) {
  let added = 0;
  for (const c of classNames) {
    if (c && !store.classes.includes(c)) { store.classes.push(c); added++; }
  }
  if (added) saveStore();
  return added;
}

/** 极简 CSV 行解析：支持双引号包裹（内含逗号 / 换行 / 转义引号） */
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.length > 1 || (row[0] || '').trim() !== '') rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.length > 1 || (row[0] || '').trim() !== '') rows.push(row);
  return rows;
}

/**
 * 导入文本解码：去掉 BOM；若内容全部落在 0x80-0xFF（客户端按二进制读入 GBK 文件的
 * 典型特征）则还原字节后按 GBK 解码。已是正常中文文本则原样返回。
 */
function decodeCsvText(text) {
  let s = String(text === undefined || text === null ? '' : text);
  if (s.startsWith('\uFEFF')) s = s.slice(1);
  else if (s.charCodeAt(0) === 0xEF && s.charCodeAt(1) === 0xBB && s.charCodeAt(2) === 0xBF) s = s.slice(3);
  let high = 0, cjk = 0;
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code >= 0x80 && code <= 0xFF) high++;
    else if (code > 0xFF) cjk++;
  }
  if (high > 0 && cjk === 0) {
    try {
      const bytes = Buffer.alloc(s.length);
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        bytes[i] = code <= 0xFF ? code : 0x3F;
      }
      const gbk = new TextDecoder('gbk').decode(bytes);
      if (!gbk.includes('\uFFFD')) {
        return gbk.startsWith('\uFEFF') ? gbk.slice(1) : gbk;
      }
    } catch (e) { /* 当前环境不支持 GBK 解码时保持原文 */ }
  }
  return s;
}

/** 解析名单 CSV → [{className,name,studentId}]（首行为表头时自动跳过，多余列忽略） */
function parseRosterCsv(text) {
  const rows = parseCsvRows(decodeCsvText(text));
  const records = [];
  rows.forEach((cells, idx) => {
    const c = cells.map((x) => String(x || '').trim());
    if (!c.some((x) => x)) return;
    if (idx === 0 && /班级/.test(c[0] || '') && /姓名|学号/.test(c.join('|'))) return;
    records.push({
      className: normalizeClassName(c[0] || ''),
      name: c[1] || '',
      studentId: c[2] || ''
    });
  });
  return records;
}

function csvCell(v) {
  const s = String(v === undefined || v === null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** 导入记录规范化 + 组内去重（uid 唯一，后出现的覆盖先出现的，计 skipped；缺字段计 skipped） */
function dedupeImportRecords(records) {
  const byUid = new Map();
  let skipped = 0;
  for (const r of records) {
    if (!r.className || !r.name || !r.studentId) { skipped++; continue; }
    const uid = uidOf(r.className, r.studentId);
    if (byUid.has(uid)) skipped++;
    byUid.set(uid, r);
  }
  return { byUid, skipped };
}

async function handleAdminApi(req, res, route, url) {
  const method = req.method;

  /* ---------- 总览 ---------- */

  if (route === '/api/admin/overview' && method === 'GET') {
    let papers = 0, activePins = 0;
    for (const id of Object.keys(store.teachers)) {
      const b = store.teachers[id];
      papers += (b.papers || []).length;
      if (b.activePin && b.activePin.active) activePins++;
    }
    const fileSize = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
    return ok(res, {
      version: 3,
      uptimeSec: Math.floor(process.uptime()),
      startedAt: STARTED_AT,
      academicYear: roster.academicYear,
      counts: {
        students: {
          active: roster.students.filter((s) => s.active).length,
          total: roster.students.length
        },
        teachers: config.teachers.length,
        papers,
        submissions: store.submissions.length,
        activePins
      },
      storeBytes: fileSize(STORE_FILE),
      rosterBytes: fileSize(ROSTER_FILE),
      teachers: config.teachers.map((t) => ({ name: t.name, classes: [...(t.classes || [])] })),
      dataDir: DATA_DIR
    });
  }

  /* ---------- 名单库：分页 / 筛选 / 搜索 ---------- */

  if (route === '/api/admin/roster' && method === 'GET') {
    const className = String(url.searchParams.get('class') || '').trim();
    const gradeParam = url.searchParams.get('grade');
    const q = String(url.searchParams.get('q') || '').trim();
    const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(url.searchParams.get('pageSize'), 10) || 20));
    let list = [...roster.students].sort(cmpRoster);
    if (className) list = list.filter((s) => s.className === className);
    if (gradeParam !== null && gradeParam !== '') {
      const g = Number(gradeParam);
      list = list.filter((s) => s.grade === g);
    }
    if (q) {
      const nq = normalizeStudentId(q);
      list = list.filter((s) =>
        s.name.includes(q) || String(s.studentId).includes(q) ||
        (nq && normalizeStudentId(s.studentId).includes(nq)));
    }
    const total = list.length;
    const students = list.slice((page - 1) * pageSize, page * pageSize).map(rosterStudentView);
    return ok(res, { total, page, pageSize, students });
  }

  /* ---------- 名单库：导入（merge 合并 / replace 全量替换） ---------- */

  if (route === '/api/admin/roster/import' && method === 'POST') {
    const body = await readJsonBody(req);
    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    let records;
    if (typeof body.csv === 'string' && body.csv.trim()) {
      records = parseRosterCsv(body.csv);
    } else if (Array.isArray(body.students)) {
      records = body.students.map((r) => ({
        className: normalizeClassName(r && r.className),
        name: String((r && r.name) || '').trim(),
        studentId: String((r && r.studentId) || '').trim()
      }));
    } else {
      return fail(res, 400, '请提供 csv 文本或 students 数组');
    }
    const { byUid, skipped } = dedupeImportRecords(records);
    const total = byUid.size;
    let added = 0, updated = 0;
    if (mode === 'replace') roster.students = [];
    for (const [uid, r] of byUid) {
      const existing = findRosterByUid(uid);
      if (existing) {
        existing.name = r.name;
        updated++;
      } else {
        roster.students.push(makeRosterStudent(r.className, r.name, r.studentId));
        added++;
      }
    }
    roster.students.sort(cmpRoster);
    const classesRegistered = registerRosterClasses([...new Set([...byUid.values()].map((r) => r.className))]);
    roster.updatedAt = new Date().toISOString();
    saveRoster();
    return ok(res, { mode, added, updated, skipped, classesRegistered, total });
  }

  /* ---------- 名单库：单个学生新增 / 修改（改名、转班、改学号） ---------- */

  if (route === '/api/admin/roster/student' && method === 'POST') {
    const body = await readJsonBody(req);
    const name = String(body.name || '').trim();
    if (!name) return fail(res, 400, '请填写姓名');
    const inputClassName = body.className !== undefined && String(body.className).trim() !== ''
      ? normalizeClassName(body.className) : null;
    const inputStudentId = body.studentId !== undefined && String(body.studentId).trim() !== ''
      ? String(body.studentId).trim() : null;

    // 定位目标学生：优先 uid，其次 班级+学号
    let student = null;
    if (body.uid) student = findRosterByUid(String(body.uid));
    if (!student && inputClassName && inputStudentId) {
      student = findRosterByUid(uidOf(inputClassName, inputStudentId));
    }

    if (student) {
      // 修改：变更班级 / 学号时 uid 重新计算并查重
      const oldUid = student.uid;
      const newClassName = inputClassName || student.className;
      const newStudentId = inputStudentId || student.studentId;
      const newUid = uidOf(newClassName, newStudentId);
      if (newUid !== oldUid && findRosterByUid(newUid)) {
        return fail(res, 409, '目标班级已存在相同学号的学生，无法修改');
      }
      student.name = name;
      if (newClassName !== student.className) {
        student.className = newClassName;
        student.grade = gradeFromClassName(newClassName);
      }
      student.studentId = newStudentId;
      student.uid = newUid;
    } else {
      // 新增：班级与学号必填
      if (!inputClassName) return fail(res, 400, '请填写班级');
      if (!inputStudentId) return fail(res, 400, '请填写学号');
      const newUid = uidOf(inputClassName, inputStudentId);
      if (findRosterByUid(newUid)) return fail(res, 409, '该班级已存在相同学号的学生');
      student = makeRosterStudent(inputClassName, name, inputStudentId);
      roster.students.push(student);
      registerRosterClasses([inputClassName]);
    }
    roster.students.sort(cmpRoster);
    roster.updatedAt = new Date().toISOString();
    saveRoster();
    return ok(res, { student: rosterStudentView(student) });
  }

  if (route === '/api/admin/roster/student/delete' && method === 'POST') {
    const body = await readJsonBody(req);
    const uid = String(body.uid || '');
    const idx = roster.students.findIndex((s) => s.uid === uid);
    if (idx < 0) return fail(res, 404, '找不到该学生（可能已被删除）');
    const [removed] = roster.students.splice(idx, 1);
    roster.updatedAt = new Date().toISOString();
    saveRoster();
    return ok(res, { removed: rosterStudentView(removed) });
  }

  /* ---------- 名单库：导出 CSV（UTF-8 BOM，便于 Excel 直接打开） ---------- */

  if (route === '/api/admin/roster/export' && method === 'GET') {
    const lines = [['班级', '姓名', '学号', '年级', '状态']];
    for (const s of [...roster.students].sort(cmpRoster)) {
      lines.push([
        s.className,
        s.name,
        s.studentId,
        s.grade === null || s.grade === undefined ? '' : String(s.grade),
        s.active ? '在读' : '已毕业'
      ]);
    }
    const csv = '\uFEFF' + lines.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    return send(res, 200, csv, 'text/csv; charset=utf-8', {
      'Content-Disposition': 'attachment; filename="roster.csv"'
    });
  }

  /* ---------- 年度升级（幂等：已是最新学年时重复执行不做任何改动） ---------- */

  if (route === '/api/admin/upgrade-year' && method === 'POST') {
    const sysYear = calcAcademicYear();
    if (roster.academicYear >= sysYear) {
      return ok(res, { alreadyDone: true, academicYear: roster.academicYear });
    }
    const from = roster.academicYear;
    const to = from + 1;
    const promoted = {};
    let graduatedCount = 0, updatedCount = 0;
    const newClasses = new Set();
    for (const s of roster.students) {
      if (!s.active) continue;
      const grade = s.grade === null || s.grade === undefined ? gradeFromClassName(s.className) : s.grade;
      if (grade === 9) {
        // 九年级毕业归档：班级不变，标记为已毕业
        s.active = false;
        s.graduatedYear = to;
        graduatedCount++;
        continue;
      }
      const m = /^([一二三四五六七八九十]+)年级(.*)$/.exec(String(s.className || '').trim());
      if (m && grade && grade >= 1 && grade <= 8) {
        // 升一级：六年级(1)班 → 七年级(1)班（保留班号）
        const nextName = GRADE_TO_CN[grade + 1] + '年级' + m[2];
        promoted[s.className] = nextName;
        s.className = nextName;
        s.grade = grade + 1;
        s.uid = uidOf(s.className, s.studentId);
        newClasses.add(nextName);
        updatedCount++;
      }
      // 解析不出年级的班级（自定义班名）保持不动
    }
    for (const c of newClasses) {
      if (!store.classes.includes(c)) store.classes.push(c);
    }
    roster.academicYear = to;
    roster.updatedAt = new Date().toISOString();
    saveRoster();
    saveStore();
    return ok(res, { from, to, promoted, graduatedCount, updatedCount });
  }

  /* ---------- 修改管理员密码 ---------- */

  if (route === '/api/admin/password' && method === 'POST') {
    const body = await readJsonBody(req);
    const oldPassword = String(body.oldPassword === undefined || body.oldPassword === null ? '' : body.oldPassword);
    const newPassword = String(body.newPassword === undefined || body.newPassword === null ? '' : body.newPassword);
    if (sha256Hex(oldPassword) !== config.admin.passwordHash) {
      return fail(res, 403, '原密码不正确');
    }
    if (newPassword.length < 6) return fail(res, 400, '新密码至少需要 6 位');
    config.admin.passwordHash = sha256Hex(newPassword);
    writeJson(CONFIG_FILE, config);
    return ok(res, {});
  }

  return fail(res, 404, '接口不存在');
}

/* ------------------------------ 总路由 ------------------------------ */

async function handleApi(req, res, url) {
  const route = url.pathname;
  const method = req.method;

  if (route === '/api/info' && method === 'GET') {
    return ok(res, { port: PORT, lan: lanAddresses(), version: 3 });
  }

  /* 管理员登录（无需 token） */
  if (route === '/api/admin/login' && method === 'POST') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password === undefined || body.password === null ? '' : body.password);
    const admin = config.admin || {};
    if (!admin.passwordHash || username !== admin.username || sha256Hex(password) !== admin.passwordHash) {
      return fail(res, 403, '管理员用户名或密码不正确');
    }
    const token = crypto.randomBytes(18).toString('hex');
    sessions.set(token, { createdAt: Date.now(), role: 'admin', username: admin.username });
    return ok(res, { token, username: admin.username });
  }

  if (route === '/api/teacher/login' && method === 'POST') {
    const body = await readJsonBody(req);
    const code = String(body.code || '').trim();
    const teacher = config.teachers.find((t) => t.code === code);
    if (!teacher) return fail(res, 403, '口令不正确，请输入 8 位教师口令中的一个');
    const token = crypto.randomBytes(18).toString('hex');
    sessions.set(token, { createdAt: Date.now(), role: 'teacher', teacherId: teacher.id });
    return ok(res, { token, teacher: teacherView(teacher) });
  }

  /* 管理员接口：需要 admin token；教师 token 一律拒绝（403） */
  if (route.startsWith('/api/admin/')) {
    const adminSession = requireAdmin(req, res);
    if (!adminSession) return;
    return handleAdminApi(req, res, route, url);
  }

  if (route.startsWith('/api/teacher/')) {
    const teacher = requireTeacher(req, res);
    if (!teacher) return;
    return handleTeacherApi(req, res, teacher, route, url);
  }

  if (route.startsWith('/api/student/')) {
    return handleStudentApi(req, res, route, url);
  }

  return fail(res, 404, '接口不存在');
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/teacher') rel = '/teacher.html';
  if (rel === '/teacher/edit' || rel === '/teacher/edit/') rel = '/teacher-edit.html';
  if (rel === '/student') rel = '/student.html';
  if (rel === '/admin') rel = '/admin.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
  fs.readFile(file, (err, data) => {
    if (err) {
      return send(res, 404, '页面不存在：<code>' + rel + '</code>', 'text/html; charset=utf-8');
    }
    send(res, 200, data, MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);

    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, '方法不允许');
    return serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[错误]', err);
    if (!res.headersSent) fail(res, 500, err.message || '服务器内部错误');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const addrs = lanAddresses();
  console.log('\n  ╔══════════════════════════════════════════════╗');
  console.log('  ║       期 末 答 题 系 统  v3  已 启 动         ║');
  console.log('  ║  名单直登 · 管理员 · 年度升级 · 延迟批改      ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log('  本机打开（教师端）： http://localhost:' + PORT + '/teacher');
  console.log('  本机打开（学生端）： http://localhost:' + PORT + '/student');
  console.log('  本机打开（管理端）： http://localhost:' + PORT + '/admin');
  for (const a of addrs) {
    console.log('  局域网学生访问：     http://' + a.address + ':' + PORT + '/student   [' + a.name + ']');
  }
  console.log('\n  ★ 8 位教师登录口令（固定不变，也可查看「教师口令.txt」）：');
  config.teachers.forEach((t) => console.log('      ' + t.name + '：' + t.code));
  console.log('  ★ 管理员账户 admin：' +
    (config.admin.passwordHash === sha256Hex('admin')
      ? '初始密码 admin（尚未修改，请尽快在管理端修改）'
      : '已设置自定义密码'));
  console.log('  ★ 名单库：共 ' + roster.students.length + ' 人（在读 ' +
    roster.students.filter((s) => s.active).length + '），当前学年 ' + roster.academicYear);
  console.log('\n  每位教师的数据互相隔离：试卷、答卷、PIN 只归属本人。');
  console.log('  教师进入后请先勾选自己任教的班级，再从「试卷库」发布试卷。');
  console.log('  数据保存在：' + DATA_DIR + '\n');
});
