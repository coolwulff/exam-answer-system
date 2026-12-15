'use strict';
/**
 * 题库解析与自动判分。
 * 支持的 Word / 纯文本写法见「使用说明.md」。
 */

const TYPE_LABELS = {
  single: '单选题',
  multiple: '多选题',
  judge: '判断题',
  fill: '填空题',
  short: '简答题'
};

const DEFAULT_POINTS = { single: 2, multiple: 4, judge: 2, fill: 3, short: 5 };

const TYPE_MARKERS = [
  ['multiple', /多项选择题?|多选题|多选项|不定项选择题?/],
  ['single', /单项选择题?|单选题?/],
  ['judge', /判断题?|是非题?/],
  ['fill', /填空题?/],
  ['short', /简答题?|问答题?|主观题?/]
];

const JUDGE_MAP = {
  '对': '对', '正确': '对', '√': '对', 'T': '对', 'TRUE': '对', 'Y': '对', 'YES': '对', '是': '对', 'A': '对',
  '错': '错', '错误': '错', '×': '错', '✗': '错', 'X': '错', 'F': '错', 'FALSE': '错', 'N': '错', 'NO': '错', '否': '错', 'B': '错'
};

function normJudge(v) {
  if (v === undefined || v === null) return '';
  const s = String(v).trim().toUpperCase();
  return JUDGE_MAP[s] || String(v).trim();
}

function letters(str) {
  return [...new Set(String(str || '').toUpperCase().replace(/[^A-H]/g, '').split(''))].sort().join('');
}

function cleanStem(raw) {
  return String(raw || '')
    .replace(/【[^】]{0,12}(?:单选题?|多选题?|判断题?|填空题?|简答题?|问答题?|选择题|\d+(?:\.\d+)?分)[^】]{0,12}】/g, ' ')
    .replace(/\[[^\]]{0,12}(?:单选题?|多选题?|判断题?|填空题?|简答题?|问答题?|选择题|\d+(?:\.\d+)?分)[^\]]{0,12}\]/g, ' ')
    .replace(/\([^)]{0,10}分\)|（[^）]{0,10}分）/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectType(q, explicit) {
  if (explicit) {
    if (explicit === 'single' || explicit === 'multiple') {
      return letters(q.answer).length > 1 ? 'multiple' : explicit;
    }
    return explicit;
  }
  if (q.options.length >= 2) {
    return letters(q.answer).length > 1 ? 'multiple' : 'single';
  }
  if (q.answer && (JUDGE_MAP[String(q.answer).trim().toUpperCase()] || /判断题/.test(q.rawStem))) return 'judge';
  if (q.answer) return 'fill';
  return 'short';
}

/** 一行里可能写多个选项，例如：A. 苹果   B. 香蕉   C. 橘子 */
function inlineOptions(line) {
  const re = /(?:^|\s)([A-Ha-h])\s*[.、．:：)）]\s*/g;
  const marks = [];
  let m;
  while ((m = re.exec(line))) marks.push({ key: m[1].toUpperCase(), start: m.index, end: re.lastIndex });
  if (!marks.length) return [];
  return marks
    .map((mk, i) => ({ key: mk.key, text: line.slice(mk.end, marks[i + 1] ? marks[i + 1].start : line.length).trim() }))
    .filter((o) => o.text);
}

/**
 * 把一行行文字解析成题目数组。
 *
 * 支持的答案写法（按优先级）：
 *   1. 独立答案行：答案：B / 参考答案：ABD
 *   2. 题干行内嵌：……？（ C ）……（ ABC ）……（ 对 ）
 *   3. 文末答案总表：一、单项选择题（1-40）：1.C  2.B  ……
 *   4. 文末逐题解析：第1题【C】：……
 * 分值优先级：题干内嵌（每空X分×空数 / (2分)）> 节标题（每题X分）> 题型默认分。
 */
