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
 * 分值仅取卷面标注：每空X分×空数 / (2分) / 节标题每题X分；未标分时留空。
 */
function parseQuestions(lines) {
  const questions = [];
  const answerTable = {}; // 卷面题号 → 答案（来自文末答案表/逐题解析）
  let current = null;
  let pendingSectionType = null;
  let pendingSectionPoints = null;

  const sectionRe = /^\s*[一二三四五六七八九十]+\s*[、.．]\s*(.+)$/;
  const questionRe = /^\s*(?:(\d{1,3})\s*[.、．)）:：]\s*|(?:[（(]\s*(\d{1,3})\s*[）)]\s*))(.+)$/;
  // 兼容漏打点号的连续题号（如第 9 题后出现「10将连续量……」），仅在数字恰好等于期望题号且后接中文/引号时触发
  const noDotQuestionRe = /^\s*(\d{1,3})\s*(?=(?![年月日时分秒个次倍米层岁度%℃])[\u4e00-\u9fa5“"‘'【\[])(.+)$/;
  const optionRe = /^\s*([A-Ha-h])\s*[.、．:：)）]\s*(.*)$/;
  const answerRe = /^\s*(?:参考答案|正确答案|标准答案|答案|答)\s*[:：]?\s*(.*)$/;
  const analysisRe = /^\s*(?:答案解析|解析|说明|得分点|评分标准|评分细则|评分要点)\s*[:：]\s*(.*)$/;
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
    const pointMatch = extractSumPoints(current.rawStem);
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
    const perBlank = current.rawStem.match(/每空\s*(\d+(?:\.\d+)?)\s*分(?![钟秒时])/);
    const blankCount = (current.rawStem.match(/_{2,}/g) || []).length;
    if (perBlank && blankCount > 0) {
      current.points = Number(perBlank[1]) * blankCount;
    } else if (pointMatch !== null) {
      current.points = pointMatch;
    } else {
      current.points = current.sectionPoints ?? null;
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
      const perQ = section[1].match(/每题\s*(\d+(?:\.\d+)?)\s*分(?![钟秒时])/);
      pendingSectionPoints = perQ ? Number(perQ[1]) : null;
      continue;
    }

    let qm = line.match(questionRe);
    if (!qm) {
      const nd = line.match(noDotQuestionRe);
      const expectedNo = current ? current.no + 1 : 1;
      if (nd && Number(nd[1]) === expectedNo) qm = [nd[0], nd[1], undefined, nd[2]];
    }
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
        points: null,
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

    if (analysisRe.test(line)) continue;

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
        points: null,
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

function answerItems(questions) {
  return (questions || []).flatMap(q => Array.isArray(q.parts) && q.parts.length ? answerItems(q.parts) : [q]);
}

function gradeSubmission(exam, answers, manualScores = {}) {
  const scores = {};
  let objective = 0;
  let max = 0;
  let autoGraded = true;
  const gradable = answerItems(exam.questions);

  for (const q of gradable) {
    max += Number(q.points) || 0;
    const forceManual = q.type === 'short' && q.manualOnly;
    if (forceManual) {
      autoGraded = false;
      const mv = manualScores[q.id];
      const score = mv === undefined || mv === '' || mv === null ? null : Math.max(0, Math.min(Number(q.points), Number(mv) || 0));
      scores[q.id] = score;
      if (score !== null) objective += score;
      continue;
    }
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

module.exports = { parseQuestions, parseDocumentQuestions, answerItems, grade, gradeSubmission, TYPE_LABELS, DEFAULT_POINTS, letters, normJudge };

/** 复杂主观题按大题归并，大题下的 (1)/(2) 等小题自动拆入 parts；图片、表格跟随其在 Word 中的位置。 */
function stripLeadingTypeTag(s) {
  return String(s || '')
    .replace(/^\s*(?:【[^】]{0,12}(?:单选题?|多选题?|判断题?|填空题?|简答题?|问答题?|主观题?|实践题?|综合题?)[^】]{0,12}】|\[[^\]]{0,12}(?:单选题?|多选题?|判断题?|填空题?|简答题?|问答题?|主观题?|实践题?|综合题?)[^\]]{0,12}\])\s*/g, '')
    .trim();
}

function parseDocumentQuestions(blocks) {
  const result = [];
  let section = '';
  let complex = false;
  let practice = false;
  let sectionPoints = null;
  let sectionNumbered = false;
  let ordinary = [];
  let current = null;
  let inRubric = false;
  const sectionRe = /^([一二三四五六七八九十]+)\s*[、.．]\s*(.+)$/;
  const subStartRe = /^(?:[（(]\s*(?:[1-9]\d?|[一二三四五六七八九十]+)\s*[）)]|[①②③④⑤⑥⑦⑧⑨⑩]\s*处)/;
  const rubricRe = /^(?:得分点|评分标准|评分细则|评分要点|答案解析|解析)\s*[:：]/;

  const flushOrdinary = () => {
    if (!ordinary.length) return;
    const paraBlocks = ordinary.filter(b => b.type === 'paragraph');
    const texts = paraBlocks.map(b => b.text || '').join('\n').split(/\r?\n/);
    const parsed = parseQuestions(texts);
    for (const q of parsed) q.sectionTitle = section;
    let index = -1;
    for (const block of paraBlocks) {
      if (/^\d{1,3}\s*[.、．)）:：]/.test(block.text || '')) index++;
      if (index >= 0 && parsed[index] && block.images?.length) {
        parsed[index].images = [...(parsed[index].images || []), ...block.images];
      }
    }
    result.push(...parsed);
    ordinary = [];
  };

  const stripMeta = (items) => items.map(({ answerHint, blockAnswers, ...b }) => b);

  const flushComplex = () => {
    if (!current) return;
    const targetPts = current.explicitPoints ?? (practice && !sectionNumbered ? sectionPoints : null);
    const split = splitComplexParts(current, targetPts);
    if (split) {
      current.parts = split.parts;
      current.content = stripMeta(split.content);
      current.stem = current.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      current.images = current.content.filter(b => b.type === 'image').map(b => b.image);
      current.points = targetPts ?? (current.parts.every(p => Number.isFinite(p.points))
        ? Number(current.parts.reduce((sum, p) => sum + p.points, 0).toFixed(8)) : null);
      current.answer = '';
    } else {
      current.content = stripMeta(current.content);
      current.stem = current.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      current.answer = current.answerLines.filter(Boolean).join('；');
      current.images = current.content.filter(b => b.type === 'image').map(b => b.image);
      current.points = targetPts ?? extractSumPoints(current.stem);
      if (/linkboy/i.test(current.stem) && !/补充|填空|简述|分析|回答/.test(current.stem)) {
        current.offlineWork = true;
      }
    }
    current.analysis = '';
    current.sectionTitle = section;
    current.manualOnly = true;
    delete current.explicitPoints;
    delete current.answerLines;
    result.push(current);
    current = null;
    inRubric = false;
  };

  const makeCurrent = (text, explicitNo) => {
    const match = text.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/);
    current = {
      id: '', no: explicitNo || 1, type: 'short', stem: '', options: [], answer: '', analysis: '',
      content: [], answerLines: [], explicitPoints: match ? Number(match[1]) : null
    };
    inRubric = false;
  };

  for (const block of blocks) {
    const text = String(block.text || '').trim();
    const heading = block.type === 'paragraph' && text.match(sectionRe);
    if (heading) {
      flushOrdinary();
      flushComplex();
      section = text;
      complex = /简答|问答|主观|实践|操作|综合|材料/.test(heading[2]);
      practice = /实践|操作/.test(heading[2]);
      sectionPoints = Number(heading[2].match(/共\s*(\d+(?:\.\d+)?)\s*分/)?.[1]) || null;
      sectionNumbered = false;
      if (!complex) ordinary.push({ type: 'paragraph', text });
      continue;
    }
    if (!complex) { ordinary.push(block); continue; }
    if (/^[!！]{1,2}|^(?:word文件|linkboy程序均)/i.test(text)) { flushComplex(); break; }

    const numMatch = block.type === 'paragraph' && text.match(/^(\d{1,3})\s*[.．]\s*(.+)$/);
    let isMain = false;
    if (numMatch) {
      const n = Number(numMatch[1]);
      if (!current && n === 1) { sectionNumbered = true; isMain = true; }
      else if (sectionNumbered && current && n >= current.no + 1) { isMain = true; }
    }
    if (isMain) {
      flushComplex();
      makeCurrent(numMatch[2], Number(numMatch[1]));
    } else if (!current && (text || block.type === 'table' || block.images?.length)) {
      makeCurrent(text, 1);
    }
    if (!current) continue;

    // 遇到新的小问起点时自动退出得分点/解析跳过态
    if (subStartRe.test(text)) inRubric = false;
    if (rubricRe.test(text)) { inRubric = true; continue; }
    if (inRubric) continue;

    if (block.type === 'table') {
      const tblAnswers = [];
      const rows = block.rows.map((row) => row.map(cell => {
        if (cell.answers?.length) {
          current.answerLines.push(...cell.answers);
          tblAnswers.push(...cell.answers);
        }
        return { text: cell.displayText ?? cell.text, colSpan: cell.colSpan || 1 };
      }));
      current.content.push({ type: 'table', rows, ...(tblAnswers.length ? { blockAnswers: tblAnswers } : {}) });
    } else {
      let display = isMain ? (block.displayText ?? text).replace(/^\d{1,3}\s*[.．]\s*/, '') : (block.displayText ?? text);
      display = stripLeadingTypeTag(display);
      const answerLine = display.match(/^(?:答案|参考答案|正确答案)\s*[:：]\s*(.*)$/);
      if (answerLine) {
        if (answerLine[1].trim()) current.answerLines.push(answerLine[1].trim());
      } else {
        const blkAns = [...(block.answers || [])];
        // 无红字但用双空格括号留空的答案（如「（  或  ）」），排除纯圈号/题号占位（如「（  ①  ）」）
        if (!block.answers?.length && !isMain) {
          display = display.replace(/([（(])\s{2,}([^）)\n]{1,30}?)\s{2,}([）)])/g, (full, l, ans, r) => {
            const trimmed = ans.trim();
            if (!trimmed || /^[①②③④⑤⑥⑦⑧⑨⑩\d]+$/.test(trimmed)) return full;
            blkAns.push(trimmed);
            current.answerLines.push(trimmed);
            return l + '____' + r;
          });
        }
        if (display) {
          current.content.push({
            type: 'text',
            text: display,
            ...(block.answers?.length ? { answerHint: block.answers.join('') } : {}),
            ...(blkAns.length ? { blockAnswers: blkAns } : {})
          });
        }
      }
      if (block.answers?.length) current.answerLines.push(...block.answers);
    }
    for (const image of block.images || []) current.content.push({ type: 'image', image });
  }
  flushOrdinary();
  flushComplex();
  return result.map((q, i) => {
    const id = 'q' + (i + 1) + '_' + i;
    return {
      ...q, id, order: i + 1,
      ...(q.parts ? { parts: q.parts.map((p, j) => ({ ...p, id: id + '_p' + (j + 1), no: j + 1, order: j + 1 })) } : {})
    };
  });
}

