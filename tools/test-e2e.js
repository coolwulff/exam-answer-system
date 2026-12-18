'use strict';
/**
 * 期末答题系统 v3 —— 端到端测试
 * 覆盖：v2 回归（迁移隔离 / 试卷库 / PIN 门禁 / AI 批改 / 前端安全）
 *      + v3 新特性（8 位固定口令 / 管理员 / 名单库 / 学号直登 / manual 备用通道
 *                  / 延迟批改 / 年度升级）
 *
 * 运行方式（隔离副本 + 非 9000 端口，不会触碰真实 data/）：
 *   node tools/test-e2e.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const TMP = 'D:\\期末考试\\test-tmp-e2e';
const APP = path.join(TMP, 'app');
const PORT = 9901;
const AI_PORT = 9902;
const BASE = 'http://127.0.0.1:' + PORT;
const AI_BASE = 'http://127.0.0.1:' + AI_PORT + '/v1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const failures = [];

function t(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; failures.push(name + (extra ? ' — ' + extra : '')); console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

async function api(base, p, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
  let body;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  let res;
  try {
    res = await fetch(base + p, { method: opts.method || 'GET', headers, body });
  } catch (e) {
    return { status: 0, data: null, error: e.message };
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  return { status: res.status, data };
}

/* 文本类响应（CSV 导出 / 静态页）专用 */
async function raw(base, p, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.token) headers['Authorization'] = 'Bearer ' + opts.token;
  let res;
  try {
    res = await fetch(base + p, { headers });
  } catch (e) {
    return { status: 0, text: '', ct: '' };
  }
  const text = await res.text();
  return { status: res.status, text, ct: res.headers.get('content-type') || '' };
}

/* ---------------- 固定数据（与 server.js FIXED_TEACHERS / 任务约定一致） ---------------- */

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
const CODE_T1 = FIXED_TEACHERS[0].code; // 280314
const CODE_T2 = FIXED_TEACHERS[1].code; // 305917
const ADMIN_PASS = 'admin-v3-pass';     // 管理员改密后的密码（初始 admin 只有 5 位，无法改回去）

/* 学号去前导零 / 名单唯一键 / 年级推算 —— 与 server.js 同口径（仅供 fixture 造数据） */
function normalizeStudentId(v) { return String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=\d)/, ''); }
function uidOf(cls, sid) { return String(cls || '').trim() + '#' + normalizeStudentId(sid); }
function gradeFromClassName(cls) {
  const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const m = /^([一二三四五六七八九十]+)年级/.exec(String(cls || '').trim());
  return m ? (CN[m[1]] || null) : null;
}

/* 名单 fixture：学年固定 2025（系统推算学年为 2026，保证第一次年度升级可以真的执行） */
const ROSTER_YEAR = 2025;
const ROSTER_ROWS = [
  ['测试一班', '张小明', '01'],
  ['测试一班', '李小红', '02'],
  ['测试一班', '王小刚', '03'],
  ['测试二班', '赵小钱', '03'],   // 与测试一班同号 → 直登 needClass 消歧用例
  ['六年级(1)班', '陈甲', '101'],
  ['六年级(1)班', '陈乙', '102'],
  ['七年级(1)班', '丁甲', '201'],
  ['八年级(1)班', '戊甲', '301'],
  ['九年级(1)班', '己甲', '401'],
  ['九年级(1)班', '己乙', '402'],
  ['二年级(1)班', '庚甲', '501']  // 升级后进入「三年级(1)班」，验证新班级注册
];
const ROSTER_TOTAL = ROSTER_ROWS.length; // 11

/* ---------------- 环境搭建 ---------------- */

function setupEnv() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(APP, 'data'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'public'), path.join(APP, 'public'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'lib'), path.join(APP, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(APP, 'server.js'));

  // v3：8 位教师口令固定表（teacher1 任教 测试一班/测试二班，teacher2 任教 其他班，便于复用旧用例）
  const teachers = FIXED_TEACHERS.map((f, i) => ({
    id: f.id, name: f.name, code: f.code,
    classes: i === 0 ? ['测试一班', '测试二班'] : i === 1 ? ['其他班'] : []
  }));
  fs.writeFileSync(path.join(APP, 'data', 'config.json'), JSON.stringify({
    teacherCode: CODE_T1, teachers, ai: { baseURL: '', apiKey: '', model: '' }
  }, null, 2), 'utf8');

  // 名单库 fixture
  const students = ROSTER_ROWS.map(([cls, name, sid]) => {
    const grade = gradeFromClassName(cls);
    return {
      uid: uidOf(cls, sid),
      studentId: sid,
      name,
      className: cls,
      grade,
      enrollmentYear: grade ? ROSTER_YEAR - (grade - 1) : null,
      active: true,
      graduatedYear: null
    };
  });
  fs.writeFileSync(path.join(APP, 'data', 'roster.json'), JSON.stringify({
    version: 1, academicYear: ROSTER_YEAR, updatedAt: null, students
  }, null, 2), 'utf8');

  const questions = [
    { id: 'q1_0', no: 1, order: 1, type: 'single', stem: '1+1=?', options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }], answer: 'A', points: 2 },
    { id: 'q2_1', no: 2, order: 2, type: 'short', stem: '简述算法的基本特征', answer: '', points: 5 }
  ];
  const sub = (id, name, sid, cls, answers) => ({
    id, name, studentId: sid, className: cls,
    submittedAt: '2026-12-10T00:00:00.000Z', elapsedSec: 10,
    examId: 'exam-1000', examTitle: '旧版全局试卷',
    questions: JSON.parse(JSON.stringify(questions)),
    answers, manualScores: {}, score: 2, fullScore: 7, needManual: true
  });
  fs.writeFileSync(path.join(APP, 'data', 'store.json'), JSON.stringify({
    version: 1,
    exam: {
      id: 'exam-1000', title: '旧版全局试卷', fileName: 'old.docx',
      published: false, publishedAt: null,
      questions: JSON.parse(JSON.stringify(questions)),
      settings: { showScoreToStudent: false }
    },
    classes: ['测试一班', '测试二班', '其他班'],
    submissions: [
      sub('sub-a', '张三', '01', '测试一班', { q1_0: 'A', q2_1: '有穷 确定可行 输入输出' }),
      sub('sub-b', '李四', '02', '不存在的班级', { q1_0: 'B', q2_1: '不知道' })
    ]
  }, null, 2), 'utf8');
}

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: APP,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.stderr.on('data', (d) => process.stdout.write('  [srv] ' + d));
  return child;
}

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    const r = await api(BASE, '/api/info');
    if (r.status === 200) return true;
    await sleep(200);
  }
  return false;
}

/* mock 的 OpenAI 兼容 AI 网关（/broken 路径始终 500，模拟故障） */
function startMockAi() {
  const server = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    req.on('end', () => {
      if (req.url.startsWith('/broken') || req.url === '/v1/broken/chat/completions') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'mock broken' }));
        return;
      }
      let asked = '';
      try { asked = JSON.parse(buf).messages.map((m) => m.content).join('\n'); } catch (e) { /* ignore */ }
      // 试卷解析请求（user content 含「试卷文本：」）→ 返回题目数组（含需要归一化的脏数据）
      if (/试卷文本：/.test(asked)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ index: 0, finish_reason: 'stop', message: {
            role: 'assistant',
            content: '```json\n' + JSON.stringify({ questions: [
              { no: 1, type: 'single', stem: 'CPU 的中文是什么？（ ）', options: [
                { key: 'a', text: '中央处理器' }, { key: 'B', text: '显示器' }], answer: 'a', points: '2.5' },
              { no: 2, stem: '中华人民共和国成立于 1949 年，对吗？', answer: '对', points: 2 },
              { no: 3, type: 'weird', stem: '简述互联网的发展历程。', answer: '', points: '999' },
              { no: 4, stem: '' }
            ] }) + '\n```'
          } }]
        }));
        return;
      }
      const score = /满分：3/.test(asked) ? 3 : 4;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: {
          role: 'assistant',
          content: JSON.stringify({ score, maxScore: 5, reason: '要点基本齐全（mock）' })
        } }]
      }));
    });
  });
  return new Promise((resolve) => server.listen(AI_PORT, '127.0.0.1', () => resolve(server)));
}

/* ---------------- 用例 ---------------- */

async function login(code) {
  const r = await api(BASE, '/api/teacher/login', { method: 'POST', json: { code } });
  if (r.status !== 200) throw new Error('教师登录失败：' + code);
  return r.data.token;
}

async function adminLogin(username, password) {
  const r = await api(BASE, '/api/admin/login', { method: 'POST', json: { username, password } });
  if (r.status !== 200) throw new Error('管理员登录失败：' + username + '/' + password);
  return r.data.token;
}