function parseQuestions(lines) {
  const questions = [];
  const answerTable = {}; // 卷面题号 → 答案（来自文末答案表/逐题解析）
  let current = null;
  let pendingSectionType = null;
  let pendingSectionPoints = null;

  const sectionRe = /^\s*[一二三四五六七八九十]+\s*[、.．]\s*(.+)$/;
  const questionRe = /^\s*(?:(\d{1,3})\s*[.、．)）:：]\s*|(?:[（(]\s*(\d{1,3})\s*[）)]\s*))(.+)$/;
  const optionRe = /^\s*([A-Ha-h])\s*[.、．:：)）]\s*(.*)$/;
  const answerRe = /^\s*(?:参考答案|正确答案|标准答案|答案|答)\s*[:：]?\s*(.*)$/;
  const analysisRe = /^\s*(?:答案解析|解析|说明)\s*[:：]?\s*(.*)$/;
  // 题干行尾内嵌答案：（ C ）/ (ABC) / （ 对 ）/（√），括号后只允许空白
  const tailAnswerRe = /[（(]\s*((?:[A-Ha-h]{1,8}|对|错|√|×|✓|✗|T|F|Y|N|TRUE|FALSE))\s*[）)]\s*$/i;
  // 文末答案总表行：同一行里出现 ≥2 组「数字. 答案」
  const tableCellRe = /(\d{1,3})\s*[.、．]\s*([A-Ha-h]{1,8}|对|错|√|×)/g;
  // 文末逐题解析行：≥2 组「第N题【X】」
  const explainCellRe = /第(\d{1,3})\s*题\s*[【\[]\s*([A-Ha-h]{1,8}|对|错|√|×)\s*[】\]]/g;
  // 附注/参考答案分节行（其后通常是答案表与解析）
  const annexRe = /^\s*(?:附[:：\s]|附注|评分标准|参考答案.{0,8}(?:与|及)|答案汇总|答案速查)/;

  const collectAnswerMap = (line, re) => {
    const map = {};
    let m;
    re.lastIndex = 0;
    let count = 0;
    while ((m = re.exec(line))) { map[Number(m[1])] = m[2]; count++; }
    return count >= 2 ? map : null;
  };

  /** 题干里显式标注的题型（如「1. （单选题）……」） */
  const markedOf = (body) => {
    for (const [type, re] of TYPE_MARKERS) {
      if (re.test(body)) return type;
    }
    return null;
  };

  const flush = () => {
    if (!current) return;
    current.rawStem = current.stemLines.join('\n').trim();
    current.stem = cleanStem(current.rawStem);
    // 题干行尾内嵌答案（独立「答案：」行优先；未设置时才采用）
    if (!current.answer && current.inlineAnswer) current.answer = current.inlineAnswer;
    const pointMatch = current.rawStem.match(/(\d+(?:\.\d+)?)\s*分/);
    current.type = detectType(current, current.explicitType);

    if (current.type === 'judge' && current.options.length === 0) {
      current.options = [
        { key: 'A', text: '正确' },
        { key: 'B', text: '错误' }
      ];
    }
    if (current.type === 'judge') {
      current.answer = normJudge(current.answer) || '';
    } else if (current.type === 'single' || current.type === 'multiple') {
      current.answer = letters(current.answer);
    } else {
      current.answer = String(current.answer || '').trim();
    }
    const perBlank = current.rawStem.match(/每空\s*(\d+(?:\.\d+)?)\s*分/);
    const blankCount = (current.rawStem.match(/_{2,}/g) || []).length;
    if (perBlank && blankCount > 0) {
      current.points = Number(perBlank[1]) * blankCount;
    } else if (pointMatch) {
      current.points = Number(pointMatch[1]);
    } else if (current.sectionPoints) {
      current.points = current.sectionPoints;
    } else {
      current.points = DEFAULT_POINTS[current.type];
    }

    delete current.stemLines;
    delete current.rawStem;
    delete current.explicitType;
    delete current.inlineAnswer;
    delete current.sectionPoints;
    questions.push(current);
    current = null;
  };

  for (const rawLine of lines) {
    const line = String(rawLine).replace(/\u3000/g, ' ').trim();
    if (!line) continue;

    // 文末附注分节行（参考答案 / 解析区开始）：当前题收尾，后续行不再进入题干
    if (annexRe.test(line)) {
      flush();
      continue;
    }

    // 文末答案总表：一、单项选择题（1-40）：1.C  2.B  ……
    const tableMap = collectAnswerMap(line, tableCellRe);
    if (tableMap) {
      Object.assign(answerTable, tableMap);
      continue;
    }
    // 文末逐题解析：第1题【C】：……
    const explainMap = collectAnswerMap(line, explainCellRe);
    if (explainMap) {
      Object.assign(answerTable, explainMap);
      continue;
    }

    // 章节标题：一、单选题（共10题，每题2分）——节级题型与分值持续到下一节
    const section = line.match(sectionRe);
    if (section) {
      pendingSectionType = null;
      for (const [type, re] of TYPE_MARKERS) {
        if (re.test(section[1])) { pendingSectionType = type; break; }
      }
      const perQ = section[1].match(/每题\s*(\d+(?:\.\d+)?)\s*分/);
      pendingSectionPoints = perQ ? Number(perQ[1]) : null;
      continue;
    }

    const qm = line.match(questionRe);
    if (qm) {
      flush();
      const no = Number(qm[1] || qm[2]);
      let body = qm[3];
      // 题干行尾内嵌答案：（ C ）/（ ABC ）/（ 对 ）
      const tail = body.match(tailAnswerRe);
      current = {
        id: 'q' + no + '_' + questions.length,
        no,
        stemLines: [tail ? body.slice(0, tail.index) : body],
        options: [],
        answer: '',
        analysis: '',
        inlineAnswer: tail ? tail[1] : '',
        explicitType: markedOf(body) || pendingSectionType,
        points: DEFAULT_POINTS.single,
        sectionPoints: pendingSectionPoints
      };
      // 节级题型/分值持续到下一个节标题（不逐题消费），保证节内每题都继承
      continue;
    }

    if (!current) continue;

    if (optionRe.test(line)) {
      const opts = inlineOptions(line);
      if (opts.length) {
        current.options.push(...opts);
        continue;
      }
    }

    const am = line.match(answerRe);
    if (am) {
      current.answer = am[1].trim();
      // 同一行里可能还有 【答案】B
      const inline = current.answer.match(/【答案】\s*([^】\s]+)/);
      if (inline) current.answer = inline[1];
      continue;
    }

    const an = line.match(analysisRe);
    if (an) { current.analysis = an[1].trim(); continue; }

    // 行尾内嵌答案：题干折行时答案落在续行；或原卷漏号的下一题（上一题已带答案）
    const tail = line.match(tailAnswerRe);
    if (tail) {
      if (!current.inlineAnswer) {
        // 普通折行：当前题还没答案，本行答案归属当前题
        current.inlineAnswer = tail[1];
        current.stemLines.push(line.slice(0, tail.index));
        continue;
      }
      // 原卷漏号：上一题已有行尾答案，本行（无编号）又带行尾答案 → 判定为漏号新题
      const prevNo = current.no;
      flush();
      current = {
        id: 'q' + (prevNo + 1) + '_' + questions.length,
        no: prevNo + 1,
        stemLines: [line.slice(0, tail.index)],
        options: [],
        answer: '',
        analysis: '',
        inlineAnswer: tail[1],
        explicitType: pendingSectionType,
        points: DEFAULT_POINTS.single,
        sectionPoints: pendingSectionPoints
      };
      continue;
    }

    current.stemLines.push(line);
  }
  flush();

  // 文末答案表回填：没有答案的题按卷面题号补答案
  for (const q of questions) {
    if (!q.answer && answerTable[q.no] !== undefined) q.answer = answerTable[q.no];
  }

  return questions.map((q, i) => ({ ...q, order: i + 1 }));
}