function extractOptionsFromBlock(text) {
  if (!/^\s*[A-H][.．、:：]/.test(text || '')) return [];
  const marks = [...text.matchAll(/([A-H])[.．、:：]\s*/g)];
  return marks.map((m, i) => ({ key: m[1], text: text.slice(m.index + m[0].length, marks[i + 1]?.index ?? text.length).trim() })).filter(o => o.text);
}

/** 匹配卷面分值：只认「2分 /（2分）/每题2分 /每空2分」，排除「分钟、分秒、分时」等时间单位。 */
function findPointValues(text) {
  const out = [];
  const re = /(?:[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]|每(?:小?题|空)\s*(\d+(?:\.\d+)?)\s*分(?![钟秒时]))|(?:(\d+(?:\.\d+)?)\s*分(?![钟秒时]))/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const value = m[1] || m[2] || m[3];
    if (value !== undefined) out.push(Number(value));
  }
  return out;
}

function extractSumPoints(text) {
  const values = findPointValues(text);
  return values.length ? Number(values.reduce((a, b) => a + b, 0).toFixed(8)) : null;
}

/** 子题分值：有明确总分时优先用总分，未标总分时把同行的小分相加。 */
function extractPartPoints(text) {
  const lines = String(text || '').split(/\r?\n/);
  const first = findPointValues(lines[0] || '');
  if (first.length) return Number(first.reduce((a, b) => a + b, 0).toFixed(8));
  return extractSumPoints(text);
}