async function main() {
  console.log('== 环境搭建（隔离副本 ' + TMP + '，端口 ' + PORT + '）==');
  setupEnv();
  const aiServer = await startMockAi();
  let child = startServer();
  t('服务器启动（端口 9901）', await waitUp());

  let r = await api(BASE, '/api/info');
  t('/api/info 版本为 3 且端口正确', r.status === 200 && r.data.version === 3 && r.data.port === PORT, JSON.stringify(r.data));
  let page = await raw(BASE, '/admin');
  t('静态路由 /admin 映射到管理端页面', page.status === 200 && page.ct.indexOf('text/html') === 0, 'status=' + page.status + ' ct=' + page.ct);
  const editPage = await raw(BASE, '/teacher/edit');
  t('静态路由 /teacher/edit 映射到编辑子页', editPage.status === 200 && editPage.ct.indexOf('text/html') === 0 && /teacher-edit\.js/.test(editPage.text), 'status=' + editPage.status);

  /* ---------- v3-1：8 位教师口令固定表 ---------- */
  console.log('== v3：8 位教师口令固定表 ==');
  for (const ft of FIXED_TEACHERS) {
    const lr = await api(BASE, '/api/teacher/login', { method: 'POST', json: { code: ft.code } });
    t('口令 ' + ft.code + ' → ' + ft.name, lr.status === 200 && lr.data.teacher && lr.data.teacher.name === ft.name &&
      lr.data.teacher.id === ft.id, 'status=' + lr.status + ' ' + JSON.stringify(lr.data && lr.data.teacher));
  }
  r = await api(BASE, '/api/teacher/login', { method: 'POST', json: { code: '111111' } });
  t('非固定表口令 → 403', r.status === 403, 'status=' + r.status);
  let T1 = await login(CODE_T1);
  let T2 = await login(CODE_T2);

  /* ---------- v3-2：管理员 ---------- */
  console.log('== v3：管理员账户与权限 ==');
  r = await api(BASE, '/api/admin/overview');
  t('无 token 访问管理接口 → 401', r.status === 401, 'status=' + r.status);
  r = await api(BASE, '/api/admin/overview', { token: T2 });
  t('教师 token 访问管理接口 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/admin/login', { method: 'POST', json: { username: 'admin', password: 'admin' } });
  t('admin/admin 登录成功', r.status === 200 && r.data.token && r.data.username === 'admin', JSON.stringify(r.data));
  let ADMIN = r.data.token;
  r = await api(BASE, '/api/teacher/papers', { token: ADMIN });
  t('admin token 访问教师接口 → 401（拒绝）', r.status === 401, 'status=' + r.status);

  r = await api(BASE, '/api/admin/login', { method: 'POST', json: { username: 'admin', password: 'wrong-pass' } });
  t('管理员错密码 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/admin/login', { method: 'POST', json: { username: 'root', password: 'admin' } });
  t('管理员错用户名 → 403', r.status === 403, 'status=' + r.status);

  r = await api(BASE, '/api/admin/overview', { token: ADMIN });
  const ov = r.data || {};
  t('overview：version=3 且关键计数正确（学生 11/11、教师 8、迁移试卷 1、答卷 2、活跃 PIN 0）',
    r.status === 200 && ov.version === 3 &&
    ov.counts && ov.counts.students && ov.counts.students.active === ROSTER_TOTAL && ov.counts.students.total === ROSTER_TOTAL &&
    ov.counts.teachers === 8 && ov.counts.papers === 1 && ov.counts.submissions === 2 && ov.counts.activePins === 0,
    JSON.stringify(ov.counts));
  t('overview：学年 2025 + 教师表首行（谢晓杨 / 测试一班、测试二班）+ 文件字节数',
    ov.academicYear === ROSTER_YEAR &&
    Array.isArray(ov.teachers) && ov.teachers.length === 8 &&
    ov.teachers[0].name === '谢晓杨' && JSON.stringify(ov.teachers[0].classes) === JSON.stringify(['测试一班', '测试二班']) &&
    ov.storeBytes > 0 && ov.rosterBytes > 0 && typeof ov.uptimeSec === 'number' && typeof ov.startedAt === 'string',
    JSON.stringify({ academicYear: ov.academicYear, teachers: ov.teachers && ov.teachers[0] }));

  r = await api(BASE, '/api/admin/password', { method: 'POST', token: ADMIN, json: { oldPassword: 'bad-old', newPassword: '123456' } });
  t('改密：旧密码错误 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/admin/password', { method: 'POST', token: ADMIN, json: { oldPassword: 'admin', newPassword: '12345' } });
  t('改密：新密码不足 6 位 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/admin/password', { method: 'POST', token: ADMIN, json: { oldPassword: 'admin', newPassword: ADMIN_PASS } });
  t('改密成功', r.status === 200, 'status=' + r.status);
  r = await api(BASE, '/api/admin/login', { method: 'POST', json: { username: 'admin', password: 'admin' } });
  t('改密后旧密码失效 → 403', r.status === 403, 'status=' + r.status);
  ADMIN = await adminLogin('admin', ADMIN_PASS);
  t('改密后新密码可登录', true);
  r = await api(BASE, '/api/admin/roster', { token: T2 });
  t('教师 token 访问名单接口 → 403', r.status === 403, 'status=' + r.status);

  /* ---------- v3-3：名单库 ---------- */
  console.log('== v3：名单库（分页/搜索/导入/CRUD/导出）==');
  r = await api(BASE, '/api/admin/roster', { token: ADMIN });
  t('名单全量：total=11、默认 pageSize=20', r.status === 200 && r.data.total === ROSTER_TOTAL &&
    r.data.page === 1 && r.data.pageSize === 20 && r.data.students.length === ROSTER_TOTAL, JSON.stringify(r.data && r.data.total));
  t('名单字段完整（uid/studentId/name/className/grade/active/graduatedYear）',
    r.data.students.every((s) => s.uid && 'studentId' in s && 'name' in s && 'className' in s && 'active' in s && 'graduatedYear' in s));
  t('名单学号保留原文（01 不丢前导零）', r.data.students.some((s) => s.studentId === '01' && s.name === '张小明'));

  r = await api(BASE, '/api/admin/roster?page=1&pageSize=3', { token: ADMIN });
  const p1uids = (r.data.students || []).map((s) => s.uid);
  t('分页：第 1 页 3 条', r.status === 200 && r.data.students.length === 3 && r.data.pageSize === 3);
  r = await api(BASE, '/api/admin/roster?page=2&pageSize=3', { token: ADMIN });
  const p2uids = (r.data.students || []).map((s) => s.uid);
  t('分页：第 2 页 3 条且与第 1 页不重叠', r.data.students.length === 3 && p1uids.every((u) => !p2uids.includes(u)));
  r = await api(BASE, '/api/admin/roster?page=4&pageSize=3', { token: ADMIN });
  t('分页：末页（第 4 页）2 条', r.data.students.length === 2, JSON.stringify(r.data.students.length));
  r = await api(BASE, '/api/admin/roster?page=5&pageSize=3', { token: ADMIN });
  t('分页：超界页为空', r.data.students.length === 0 && r.data.total === ROSTER_TOTAL);

  r = await api(BASE, '/api/admin/roster?q=' + encodeURIComponent('张小明'), { token: ADMIN });
  t('搜索：按姓名命中 1 人', r.data.total === 1 && r.data.students[0].name === '张小明', JSON.stringify(r.data.total));
  r = await api(BASE, '/api/admin/roster?q=' + encodeURIComponent('丁甲'), { token: ADMIN });
  t('搜索：q=丁甲 命中 1 人', r.data.total === 1);
  r = await api(BASE, '/api/admin/roster?q=401', { token: ADMIN });
  t('搜索：按学号命中 1 人（己甲）', r.data.total === 1 && r.data.students[0].name === '己甲');
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('测试二班'), { token: ADMIN });
  t('筛选：按班级命中 1 人（赵小钱）', r.data.total === 1 && r.data.students[0].name === '赵小钱');
  r = await api(BASE, '/api/admin/roster?grade=6', { token: ADMIN });
  t('筛选：按年级命中 2 人且都在六年级(1)班', r.data.total === 2 &&
    r.data.students.every((s) => s.className === '六年级(1)班' && s.grade === 6), JSON.stringify(r.data.total));

  // merge 导入：已有 uid 姓名变化 → updated；新 uid → added
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: { mode: 'merge', students: [
    { className: '测试一班', studentId: '01', name: '张小明改' },
    { className: '测试三班', studentId: '05', name: '新同学' }
  ] } });
  t('merge 导入：新增 1、更新 1、跳过 0', r.status === 200 && r.data.mode === 'merge' &&
    r.data.added === 1 && r.data.updated === 1 && r.data.skipped === 0 && r.data.total === 2, JSON.stringify(r.data));
  t('merge 导入：注册 1 个新可选班级（测试三班；测试一班已在 store.classes）', r.data.classesRegistered === 1, 'classesRegistered=' + r.data.classesRegistered);
  r = await api(BASE, '/api/admin/roster?q=' + encodeURIComponent('张小明改'), { token: ADMIN });
  t('merge 导入后姓名已更新', r.data.total === 1 && r.data.students[0].uid === '测试一班#1');
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试一班', studentId: '01', name: '张小明' } });
  t('upsert 改回姓名（同班级+学号提交即更新，前端改名同契约）', r.status === 200 && r.data.student.name === '张小明' && r.data.student.uid === '测试一班#1', JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试三班#5' } });
  t('删除临时学生（测试三班#5）', r.status === 200, 'status=' + r.status);

  // CSV：缺字段行 / 组内重复 uid 计 skipped
  const badCsv = [
    '班级,姓名,学号',
    ',无班级的人,99',
    '测试一班,,98',
    '测试四班,甲,66',
    '测试四班,乙,66'
  ].join('\n');
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: { mode: 'merge', csv: badCsv } });
  t('CSV 导入：缺字段 2 行 + 组内重复 1 行 → skipped=3，新增 1', r.status === 200 &&
    r.data.added === 1 && r.data.updated === 0 && r.data.skipped === 3, JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试四班#66' } });
  t('清理 CSV 导入的临时学生', r.status === 200, 'status=' + r.status);

  // CSV 带 BOM
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: { mode: 'merge', csv: '\uFEFF班级,姓名,学号\n测试四班,带BOM同学,77' } });
  t('CSV 带 BOM 可导入（added=1，BOM 被剥离且表头被跳过）', r.status === 200 && r.data.added === 1 && r.data.skipped === 0, JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试四班#77' } });
  t('清理 BOM 导入的临时学生', r.status === 200, 'status=' + r.status);

  // 班级名规范化
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: { mode: 'merge', students: [
    { className: '六年级1班', studentId: '103', name: '陈丙' }
  ] } });
  t('班级名规范化：六年级1班 → 六年级(1)班（added=1）', r.status === 200 && r.data.added === 1, JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('六年级(1)班'), { token: ADMIN });
  t('规范化后并入既有班级（共 3 人），年级推算为 6', r.data.total === 3 &&
    r.data.students.some((s) => s.uid === '六年级(1)班#103' && s.grade === 6), JSON.stringify(r.data.total));
  r = await api(BASE, '/api/teacher/me', { token: T1 });
  t('规范化班级注册进教师可选班级', (r.data.allClasses || []).includes('六年级(1)班'), JSON.stringify(r.data.allClasses));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '六年级(1)班#103' } });
  t('清理规范化导入的临时学生', r.status === 200, 'status=' + r.status);

  // replace 清空重导
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: { mode: 'replace',
    students: ROSTER_ROWS.map(([cls, name, sid]) => ({ className: cls, studentId: sid, name })) } });
  t('replace 导入：清空后重导 11 人（added=11）', r.status === 200 && r.data.mode === 'replace' &&
    r.data.added === ROSTER_TOTAL && r.data.updated === 0 && r.data.skipped === 0, JSON.stringify(r.data));
  t('replace 导入：注册 4 个新班级（七/八/九/二年级(1)班）', r.data.classesRegistered === 4, 'classesRegistered=' + r.data.classesRegistered);
  r = await api(BASE, '/api/admin/roster', { token: ADMIN });
  t('replace 后名单回到 11 人', r.data.total === ROSTER_TOTAL);
  r = await api(BASE, '/api/admin/roster?q=' + encodeURIComponent('张小明'), { token: ADMIN });
  t('replace 后姓名为原始值', r.data.total === 1 && r.data.students[0].name === '张小明');

  // 单个学生 CRUD
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试五班', studentId: 'S1', name: '临时同学' } });
  t('新增学生（uid=测试五班#S1，无年级前缀 grade=null）', r.status === 200 && r.data.student.uid === '测试五班#S1' && r.data.student.grade === null, JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试五班', studentId: 'S1', name: '重复同学' } });
  t('同班同学号再次提交 = upsert 更新姓名（前端改名契约）', r.status === 200 && r.data.student.name === '重复同学' && r.data.student.uid === '测试五班#S1', JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { studentId: 'X1', name: '缺班级' } });
  t('新增缺班级 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试五班', name: '缺学号' } });
  t('新增缺学号 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试五班', studentId: 'X2' } });
  t('新增缺姓名 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试五班', studentId: 'S1', name: '临时同学改' } });
  t('改名（upsert）成功', r.status === 200 && r.data.student.name === '临时同学改', JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { uid: '测试五班#S1', studentId: 'S2', name: '临时同学改' } });
  t('改学号（uid 重算为 测试五班#S2）', r.status === 200 && r.data.student.uid === '测试五班#S2' && r.data.student.studentId === 'S2', JSON.stringify(r.data));
  await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { className: '测试六班', studentId: 'S3', name: '占用同学' } });
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { uid: '测试五班#S2', className: '测试六班', studentId: 'S3', name: '临时同学改' } });
  t('改到已存在的目标 uid → 409', r.status === 409, 'status=' + r.status);
  r = await api(BASE, '/api/admin/roster/student', { method: 'POST', token: ADMIN, json: { uid: '测试五班#S2', className: '测试六班', name: '临时同学改' } });
  t('转班成功（uid 变为 测试六班#S2）', r.status === 200 && r.data.student.uid === '测试六班#S2' && r.data.student.className === '测试六班', JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试六班#S2' } });
  t('删除学生返回被删者姓名', r.status === 200 && r.data.removed.name === '临时同学改', JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试六班#S2' } });
  t('重复删除 → 404', r.status === 404, 'status=' + r.status);
  await api(BASE, '/api/admin/roster/student/delete', { method: 'POST', token: ADMIN, json: { uid: '测试六班#S3' } });
  r = await api(BASE, '/api/admin/roster/import', { method: 'POST', token: ADMIN, json: {} });
  t('导入缺 csv 与 students → 400', r.status === 400, 'status=' + r.status);

  // 导出 CSV
  r = await api(BASE, '/api/admin/roster/export');
  t('导出无 token → 401', r.status === 401, 'status=' + r.status);
  r = await api(BASE, '/api/admin/roster/export', { token: T2 });
  t('导出教师 token → 403', r.status === 403, 'status=' + r.status);
  // fetch 的 res.text() 会按规范剥离 BOM，这里用字节级校验 BOM 是否真实存在
  const expRes = await fetch(BASE + '/api/admin/roster/export', { headers: { Authorization: 'Bearer ' + ADMIN } });
  const expBuf = Buffer.from(await expRes.arrayBuffer());
  const csvText = expBuf.toString('utf8');
  const csvLines = csvText.replace(/^\uFEFF/, '').replace(/\r\n$/, '').split('\r\n');
  t('导出：text/csv + UTF-8 BOM（EF BB BF 字节）+ 表头（班级,姓名,学号,年级,状态）',
    expRes.status === 200 && (expRes.headers.get('content-type') || '').indexOf('text/csv') === 0 &&
    expBuf[0] === 0xEF && expBuf[1] === 0xBB && expBuf[2] === 0xBF &&
    csvLines[0] === '班级,姓名,学号,年级,状态',
    'ct=' + expRes.headers.get('content-type') + ' head=' + JSON.stringify(csvText.slice(0, 20)));
  t('导出：11 名学生 + 原始学号 01 保留 + 全部在读', csvLines.length === 1 + ROSTER_TOTAL &&
    csvText.includes(',张小明,01,') && !csvText.includes('已毕业'), 'lines=' + csvLines.length);

  /* ---------- v2 回归：迁移与隔离（含重启） ---------- */
  console.log('== 回归：按教师隔离 + v1 迁移 ==');
  r = await api(BASE, '/api/teacher/papers', { token: T1 });
  t('教师1 获得迁移试卷（1 份，2 题）', r.data && r.data.papers.length === 1 &&
    r.data.papers[0].name === '迁移的试卷' && r.data.papers[0].questionCount === 2, JSON.stringify(r.data));
  const migratedId = r.data.papers[0].id;

  r = await api(BASE, '/api/teacher/papers', { token: T2 });
  t('教师2 试卷库为空', r.data && r.data.papers.length === 0);

  r = await api(BASE, '/api/teacher/papers/' + migratedId, { token: T2 });
  t('教师2 拿教师1 试卷 → 403', r.status === 403, 'status=' + r.status);

  r = await api(BASE, '/api/teacher/results', { token: T1 });
  const t1Names = r.data.results.map((s) => s.id).sort();
  t('教师1 看到自己班级答卷 + 未分班答卷（2 条）', t1Names.join(',') === 'sub-a,sub-b', t1Names.join(','));
  const subA = r.data.results.find((s) => s.id === 'sub-a');
  t('迁移答卷已补题目快照', subA && subA.questions.length === 2);
  t('迁移答卷带归属 teacherId', (await api(BASE, '/api/teacher/results', { token: T2 })).data.results.every((s) => s.id !== 'sub-a'));

  r = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T2, json: { id: 'sub-a', scores: { q2_1: 1 } } });
  t('教师2 改教师1 答卷 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/teacher/delete-submission', { method: 'POST', token: T2, json: { id: 'sub-a' } });
  t('教师2 删教师1 答卷 → 403', r.status === 403, 'status=' + r.status);

  t('迁移前自动备份 store.v1.backup.json', fs.existsSync(path.join(APP, 'data', 'store.v1.backup.json')));

  // 重启验证幂等 + 数据不丢 + 固定口令/管理员密码不变（会话是内存态，重启后需重新登录）
  child.kill();
  await sleep(600);
  child = startServer();
  t('服务器重启', await waitUp());
  const relogin = [];
  for (const ft of FIXED_TEACHERS) {
    const lr = await api(BASE, '/api/teacher/login', { method: 'POST', json: { code: ft.code } });
    relogin.push(lr.status === 200 && lr.data.teacher && lr.data.teacher.name === ft.name);
  }
  t('重启后 8 位固定口令与姓名不变', relogin.every(Boolean), JSON.stringify(relogin));
  T1 = await login(CODE_T1);
  T2 = await login(CODE_T2);
  ADMIN = await adminLogin('admin', ADMIN_PASS);
  t('重启后管理员修改过的密码仍有效', true);
  r = await api(BASE, '/api/teacher/papers', { token: T1 });
  t('重启后迁移不重复（仍 1 份试卷）', r.data && r.data.papers.length === 1, JSON.stringify(r.data && r.data.papers.length));
  r = await api(BASE, '/api/teacher/results', { token: T1 });
  t('重启后答卷仍在（2 条）', r.data && r.data.results.length === 2);

  /* ---------- v2 回归：试卷库 ---------- */
  console.log('== 回归：试卷库 ==');
  r = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: {
    name: '试卷 1', title: '七上信息科技期末', questions: [
      { id: 'p1q1', no: 1, order: 1, type: 'single', stem: 'CPU 中文是？', options: [{ key: 'A', text: '中央处理器' }], answer: 'A', points: 3 },
      { id: 'p1q2', no: 2, order: 2, type: 'short', stem: '简述数据的意义', answer: '', points: 5 }
    ], settings: { showScoreToStudent: true } } });
  t('新建「试卷 1」', r.status === 200 && r.data.paper.name === '试卷 1' && r.data.paper.fullScore === 8);
  const paper1 = r.data.paper.id;

  r = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: { name: '试卷 1', questions: [] } });
  t('同名试卷 → 409', r.status === 409, 'status=' + r.status);

  r = await api(BASE, '/api/teacher/papers/' + paper1, { method: 'POST', token: T1, json: { name: '期末卷A' } });
  t('重命名为「期末卷A」', r.status === 200 && r.data.paper.name === '期末卷A');

  r = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: { copyFrom: paper1, name: '期末卷A副本' } });
  t('另存为副本', r.status === 200 && r.data.paper.name === '期末卷A副本');
  const copyId = r.data.paper.id;

  r = await api(BASE, '/api/teacher/draft', { method: 'POST', token: T1, json: {
    paperId: paper1, paperName: '期末卷A', title: '七上信息科技期末' } });
  t('草稿关联试卷', r.status === 200 && r.data.draft.paperId === paper1);

  r = await api(BASE, '/api/teacher/draft', { token: T2 });
  t('教师2 草稿独立（为空）', r.data && r.data.draft === null);

  r = await api(BASE, '/api/teacher/papers/' + copyId + '/delete', { method: 'POST', token: T1 });
  t('删除副本', r.status === 200);
  r = await api(BASE, '/api/teacher/papers/' + copyId, { token: T1 });
  t('删除后加载 → 404', r.status === 404);

  r = await api(BASE, '/api/teacher/papers/' + paper1, { token: T2 });
  t('教师2 访问教师1 试卷 → 403', r.status === 403, 'status=' + r.status);

  /* ---------- v3：PIN 发布 + 学号直登（含 manual 备用通道） ---------- */
  console.log('== v3：PIN 发布 + 学号直登 ==');
  r = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: paper1 } });
  const pin1 = r.data && r.data.session && r.data.session.pin;
  t('发布生成 4 位 PIN', /^\d{4}$/.test(pin1 || ''), String(pin1));
  const session1 = r.data.session.sessionId;

  r = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T2, json: { paperId: paper1 } });
  t('教师2 发布教师1 试卷 → 404', r.status === 404, 'status=' + r.status);

  r = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T2, json: { name: '教师2的卷', questions: [
    { id: 't2q1', no: 1, order: 1, type: 'single', stem: '2+2=?', options: [{ key: 'A', text: '4' }], answer: 'A', points: 2 }
  ] } });
  const paper2 = r.data.paper.id;
  r = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T2, json: { paperId: paper2 } });
  const pin2 = r.data.session.pin;
  t('两位教师同时有效 PIN 且互不相同', pin1 !== pin2, pin1 + ' vs ' + pin2);

  const wrongPin = pin1 === '1234' ? '4321' : '1234';
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: wrongPin } });
  t('错误 PIN → 拒绝', r.status === 403, 'status=' + r.status);

  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin1 } });
  t('正确 PIN → 返回考试信息', r.status === 200 && r.data.title === '七上信息科技期末');
  t('班级列表 = 教师1 任教班级（非全体并集）',
    JSON.stringify([...(r.data.classes || [])].sort()) === JSON.stringify(['测试一班', '测试二班'].sort()),
    JSON.stringify(r.data && r.data.classes));
  t('pin-check 返回 rosterMode=true（任教班级全部在名单库中）', r.data.rosterMode === true, JSON.stringify(r.data.rosterMode));

  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin2 } });
  t('教师2（其他班无名单学生）rosterMode=false', r.status === 200 && r.data.rosterMode === false &&
    JSON.stringify(r.data.classes) === JSON.stringify(['其他班']), JSON.stringify({ rosterMode: r.data.rosterMode, classes: r.data.classes }));

  /* lookup 三分支 + 边界 */
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '01' } });
  t('lookup 唯一命中返回 name+className', r.status === 200 && r.data.name === '张小明' && r.data.className === '测试一班', JSON.stringify(r.data));
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '1' } });
  t('lookup 学号去前导零（1 与 01 同一人）', r.status === 200 && r.data.name === '张小明', JSON.stringify(r.data));
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '99' } });
  t('lookup 学号不存在 → 404 中文提示', r.status === 404 && typeof r.data.error === 'string' && r.data.error.includes('名单'), JSON.stringify(r.data));
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '03' } });
  t('lookup 多班撞号 → needClass=true + 两个候选班级', r.status === 200 && r.data.needClass === true &&
    JSON.stringify(r.data.classes) === JSON.stringify(['测试一班', '测试二班']), JSON.stringify(r.data));
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '03', className: '测试二班' } });
  t('lookup 带 className 消歧后命中', r.status === 200 && r.data.name === '赵小钱' && r.data.className === '测试二班', JSON.stringify(r.data));
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '301' } });
  t('lookup 名单存在但不在这位教师的班级 → 404', r.status === 404, 'status=' + r.status);
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: pin1, studentId: '01', className: '其他班' } });
  t('lookup 所选班级不在本场考试 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/student/lookup', { method: 'POST', json: { pin: wrongPin, studentId: '01' } });
  t('lookup 错误 PIN → 403', r.status === 403, 'status=' + r.status);

  /* 直登取卷（不带 name/className） */
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&studentId=01');
  const examQ = r.data && r.data.exam && r.data.exam.questions || [];
  t('直登取卷成功（2 题，不带 name/className）', r.status === 200 && examQ.length === 2, 'status=' + r.status);
  t('学生端不含答案字段', examQ.every((q) => q.answer === undefined && q.analysis === undefined) &&
    examQ.every((q) => !('answer' in q)));
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&studentId=03');
  t('直登撞号且未选班级 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&studentId=03&className=' + encodeURIComponent('测试一班'));
  t('直登带消歧 className 取卷成功', r.status === 200 && r.data.exam && r.data.exam.questions.length === 2, 'status=' + r.status);
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&studentId=99');
  t('直登学号不在名单 → 404', r.status === 404, 'status=' + r.status);

  /* manual=1 备用通道（名单外学生沿用 v2 班级+姓名方式） */
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&manual=1&className=' + encodeURIComponent('测试一班') + '&name=王五&studentId=03');
  t('manual=1 老流程取卷成功（2 题）', r.status === 200 && r.data.exam.questions.length === 2, 'status=' + r.status);
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&manual=1&className=' + encodeURIComponent('其他班') + '&name=赵六&studentId=06');
  t('manual 班级校验：非本场班级 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&manual=1&className=' + encodeURIComponent('测试一班') + '&studentId=06');
  t('manual 缺姓名 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&manual=1&name=赵六&studentId=06');
  t('manual 缺班级 → 400', r.status === 400, 'status=' + r.status);

  /* 直登提交（roster 模式）+ 延迟批改 */
  const answers = { p1q1: 'A', p1q2: '数据是对客观事物的记录' };
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, studentId: '01', answers, elapsedSec: 30 } });
  t('直登提交成功（返回 id + replaced=false）', r.status === 200 && r.data.id && r.data.replaced === false, JSON.stringify(r.data));
  t('v3 延迟批改：提交响应不含 score/fullScore', r.data.score === undefined && r.data.fullScore === undefined, JSON.stringify(r.data));
  const subZhang = r.data.id;

  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, studentId: '01', answers, elapsedSec: 40 } });
  t('同 PIN 同学号重复提交 → 409', r.status === 409, 'status=' + r.status);
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, studentId: '001', answers, elapsedSec: 40 } });
  t('前导零学号视为同一人 → 409', r.status === 409, 'status=' + r.status);
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, studentId: '01', className: '测试二班', answers, elapsedSec: 40 } });
  t('直登提交带错误班级（该班无此学号）→ 404', r.status === 404, 'status=' + r.status);

  r = await api(BASE, '/api/student/exam?pin=' + pin1 + '&studentId=01');
  t('已提交后 exam：submitted=true 且不返回 submittedScore', r.status === 200 && r.data.exam.submitted === true &&
    r.data.exam.submittedScore === undefined, JSON.stringify({ submitted: r.data.exam && r.data.exam.submitted }));

  /* manual 模式提交 + 一次机会 */
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, className: '测试一班', name: '王五', studentId: '03', manual: 1, seat: '1排1座', answers, elapsedSec: 30 } });
  t('manual 提交成功且响应不含分数', r.status === 200 && r.data.id && r.data.score === undefined && r.data.fullScore === undefined, JSON.stringify(r.data));
  const subWang = r.data.id;
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, className: '测试一班', name: '王五', studentId: '03', manual: 1, answers, elapsedSec: 40 } });
  t('manual 同 PIN 重复提交 → 409', r.status === 409, 'status=' + r.status);
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, className: '测试一班', name: '王五', studentId: '003', manual: 1, answers, elapsedSec: 40 } });
  t('manual 学号前导零视为同一人 → 409', r.status === 409, 'status=' + r.status);

  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin2, className: '其他班', name: '王五', studentId: '03', manual: 1, answers: { t2q1: 'A' }, elapsedSec: 5 } });
  t('换一场 PIN（教师2）可重新作答，响应不含分数', r.status === 200 && r.data.score === undefined, 'status=' + r.status);

  /* 延迟批改：教师端成绩照常存在 */
  r = await api(BASE, '/api/teacher/results', { token: T1 });
  const zhang = (r.data.results || []).find((s) => s.id === subZhang);
  t('教师端结果含直登答卷：客观题得分 3、简答题待批、needManual=true、满分 8',
    !!zhang && zhang.studentUid === '测试一班#1' && zhang.scores.p1q1 === 3 && zhang.scores.p1q2 === null &&
    zhang.needManual === true && zhang.score === 3 && zhang.fullScore === 8, JSON.stringify(zhang && { studentUid: zhang.studentUid, score: zhang.score, scores: zhang.scores }));
  const wangRec = (r.data.results || []).find((s) => s.id === subWang);
  t('manual 答卷 studentUid=null（名单外）', !!wangRec && wangRec.studentUid === null, JSON.stringify(wangRec && wangRec.studentUid));

  r = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T1, json: { id: subZhang, scores: { p1q2: 4 } } });
  t('教师批改后总分正确（3+4=7）且 needManual=false', r.status === 200 && r.data.result.score === 7 &&
    r.data.result.needManual === false && r.data.result.scoreSource.p1q2 === 'manual', JSON.stringify(r.data.result && { score: r.data.result.score, needManual: r.data.result.needManual }));

  /* 重启验证 PIN 与答卷持久化 */
  child.kill();
  await sleep(600);
  child = startServer();
  t('服务器再次重启', await waitUp());
  T1 = await login(CODE_T1);
  T2 = await login(CODE_T2);
  ADMIN = await adminLogin('admin', ADMIN_PASS);
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin1 } });
  t('重启后 PIN 仍有效', r.status === 200, 'status=' + r.status);
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin2 } });
  t('教师2 的 PIN 不串到教师1', r.status === 200 && JSON.stringify((r.data.classes || []).sort()) === JSON.stringify(['其他班']));

  r = await api(BASE, '/api/teacher/stop-pin', { method: 'POST', token: T1 });
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin1 } });
  t('教师1 停止后 PIN 立即失效', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin1, className: '测试一班', name: '钱七', studentId: '07', manual: 1, answers, elapsedSec: 5 } });
  t('停止后提交 → 409（考试已结束）', r.status === 409, 'status=' + r.status);
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: pin2 } });
  t('教师1 停止不影响教师2 的 PIN', r.status === 200);

  r = await api(BASE, '/api/teacher/results', { token: T1 });
  const wang2 = r.data.results.find((s) => s.id === subWang);
  t('答卷记录带 PIN/场次/试卷归属', wang2 && wang2.pin === pin1 && wang2.sessionId === session1 && wang2.paperName === '期末卷A');
  r = await api(BASE, '/api/teacher/results', { token: T2 });
  t('教师2 看不到教师1 的答卷', !r.data.results.some((s) => s.id === subZhang) && !r.data.results.some((s) => s.id === subWang));
  r = await api(BASE, '/api/teacher/results?class=' + encodeURIComponent('测试一班'), { token: T1 });
  t('按班级筛选', r.data.results.length === 3 && r.data.results.every((s) => s.className === '测试一班'),
    JSON.stringify(r.data.results.map((s) => s.id)));
  r = await api(BASE, '/api/teacher/results?session=' + session1, { token: T1 });
  const sessionIds = r.data.results.map((s) => s.id).sort();
  t('按场次筛选（直登 张小明 + manual 王五 共 2 份）', r.data.results.length === 2 &&
    sessionIds.join(',') === [subZhang, subWang].sort().join(','), sessionIds.join(','));

  /* ---------- v2 回归：AI 批改 ---------- */
  console.log('== 回归：AI 批改（教师端，延迟批改不影响）==');
  r = await api(BASE, '/api/teacher/ai-config', { token: T1 });
  t('AI 初始未配置', r.data && r.data.configured === false);
  r = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T1, json: { id: subWang, scores: { p1q2: null } } });
  t('AI 前：简答题待评分', r.status === 200 && r.data.result.scores.p1q2 === null && r.data.result.needManual === true);

  r = await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: {
    baseURL: AI_BASE, model: 'mock-model', key: 'test-key-12345678' } });
  t('配置 AI 后 configured=true 且不回传完整 key', r.data && r.data.configured === true && r.data.keyHint.indexOf('test') === 0 && r.data.keyHint.length < 12);

  r = await api(BASE, '/api/teacher/ai-grade', { method: 'POST', token: T1, json: { id: subWang } });
  const aiSub = r.data && r.data.submission;
  t('AI 批改：打分 4 分且落库', r.status === 200 && r.data.result.graded === 1 && aiSub.scores.p1q2 === 4, JSON.stringify(r.data && r.data.result));
  t('AI 批改：记录 aiScores 与来源 ai', aiSub.aiScores.p1q2 && aiSub.aiScores.p1q2.reason && aiSub.scoreSource.p1q2 === 'ai');
  t('AI 批改：needManual 变 false，总分更新', aiSub.needManual === false && aiSub.score === 7);

  r = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T1, json: { id: subWang, scores: { p1q2: 5 } } });
  t('教师手动改成 5 分', r.data.result.scores.p1q2 === 5 && r.data.result.scoreSource.p1q2 === 'manual');
  r = await api(BASE, '/api/teacher/ai-grade', { method: 'POST', token: T1, json: { id: subWang } });
  t('再次 AI 批改不覆盖人工分（跳过）', r.data.result.graded === 0 && r.data.submission.scores.p1q2 === 5);

  // 故障注入：AI 挂掉 → 保持待人工批改，不阻断
  r = await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: { baseURL: AI_BASE.replace('/v1', '') + '/broken/v1' } });
  r = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T1, json: { id: subWang, scores: { p1q2: null } } });
  r = await api(BASE, '/api/teacher/ai-grade', { method: 'POST', token: T1, json: { id: subWang } });
  t('AI 故障：该题保持待人工批改', r.status === 200 && r.data.result.failed === 1 && r.data.submission.scores.p1q2 === null, JSON.stringify(r.data && r.data.result));
  r = await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin2, className: '其他班', name: '孙八', studentId: '08', manual: 1, answers: { t2q1: 'A' }, elapsedSec: 3 } });
  t('AI 故障不影响学生提交（响应无分数）', r.status === 200 && r.data.score === undefined, 'status=' + r.status);

  // 批量：配置回正常 mock；待批共 4 份（王五卷、周九卷 + 迁移旧答卷 张三/李四；张小明卷已人工批完不参与）
  await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: { baseURL: AI_BASE } });
  r = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: { name: '批改测试卷', questions: [
    { id: 'bq1', no: 1, order: 1, type: 'short', stem: '简述', answer: '', points: 5 }
  ] } });
  const paper3 = r.data.paper.id;
  r = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: paper3 } });
  const pin3 = r.data.session.pin;
  await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: pin3, className: '测试二班', name: '周九', studentId: '9', manual: 1, answers: { bq1: '大概说一下' }, elapsedSec: 3 } });
  r = await api(BASE, '/api/teacher/ai-grade-all', { method: 'POST', token: T1 });
  t('AI 批改全部待批：处理 4 份、打分 4 题', r.status === 200 && r.data.summary.processed === 4 && r.data.summary.graded === 4, JSON.stringify(r.data && r.data.summary));

  /* ---------- 公共试卷库（全体教师共用） ---------- */
  console.log('== 公共试卷库 ==');
  r = await api(BASE, '/api/teacher/shared-papers', { token: T1 });
  t('公共库初始为空', r.status === 200 && r.data.papers.length === 0 && r.data.grades.length === 0);
  r = await api(BASE, '/api/teacher/shared-papers', { method: 'POST', token: T1, json: {
    name: '七上期末共享卷', grade: '七', title: '七年级上学期期末', questions: [
      { id: 'sq1', no: 1, order: 1, type: 'single', stem: '共享题1', options: [{ key: 'A', text: 'x' }], answer: 'A', points: 2 },
      { id: 'sq2', no: 2, order: 2, type: 'judge', stem: '共享题2', answer: '对', points: 2 }
    ] } });
  t('T1 存入公共库（带年级标签）', r.status === 200 && r.data.paper.name === '七上期末共享卷' && r.data.paper.ownerName === '谢晓杨' && r.data.paper.grade === '七', JSON.stringify(r.data && r.data.paper));
  const sharedId = r.data.paper.id;
  r = await api(BASE, '/api/teacher/shared-papers', { method: 'POST', token: T1, json: { name: '七上期末共享卷', grade: '七', questions: [] } });
  t('公共库空题 → 400', r.status === 400, 'status=' + r.status);
  r = await api(BASE, '/api/teacher/shared-papers', { token: T2 });
  t('T2 能看到公共卷与年级筛选项', r.status === 200 && r.data.papers.length === 1 && r.data.grades.includes('七'));
  r = await api(BASE, '/api/teacher/shared-papers?grade=' + encodeURIComponent('八'), { token: T2 });
  t('按年级筛选（八年级 → 空）', r.data.papers.length === 0);
  r = await api(BASE, '/api/teacher/shared-papers?grade=' + encodeURIComponent('七'), { token: T2 });
  t('按年级筛选（七年级 → 1 份）', r.data.papers.length === 1);
  r = await api(BASE, '/api/teacher/shared-papers/' + sharedId + '/delete', { method: 'POST', token: T2 });
  t('非上传者删除公共卷 → 403', r.status === 403, 'status=' + r.status);
  r = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T2, json: { paperId: sharedId, fromShared: true } });
  const sharedPin = r.data && r.data.session && r.data.session.pin;
  t('T2 直接发布公共卷（不经复制）→ 生成 PIN', /^\d{4}$/.test(sharedPin || ''), String(sharedPin));
  t('公共卷直发的 PIN 场次标题正确', r.data.session.paperName === '七上期末共享卷' && r.data.session.questionCount === 2);
  r = await api(BASE, '/api/student/pin-check', { method: 'POST', json: { pin: sharedPin } });
  t('公共卷 PIN 学生端可用且班级=T2 任教班级', r.status === 200 && JSON.stringify([...(r.data.classes || [])].sort()) === JSON.stringify(['其他班']), JSON.stringify(r.data && r.data.classes));
  await api(BASE, '/api/teacher/stop-pin', { method: 'POST', token: T2 });
  r = await api(BASE, '/api/teacher/shared-papers', { method: 'POST', token: T2, json: { copyFrom: sharedId } });
  t('T2 复制公共卷到自己名下（并载入草稿）', r.status === 200 && r.data.paper.name === '七上期末共享卷（副本）' && r.data.draft && r.data.draft.paperId === r.data.paper.id, JSON.stringify(r.data && r.data.paper && r.data.paper.name));
  r = await api(BASE, '/api/teacher/papers', { token: T2 });
  t('副本进入 T2 个人试卷库（2 份：教师2的卷+副本）', r.data.papers.length === 2, JSON.stringify(r.data.papers.map((p) => p.name)));
  r = await api(BASE, '/api/teacher/shared-papers/' + sharedId + '/delete', { method: 'POST', token: T1 });
  t('上传者可删除公共卷', r.status === 200);
  r = await api(BASE, '/api/teacher/shared-papers', { token: T1 });
  t('删除后公共库为空（副本不受影响）', r.data.papers.length === 0);

  /* ---------- AI 解析试卷（本地优先 → AI 兜底） ---------- */
  console.log('== AI 解析试卷 ==');
  // 本地解析增强：原卷漏号（题干直接跟在带答案题后）+ 折行续行不误伤
  const missingNoText = '46. IP地址主要由网络号和主机号两部分组成。（对）\n路由器根据源IP地址选择路径。（错）\n49. 加密软件能防止所有数据泄露。（错）';
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: missingNoText } });
  t('本地解析：漏号题自动补号（46/47/49 三题）', r.status === 200 && r.data.source === 'local' && r.data.questions.length === 3 &&
    r.data.questions[1].no === 47 && r.data.questions[1].answer === '错' && /路由器/.test(r.data.questions[1].stem), JSON.stringify(r.data && r.data.questions.map((q) => [q.no, q.answer])));
  const wrapText = '5. 简述分组传输的工作原理，\n要点是数据分包传输。（对）\n6. 下列说法正确的是（A）\n这是第6题的补充说明文字，行尾没有答案括号\nA. 甲\nB. 乙\n答案：A';
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: wrapText } });
  t('本地解析：折行答案归入本题、无答案续行不误判新题', r.status === 200 && r.data.questions.length === 2 &&
    r.data.questions[0].no === 5 && r.data.questions[0].answer === '对' && /分组传输/.test(r.data.questions[0].stem) && /要点是/.test(r.data.questions[0].stem) &&
    r.data.questions[1].no === 6 && /补充说明/.test(r.data.questions[1].stem), JSON.stringify(r.data && r.data.questions.map((q) => [q.no, q.answer, q.stem])));
  const unformattedText = '第一小题 CPU 的中文全称。答 中央处理器\n第二小题 说出两种输入设备。答 键盘;鼠标';
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText } });
  t('本地解析失败 → 自动 AI 兜底（source=ai）', r.status === 200 && r.data.source === 'ai' && r.data.aiFallback === true, JSON.stringify({ status: r.status, source: r.data && r.data.source }));
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText } });
  const aiQs = (r.data && r.data.questions) || [];
  t('AI 解析：跳过空题干，得 3 题', aiQs.length === 3, 'len=' + aiQs.length);
  t('AI 解析：答案归一，忽略 AI 编造的分值', aiQs[0] && aiQs[0].answer === 'A' && aiQs[0].points === null && aiQs[0].options[0].key === 'A', JSON.stringify(aiQs[0]));
  t('AI 解析：无 type 按答案推断 judge 并补判断选项', aiQs[1] && aiQs[1].type === 'judge' && aiQs[1].answer === '对' && aiQs[1].options.length === 2, JSON.stringify(aiQs[1]));
  t('AI 解析：非法 type 回退 short，未标分留空', aiQs[2] && aiQs[2].type === 'short' && aiQs[2].points === null, JSON.stringify(aiQs[2]));

  const formattedText = '1. 1+1=?（ ）\nA. 2\nB. 3\n答案：A';
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: formattedText, ai: 1 } });
  t('强制 ai=1：本地可解析也直接走 AI', r.status === 200 && r.data.source === 'ai' && r.data.aiFallback === undefined && r.data.questions.length === 3, JSON.stringify({ source: r.data && r.data.source, n: r.data && r.data.questions && r.data.questions.length }));
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: formattedText } });
  t('默认本地优先：格式正确文本走本地解析（source=local）', r.status === 200 && r.data.source === 'local' && r.data.questions.length === 1 && r.data.questions[0].answer === 'A', JSON.stringify(r.data && r.data.source));

  // AI 故障兜底
  await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: { baseURL: AI_BASE.replace('/v1', '') + '/broken/v1' } });
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText } });
  t('本地失败 + AI 故障 → 明确报错不崩溃', r.status >= 400 && /AI 解析/.test((r.data && r.data.error) || ''), r.status + ' ' + JSON.stringify(r.data));
  // AI 未配置
  await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: { baseURL: '', model: '' } });
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText } });
  t('本地失败 + AI 未配置 → 引导去「AI 批改设置」', r.status === 400 && /AI 批改设置/.test((r.data && r.data.error) || ''), JSON.stringify(r.data));
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText, ai: 1 } });
  t('强制 AI 但未配置 → 400 明确提示', r.status === 400 && /AI 批改设置/.test((r.data && r.data.error) || ''), JSON.stringify(r.data));
  await api(BASE, '/api/teacher/ai-config', { method: 'POST', token: T1, json: { baseURL: AI_BASE, model: 'mock-model' } });
  r = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: unformattedText } });
  t('AI 配置恢复后兜底可用', r.status === 200 && r.data.source === 'ai', JSON.stringify(r.data && r.data.source));

  /* ---------- 按班级查看：未参加学生（在年度升级前执行） ---------- */
  const absencePaper = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: {
    name: '缺考统计试卷', questions: [{ id: 'aq1', no: 1, order: 1, type: 'single', stem: '缺考统计题', options: [{ key: 'A', text: 'A' }], answer: 'A', points: 100 }]
  } });
  const absencePin = (await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: absencePaper.data.paper.id } })).data.session.pin;
  const absenceClass = '测试一班';
  await api(BASE, '/api/teacher/classes', { method: 'POST', token: T1, json: { classes: [absenceClass] } });
  await api(BASE, '/api/student/submit', { method: 'POST', json: {
    pin: absencePin, studentId: '01', className: absenceClass, name: '张小明', answers: { aq1: 'A' }, elapsedSec: 1 } });
  r = await api(BASE, '/api/teacher/results?class=' + encodeURIComponent(absenceClass), { token: T1 });
  t('按班级查看：本场已考 + 未参加标记', r.status === 200 && r.data.results.some(s => s.name === '张小明' && s.pin === absencePin) &&
    r.data.rosterStudents.length === 2 && r.data.rosterStudents.some(s => s.name === '李小红' && s.absent) &&
    r.data.rosterStudents.some(s => s.name === '王小刚' && s.absent),
    JSON.stringify({ results: r.data.results.map(x => x.name), roster: r.data.rosterStudents }));
  await api(BASE, '/api/teacher/stop-pin', { method: 'POST', token: T1 });
  const ended = await api(BASE, '/api/teacher/results?class=' + encodeURIComponent(absenceClass), { token: T1 });
  const visible = ended.data.results.concat(ended.data.rosterStudents);
  t('考后按班级查看仍保留已交学生且补齐未参加学生', ended.status === 200 && visible.length >= 3 && visible.filter(x => x.absent).length === 2 &&
    visible.some(s => s.name === '张小明' && !s.absent), JSON.stringify({results: ended.data.results.map(x=>x.name), absent: ended.data.rosterStudents.map(x=>x.name)}));
  await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: absencePaper.data.paper.id } });
  r = await api(BASE, '/api/teacher/results?class=' + encodeURIComponent('__all__'), { token: T1 });
  t('全部班级不生成未参加名单', r.status === 200 && !r.data.rosterStudents.length);
  await api(BASE, '/api/teacher/classes', { method: 'POST', token: T1, json: { classes: ['测试一班', '测试二班'] } });

  /* ---------- 原卷分值：不配分、不均分、不调用 AI 配分 ---------- */
  const originalStore = fs.readFileSync(path.join(APP, 'data', 'store.json'), 'utf8');
  const parseText = text => api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text } });
  const marked = await parseText('一、单选题（每题1.5分）\n1. 甲（A）\nA. 甲\nB. 乙\n2. 乙（B）\nA. 甲\nB. 乙\n二、简答题\n1. 描述流程（16分）\n（1）分析输入\n（2）分析输出');
  t('原卷分值：每题1.5分保留小数，大题16分保留', marked.data.questions[0].points === 1.5 && marked.data.questions[1].points === 1.5 && marked.data.questions[2].points === 16);
  t('原卷分值：16分大题的未标分小题留空，不擅自均分8+8', marked.data.questions[2].parts.every(p => p.points === null));
  const minutes = await parseText('1. 设备工作30分钟，请简述过程\n一、单选题（建议每题2分钟）\n2. 选择正确项\nA. 甲\nB. 乙\n3. 填写____和____（每空2分钟）\n4. 写出两点（2分），说明用途（3分）');
  t('原卷分值：分钟不当分值、同行多个分值求和', minutes.data.questions[0].points === null && minutes.data.questions[1].points === null && minutes.data.questions[2].points === null && minutes.data.questions[3].points === 5);
  const zero = await parseText('1. 线下制作（0分）');
  t('原卷标注0分：保留0分', zero.data.questions[0].points === 0);
  const removed = await api(BASE, '/api/teacher/suggest-points', { method: 'POST', token: T1, json: { questions: marked.data.questions } });
  t('AI 配分接口已移除', removed.status === 404);
  const forced = await api(BASE, '/api/teacher/parse', { method: 'POST', token: T1, json: { text: '一、单选题（每题3分）\n1. CPU是什么（A）\nA. 甲\nB. 乙', ai: 1 } });
  t('AI 解析不能改分：AI返回2.5分，最终按原卷3分', forced.data.questions[0].points === 3);
  t('AI 解析不能编分：原卷无对应标分项留空', forced.data.questions.slice(1).every(q => q.points === null));
  const editSource = fs.readFileSync(path.join(ROOT, 'public', 'js', 'teacher-edit.js'), 'utf8');
  t('编辑页无AI配分函数或请求', !/suggestPoints|suggest-points|分值建议/.test(editSource));
  const sampleDir = path.join(ROOT, '..', '七年级');
  if (fs.existsSync(sampleDir)) {
    for (const filename of fs.readdirSync(sampleDir).filter(f => /(?:试题和答案版-优化版|试题和答案版-问卷星导入版)\.docx$/.test(f))) {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(path.join(sampleDir, filename))]), filename);
      const parsed = await fetch(BASE + '/api/teacher/parse', { method: 'POST', headers: { Authorization: 'Bearer ' + T1 }, body: form });
      const { questions, source } = await parsed.json();
      const optimized = filename.includes('优化版');
      t('实卷原分保留：' + filename, parsed.ok && source === 'local' && questions.length === 55 && questions.every(q => q.answer) &&
        (optimized ? questions.slice(0, 40).every(q => q.points === 1.5) && questions.reduce((sum, q) => sum + q.points, 0) === 100 : questions.every(q => q.points === null)));
    }
  }
  t('解析不写入草稿或试卷', fs.readFileSync(path.join(APP, 'data', 'store.json'), 'utf8') === originalStore);

  /* ---------- 复杂大题 DOCX 导入、子问结构、图片表格锚点与删除隔离 ---------- */
  console.log('== 复杂大题 DOCX 与复合题块 ==');
  const hasSecretKeys = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasSecretKeys);
    for (const k of Object.keys(node)) {
      if (k === 'answer' || k === 'answers' || k === 'analysis' || k === 'rubric' || k === 'answerHint') return true;
      if (hasSecretKeys(node[k])) return true;
    }
    return false;
  };
  const grade6File = path.join(ROOT, '..', '六年级', '2.2025年秋季学期  预备年级  期末测试（有答案）.docx');
  if (fs.existsSync(grade6File)) {
    const fd6 = new FormData();
    fd6.append('file', new Blob([fs.readFileSync(grade6File)]), '2.2025年秋季学期  预备年级  期末测试（有答案）.docx');
    const res6 = await fetch(BASE + '/api/teacher/parse', { method: 'POST', headers: { Authorization: 'Bearer ' + T1 }, body: fd6 });
    const d6 = await res6.json();
    const q6 = d6.questions || [];
    t('六年级目标卷解析：共 23 道大题、总分 100（不把小问乱拆）', res6.ok && d6.source === 'local' && q6.length === 23 &&
      q6.reduce((s, q) => s + q.points, 0) === 100, 'len=' + q6.length);
    t('六年级目标卷：前 10 单选 + 中 10 判断全部保留正确答案',
      q6.slice(0, 10).every(q => q.type === 'single' && /^[A-D]$/.test(q.answer)) &&
      q6.slice(10, 20).every(q => q.type === 'judge' && (q.answer === '对' || q.answer === '错')));
    const q21 = q6[20], q22 = q6[21], q23 = q6[22];
    t('第三部分第 1 大题（收费 12 分）：拆出 2 个可独立编辑的小题且流程图挂在小题 2',
      q21 && q21.points === 12 && Array.isArray(q21.parts) && q21.parts.length === 2 &&
      q21.parts[0].points === 6 && /或/.test(q21.parts[0].answer) &&
      q21.parts[1].points === 6 && q21.parts[1].images.length === 1 && /门票5元/.test(q21.parts[1].answer));
    const tbl22 = (q22 && q22.parts && q22.parts[0] && q22.parts[0].content || []).find(b => b.type === 'table');
    t('第三部分第 2 大题（空调 16 分）：拆出 2 个小题，小题 1 保留 Word 表格并挖空红字答案',
      q22 && q22.points === 16 && Array.isArray(q22.parts) && q22.parts.length === 2 &&
      q22.parts.every(p => p.points === null) &&
      tbl22 && tbl22.rows.length === 3 && tbl22.rows[1][0].text === '____' && tbl22.rows[1][6].text === '环境温度发生变化' &&
      tbl22.rows[2][0].text === '温度传感器' && /反馈/.test(q22.parts[1].answer) && /闭环控制系统/.test(q22.parts[1].answer));
    t('第四部分实践大题（32 分）：拆出 7 分流程图小题 + 25 分 Linkboy 实操小题，完全去除得分点/解析且排除文末说明图',
      q23 && q23.points === 32 && Array.isArray(q23.parts) && q23.parts.length === 2 &&
      q23.parts[0].points === 7 && q23.parts[0].images.length === 1 && /24/.test(q23.parts[0].answer) &&
      q23.parts[1].points === 25 && q23.parts[1].offlineWork === true &&
      !JSON.stringify(q23).includes('得分点') && !JSON.stringify(q23).includes('极域'));

    // 保存草稿与试卷 → 发布 → 验证删除大题/删除大题内小题仅在保存后生效，且不影响已发布快照
    await api(BASE, '/api/teacher/draft', { method: 'POST', token: T1, json: { title: '六年级期末测试', questions: q6 } });
    const p6Res = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: { name: '六年级期末卷', title: '六年级期末测试', questions: q6 } });
    const p6Id = p6Res.data.paper.id;
    t('保存原卷大题16分且小题仍留空', p6Res.data.paper.fullScore === 100);
    const blocked6 = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: p6Id } });
    t('缺分小题在发布前提示教师填写', blocked6.status === 400 && /未填写分值/.test(blocked6.data.error));
    // 以下8+8分由测试显式模拟教师填写，解析器不会分配。
    const assigned6 = JSON.parse(JSON.stringify(q6));
    assigned6[21].parts.forEach(p => { p.points = 8; });
    await api(BASE, '/api/teacher/papers/' + p6Id, { method: 'POST', token: T1, json: { questions: assigned6 } });
    const pub6 = await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: p6Id } });
    const pin6 = pub6.data.session.pin;
    const draftBefore = await api(BASE, '/api/teacher/draft', { token: T1 });
    t('删除前草稿为 23 题', draftBefore.data.draft.questions.length === 23);

    // 模拟教师删除第 23 大题内的第 2 小题（Linkboy 25分），并把第 1 小题改为单选题保存
    const editedQs = JSON.parse(JSON.stringify(q6));
    editedQs[22].parts.splice(1, 1); // 删除小题 2
    editedQs[22].parts[0] = {
      ...editedQs[22].parts[0],
      type: 'single',
      options: [{ key: 'A', text: '24、检测到温度>30、停止' }, { key: 'B', text: '30、停止、24' }],
      answer: 'A',
      points: 7
    };
    const p6Edited = await api(BASE, '/api/teacher/papers', { method: 'POST', token: T1, json: { name: '六年级删小题卷', title: '六年级删小题测试', questions: editedQs } });
    t('删除大题内 Linkboy 小题并保存后：大题只剩 1 小题，整卷满分自动重算为 75 分',
      p6Edited.status === 200 && p6Edited.data.paper.fullScore === 75);

    // 模拟教师在编辑页删除整道第 22 题后点「保存草稿」
    const trimmedQs = q6.filter((_, idx) => idx !== 21);
    await api(BASE, '/api/teacher/draft', { method: 'POST', token: T1, json: { title: '六年级期末测试', questions: trimmedQs } });
    const draftAfter = await api(BASE, '/api/teacher/draft', { token: T1 });
    t('删除整道大题并保存草稿后变为 22 题且 order 重排', draftAfter.data.draft.questions.length === 22 && draftAfter.data.draft.questions[21].order === 22);
    // 已发布的考试与已保存试卷不受草稿删除影响
    const stuExam6 = await api(BASE, '/api/student/exam?pin=' + pin6 + '&studentId=01');
    t('草稿删除不影响已发布考试（学生端仍拿到 23 题、小题含表格与图片、无答案泄露）',
      stuExam6.status === 200 && stuExam6.data.exam.questions.length === 23 &&
      stuExam6.data.exam.questions[20].parts[1].images.length === 1 &&
      stuExam6.data.exam.questions[21].parts[0].content.some(b => b.type === 'table') &&
      !hasSecretKeys(stuExam6.data.exam) && !JSON.stringify(stuExam6.data.exam).includes('得分点'));
    await api(BASE, '/api/teacher/stop-pin', { method: 'POST', token: T1 });
  }

  // 复合子问大题（parts 选择题 + Linkboy 离线实操子问）全链路验证
  const compoundPaper = await api(BASE, '/api/teacher/papers', {
    method: 'POST', token: T1,
    json: {
      name: '复合大题验证卷',
      title: '复合大题测试',
      questions: [
        { id: 'cq1', no: 1, type: 'single', stem: '基础单选题', options: [{ key: 'A', text: '对项' }, { key: 'B', text: '错项' }], answer: 'A', points: 10 },
        {
          id: 'cq2', no: 2, type: 'short', sectionTitle: '四、实践题（共28分）',
          stem: '制作智能温控风扇系统',
          content: [{ type: 'text', text: '制作智能温控风扇系统' }],
          parts: [
            { id: 'cq2_p1', no: 1, type: 'single', stem: '①处填（ ）', options: [{ key: 'A', text: '25℃' }, { key: 'C', text: '20℃' }], answer: 'C', points: 4 },
            { id: 'cq2_p2', no: 2, type: 'short', stem: '请使用linkboy完成制作', options: [], answer: '', analysis: '得分点：接线4分', points: 24, manualOnly: true, offlineWork: true }
          ]
        }
      ]
    }
  });
  t('复合大题保存：父题总分自动汇总为 28，整卷满分 38', compoundPaper.status === 200 && compoundPaper.data.paper.fullScore === 38);
  const cPin = (await api(BASE, '/api/teacher/publish', { method: 'POST', token: T1, json: { paperId: compoundPaper.data.paper.id } })).data.session.pin;
  const cStuExam = await api(BASE, '/api/student/exam?pin=' + cPin + '&studentId=01');
  t('复合大题学生取卷：返回 parts 结构与 offlineWork 标记，递归无 answer/analysis 泄露',
    cStuExam.status === 200 && cStuExam.data.exam.questions[1].parts.length === 2 &&
    cStuExam.data.exam.questions[1].parts[1].offlineWork === true && !hasSecretKeys(cStuExam.data.exam));
  const cSub = await api(BASE, '/api/student/submit', {
    method: 'POST',
    json: { pin: cPin, studentId: '01', answers: { cq1: 'A', cq2_p1: 'C', cq2_p2: '' }, elapsedSec: 12 }
  });
  t('复合大题学生提交成功', cSub.status === 200);
  const cRes1 = (await api(BASE, '/api/teacher/results', { token: T1 })).data.results.find(x => x.id === cSub.data.id);
  t('复合大题判分：客观子问自动得 10+4=14 分，Linkboy 子问待人工批改，满分 38',
    cRes1 && cRes1.score === 14 && cRes1.fullScore === 38 && cRes1.scores.cq2_p1 === 4 && cRes1.scores.cq2_p2 === null && cRes1.needManual === true);
  const cAi = await api(BASE, '/api/teacher/ai-grade', { method: 'POST', token: T1, json: { id: cSub.data.id } });
  t('AI 批改自动跳过 offlineWork 实操子问（留给教师手工打分）',
    cAi.status === 200 && cAi.data.result.graded === 0 && cAi.data.submission.scores.cq2_p2 === null);
  const cGrade = await api(BASE, '/api/teacher/grade', { method: 'POST', token: T1, json: { id: cSub.data.id, scores: { cq2_p2: 20 } } });
  t('教师给实操子问手工打 20 分后总分更新为 34/38 且 needManual=false',
    cGrade.status === 200 && cGrade.data.result.score === 34 && cGrade.data.result.needManual === false);
  await api(BASE, '/api/teacher/stop-pin', { method: 'POST', token: T1 });
  await api(BASE, '/api/teacher/delete-submission', { method: 'POST', token: T1, json: { id: cSub.data.id } });

  /* ---------- v3：年度升级（幂等） ---------- */
  console.log('== v3：年度升级 ==');
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('九年级(1)班'), { token: ADMIN });
  t('升级前：九年级(1)班 2 人在读', r.data.total === 2 && r.data.students.every((s) => s.active === true), JSON.stringify(r.data.total));
  r = await api(BASE, '/api/admin/upgrade-year', { method: 'POST', token: ADMIN });
  t('第一次升级：2025 → 2026，毕业 2 人、平移 5 人', r.status === 200 && r.data.from === ROSTER_YEAR && r.data.to === ROSTER_YEAR + 1 &&
    r.data.graduatedCount === 2 && r.data.updatedCount === 5, JSON.stringify(r.data));
  const promoted = r.data.promoted || {};
  t('升级映射：六年级(1)班→七年级(1)班、七→八、八→九、二→三',
    Object.keys(promoted).length === 4 &&
    promoted['六年级(1)班'] === '七年级(1)班' && promoted['七年级(1)班'] === '八年级(1)班' &&
    promoted['八年级(1)班'] === '九年级(1)班' && promoted['二年级(1)班'] === '三年级(1)班', JSON.stringify(promoted));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('三年级(1)班'), { token: ADMIN });
  t('二年级(1)班学生升入三年级(1)班（grade=3）', r.data.total === 1 && r.data.students[0].name === '庚甲' && r.data.students[0].grade === 3, JSON.stringify(r.data.students));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('二年级(1)班'), { token: ADMIN });
  t('原二年级(1)班已无人', r.data.total === 0);
  r = await api(BASE, '/api/admin/roster?q=' + encodeURIComponent('己甲'), { token: ADMIN });
  t('九年级学生毕业归档：active=false + graduatedYear=2026', r.data.total === 1 &&
    r.data.students[0].active === false && r.data.students[0].graduatedYear === ROSTER_YEAR + 1, JSON.stringify(r.data.students[0]));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('七年级(1)班'), { token: ADMIN });
  t('六年级(1)班学生升入七年级(1)班（grade=7）', r.data.total === 2 &&
    r.data.students.every((s) => s.grade === 7 && (s.name === '陈甲' || s.name === '陈乙')), JSON.stringify(r.data.students.map((s) => s.name)));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('九年级(1)班'), { token: ADMIN });
  t('九年级(1)班 = 升入的戊甲（在读）+ 毕业的己甲己乙', r.data.total === 3 &&
    r.data.students.filter((s) => s.active === true).length === 1 && r.data.students[0].name === '戊甲', JSON.stringify(r.data.students.map((s) => s.name + (s.active ? '(在读)' : '(毕业)'))));
  r = await api(BASE, '/api/teacher/me', { token: T1 });
  t('升级产生的新班级注册进教师可选班级', ['七年级(1)班', '八年级(1)班', '九年级(1)班', '三年级(1)班'].every((c) => (r.data.allClasses || []).includes(c)),
    JSON.stringify(r.data.allClasses));
  r = await api(BASE, '/api/admin/overview', { token: ADMIN });
  t('升级后 overview：学年 2026、在读 9 / 总 11', r.data.academicYear === ROSTER_YEAR + 1 &&
    r.data.counts.students.active === ROSTER_TOTAL - 2 && r.data.counts.students.total === ROSTER_TOTAL, JSON.stringify(r.data.counts.students));

  r = await api(BASE, '/api/admin/upgrade-year', { method: 'POST', token: ADMIN });
  t('第二次升级：alreadyDone=true（幂等）', r.status === 200 && r.data.alreadyDone === true && r.data.academicYear === ROSTER_YEAR + 1, JSON.stringify(r.data));
  r = await api(BASE, '/api/admin/roster?class=' + encodeURIComponent('七年级(1)班'), { token: ADMIN });
  t('幂等：数据不再变化（七年级(1)班仍 2 人、grade=7）', r.data.total === 2 && r.data.students.every((s) => s.grade === 7));
  r = await api(BASE, '/api/admin/overview', { token: ADMIN });
  t('幂等：学年仍为 2026', r.data.academicYear === ROSTER_YEAR + 1);

  /* ---------- 前端安全与旧接口 ---------- */
  console.log('== 前端安全 + 兼容性 ==');
  let leak = false;
  const walk = (dir) => {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.js$|\.html$/.test(f) && /apikey/i.test(fs.readFileSync(p, 'utf8'))) leak = true;
    }
  };
  walk(path.join(APP, 'public'));
  t('前端源码搜不到 apiKey（大小写不敏感）', !leak);

  r = await api(BASE, '/api/student/classes');
  t('旧接口 /api/student/classes 已下线（404）', r.status === 404, 'status=' + r.status);
  r = await api(BASE, '/api/teacher/exam', { token: T1 });
  t('旧接口 /api/teacher/exam 已下线（404）', r.status === 404, 'status=' + r.status);
  r = await api(BASE, '/api/info');
  t('首页信息接口正常（version=3）', r.status === 200 && r.data.port === PORT && r.data.version === 3);

  let storeRaw = {};
  try { storeRaw = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'store.json'), 'utf8')); } catch (e) { /* ignore */ }
  t('store.json 结构版本保持为 2（v3 未改变存储结构）', storeRaw.version === 2, String(storeRaw.version));
  page = await raw(BASE, '/admin.html');
  t('管理端静态页 /admin.html 可访问', page.status === 200 && page.ct.indexOf('text/html') === 0, 'status=' + page.status);

  /* ---------- 清理 ---------- */
  child.kill();
  aiServer.close();
  await sleep(300);
  fs.rmSync(TMP, { recursive: true, force: true });

  console.log('\n==============================');
  console.log('通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) { failures.forEach((f) => console.log('  ✗ ' + f)); process.exit(1); }
  console.log('全部通过 ✔');
}

main().catch((e) => { console.error('测试执行异常：', e); console.error('（隔离副本保留在 ' + TMP + ' 以便排查）'); process.exit(1); });