function normalizeText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s，,。．.、；;：:（）()\[\]【】"'"'`~!！?？\-—_]/g, '');
}

/** 返回 { score, correct }，主观题 score 为 null 表示需要教师批改 */
function grade(q, given) {
  if (q.type === 'short') return { score: null, correct: null };

  const empty = given === undefined || given === null || String(given).trim() === '';
  if (empty) return { score: 0, correct: false };

  if (q.type === 'single' || q.type === 'multiple') {
    const ok = letters(given) === letters(q.answer) && letters(given).length > 0;
    return { score: ok ? Number(q.points) : 0, correct: ok };
  }
  if (q.type === 'judge') {
    const ok = normJudge(given) === normJudge(q.answer) && normJudge(q.answer) !== '';
    return { score: ok ? Number(q.points) : 0, correct: ok };
  }
  if (q.type === 'fill') {
    const wanted = String(q.answer || '').split(/[;；|]/).map(normalizeText).filter(Boolean);
    if (!wanted.length) return { score: null, correct: null };
    const got = String(given).split(/[;；|]/).map(normalizeText);
    if (wanted.length > 1 && got.length > 1) {
      const ok = wanted.every((w, i) => w === (got[i] || ''));
      return { score: ok ? Number(q.points) : 0, correct: ok };
    }
    const ok = wanted.some((w) => got[0] === w || (w.length >= 2 && got[0].includes(w)));
    return { score: ok ? Number(q.points) : 0, correct: ok };
  }
  return { score: 0, correct: false };
}