/** 将包含 ≥2 个小题的大题拆分为 parts（支持选择小题、简答/填空小题、Linkboy 实操小题混合），便于教师单独编辑或删除任意小题。 */
function splitComplexParts(q, parentTargetPoints) {
  const content = q.content || [];
  const starts = [];
  for (let i = 0; i < content.length; i++) {
    if (content[i].type !== 'text') continue;
    const t = content[i].text;
    if (/^[（(]\s*(?:[1-9]\d?|[一二三四五六七八九十]+)\s*[）)]/.test(t) || /^[①②③④⑤⑥⑦⑧⑨⑩]\s*处/.test(t)) {
      starts.push(i);
    }
  }
  if (!starts.length) return null;

  const parentContent = content.slice(0, starts[0]);
  const segments = starts.map((start, i) => content.slice(start, starts[i + 1] ?? content.length));
  const parts = [];
  let pendingLead = [];

  for (let si = 0; si < segments.length; si++) {
    const segment = segments[si];
    const options = segment.filter(b => b.type === 'text').flatMap(b => extractOptionsFromBlock(b.text));
    const segmentText = segment.filter(b => b.type === 'text').map(b => b.text).join('\n');
    const nextHasFineParts = si + 1 < segments.length &&
      segments[si + 1].filter(b => b.type === 'text').flatMap(b => extractOptionsFromBlock(b.text)).length >= 2;

    // 本段无选项且后面紧跟带选项的细分子问（如「（1）选择正确的选项，补充流程图（7分）」），作为公共导语并入父题材料
    if (options.length < 2 && nextHasFineParts) {
      if (!parts.length) parentContent.push(...segment);
      else pendingLead.push(...segment);
      continue;
    }

    const used = new Set();
    const opts = options.filter(o => !used.has(o.key) && used.add(o.key));
    const pts = extractPartPoints(segmentText);

    if (opts.length >= 2) {
      const inlineAnswer = segment.map(b => b.answerHint || '').find(Boolean);
      const answerMatch = segmentText.match(/(?:正确答案是|正确的逻辑运算符是|正确的补充结果是|处填|填写的内容是)\s*[（(]?\s*([A-H]{1,8})\s*[）)]?/);
      const fallbackMatch = segmentText.match(/[（(]\s*([A-H]{1,8})\s*[）)]/);
      const rawKey = letters(inlineAnswer || answerMatch?.[1] || fallbackMatch?.[1] || '');
      const rawBlocks = [...pendingLead, ...segment].filter(b => b.type !== 'text' || extractOptionsFromBlock(b.text).length === 0);
      pendingLead = [];
      const cleanBlocks = rawBlocks.map(({ answerHint, blockAnswers, ...b }) => b);
      const stem = cleanBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
      parts.push({
        type: rawKey.length > 1 ? 'multiple' : 'single',
        stem,
        content: cleanBlocks,
        options: opts,
        answer: rawKey,
        analysis: '',
        points: pts,
        images: cleanBlocks.filter(b => b.type === 'image').map(b => b.image)
      });
    } else {
      const rawBlocks = [...pendingLead, ...segment];
      pendingLead = [];
      const partAns = rawBlocks.flatMap(b => b.blockAnswers || []);
      const cleanBlocks = rawBlocks.map(({ answerHint, blockAnswers, ...b }) => b);
      const stem = cleanBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const isLinkboy = /linkboy/i.test(stem) && !/补充|填空|简述|分析|回答/.test(stem);
      parts.push({
        type: 'short',
        stem,
        content: cleanBlocks,
        options: [],
        answer: partAns.join('；'),
        analysis: '',
        points: pts,
        manualOnly: true,
        ...(isLinkboy ? { offlineWork: true } : {}),
        images: cleanBlocks.filter(b => b.type === 'image').map(b => b.image)
      });
    }
  }

  if (parts.length < 2) return null;

  if (pendingLead.length) {
    const tail = pendingLead.map(({ answerHint, blockAnswers, ...b }) => b);
    const last = parts[parts.length - 1];
    last.content.push(...tail);
    last.stem = last.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  }

  // 子题未单独标分时留空，大题的明确总分由父题保留，交给教师手动填写。
  // 若原卷把整道大题的答案统一写在最后一行「答案：……」，而各小题自身没有内嵌答案，按常见分隔或归入首小题供教师参考
  const hasPartAns = parts.some(p => p.answer);
  if (!hasPartAns && q.answerLines && q.answerLines.length) {
    parts[0].answer = q.answerLines.join('；');
  }

  return { content: parentContent, parts };
}