function gradeSubmission(exam, answers, manualScores = {}) {
  const scores = {};
  let objective = 0;
  let max = 0;
  let autoGraded = true;

  for (const q of exam.questions) {
    max += Number(q.points) || 0;
    const g = grade(q, answers && answers[q.id]);
    if (g.score === null) {
      autoGraded = false;
      const mv = manualScores[q.id];
      const score = mv === undefined || mv === '' || mv === null ? null : Math.max(0, Math.min(Number(q.points), Number(mv) || 0));
      scores[q.id] = score;
      if (score !== null) objective += score;
    } else {
      scores[q.id] = g.score;
      objective += g.score;
    }
  }

  return {
    scores,
    score: objective,
    fullScore: max,
    // 只要有主观题还没给分就标记为待批改；反复改分后会自动更新
    needManual: !autoGraded && Object.values(scores).some((v) => v === null)
  };
}

/** 把简答题中的填空格改写成选择题，供教师校对后使用；只处理明确标注的空格 */
function shortAnswerToChoice(q) {
  if (!q || q.type !== 'short' || !q.stem) return null;
  const stem = String(q.stem);
  let answer = '';
  let options = [];
  let newStem = stem;
  let m = stem.match(/年龄\s*[≤＞><=]+\s*12[\s\S]{0,40}?（\s*(或|与|非|且)\s*）[\s\S]{0,80}?年龄\s*[≥＞><=]+\s*60[\s\S]{0,40}?（\s*(或|与|非|且)\s*）/);
  if (m) {
    newStem = '在景点收费算法中，两处空格应分别填写的逻辑运算符是（ ）。';
    options = [{ key: 'A', text: '或、与' }, { key: 'B', text: '与、或' }, { key: 'C', text: '与、与' }, { key: 'D', text: '或、或' }];
    answer = m[1] === '或' && m[2] === '与' ? 'A' : '';
  } else if (/流程图/.test(stem) && /A（\s*门票5元\s*）/.test(stem) && /B（\s*门票10元\s*）/.test(stem)) {
    newStem = '景点收费流程图中，A、B 两处应分别填写（ ）。';
    options = [{ key: 'A', text: '门票5元、门票10元' }, { key: 'B', text: '门票10元、门票5元' }, { key: 'C', text: '半价、全价' }, { key: 'D', text: '全价、半价' }];
    answer = 'A';
  } else if (/流程图/.test(stem) && /反馈/.test(stem) && /闭环控制系统/.test(stem)) {
    newStem = '空调控制流程中，把结果信息传回前面环节的过程及该系统类型分别是（ ）。';
    options = [{ key: 'A', text: '反馈，开环控制系统' }, { key: 'B', text: '反馈，闭环控制系统' }, { key: 'C', text: '输出，开环控制系统' }, { key: 'D', text: '输出，闭环控制系统' }];
    answer = 'B';
  } else if (/补充流程图/.test(stem)) {
    const vals = [...stem.matchAll(/（\s*([^）]{1,20})\s*）/g)].map(x => x[1].trim()).filter(Boolean);
    if (vals.length >= 3) {
      newStem = '智能温控风扇流程图中，①②③三处应分别填写（ ）。';
      options = [
        { key: 'A', text: vals.slice(0, 3).join('、') },
        { key: 'B', text: [vals[1], vals[0], vals[2]].join('、') },
        { key: 'C', text: [vals[2], vals[0], vals[1]].join('、') },
        { key: 'D', text: [vals[0], vals[2], vals[1]].join('、') }
      ];
      answer = 'A';
    }
  }
  if (!options.length) return null;
  // 第四部分实践题（Linkboy 作品）只保留题干，不把评分点当答案展示
  const isPractice = /请使用\s*linkboy|制作一个/.test(stem) || /得分点/.test(stem);
  return {
    ...q,
    type: 'single',
    stem: isPractice ? stem.split('得分点：')[0].trim() : newStem,
    options,
    answer,
    points: q.points
  };
}

module.exports = { parseQuestions, grade, gradeSubmission, TYPE_LABELS, DEFAULT_POINTS, letters, normJudge, shortAnswerToChoice };
