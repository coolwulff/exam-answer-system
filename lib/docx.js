'use strict';
/**
 * 极简 .docx 读取器 —— 仅依赖 Node 内置 zlib。
 * 从 docx（本质是一个 zip 包）中取出 word/document.xml，再把段落文字抽出来。
 */

const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function findEOCD(buf) {
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  throw new Error('不是有效的 docx 文件（找不到 zip 结束标记）');
}

/** 返回 { 'word/document.xml': Buffer, ... } */
function unzip(buf) {
  const entries = {};
  const eocd = findEOCD(buf);
  const total = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(pos) !== SIG_CD) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');

    if (buf.readUInt32LE(localOff) === SIG_LOCAL) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.slice(dataStart, dataStart + compSize);
      try {
        entries[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
      } catch (e) {
        entries[name] = raw;
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 提取内嵌图片，按文档顺序返回 [{ name, dataUrl }] */
function extractImages(buf) {
  const files = unzip(buf);
  const xml = (files['word/document.xml'] || Buffer.alloc(0)).toString('utf8');
  const relsXml = (files['word/_rels/document.xml.rels'] || Buffer.alloc(0)).toString('utf8');
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
    if (/^image\//i.test((m[0].match(/Type="[^"]*\/image"/) || [''])[0])) relMap.set(m[1], m[2]);
    else if (/media\//i.test(m[2])) relMap.set(m[1], m[2]);
  }
  const images = [];
  const used = new Set();
  const embedRe = /<a:blip\b[^>]*r:embed="([^"]+)"/g;
  for (const m of xml.matchAll(embedRe)) {
    const rid = m[1];
    if (used.has(rid) || !relMap.has(rid)) continue;
    used.add(rid);
    const target = relMap.get(rid).replace(/^\/+/, '');
    const key = target.startsWith('word/') ? target : ('word/' + target);
    const data = files[key];
    if (!data) continue;
    const ext = (key.split('.').pop() || 'png').toLowerCase().replace('jpg', 'jpeg');
    if (!['png', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) continue;
    images.push({ name: '原卷图片' + (images.length + 1) + '.' + ext, dataUrl: 'data:image/' + ext + ';base64,' + data.toString('base64') });
  }
  return images;
}

function decodeXml(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 把 document.xml 转成「一行一段落」的纯文本。
 * 同时读取 word/header*.xml / footer*.xml 中可能出现的说明文字（可选）。
 */
function extractParagraphs(buf) {
  const files = unzip(buf);
  const xml = files['word/document.xml'];
  if (!xml) throw new Error('docx 中缺少 word/document.xml');

  let text = xml.toString('utf8');
  text = text.replace(/<w:tab\b[^>]*\/?>/g, '\t');
  text = text.replace(/<w:br\b[^>]*\/?>/g, '\n');
  text = text.replace(/<\/w:p>/g, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeXml(text);

  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u00a0\u3000]/g, ' ').replace(/[ \t]+$/g, ''))
    .filter((line, i, arr) => !(line.trim() === '' && arr[i - 1] && arr[i - 1].trim() === ''));
}

function paragraphText(xml) {
  return [...String(xml).matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g)]
    .map(m => m[1] !== undefined ? decodeXml(m[1]) : m[0].startsWith('<w:tab') ? '\t' : '\n').join('');
}

function parseParagraphXml(xml, relMap, files) {
  const source = String(xml || '').replace(/<mc:Fallback\b[^>]*>[\s\S]*?<\/mc:Fallback>/g, '');
  const imageIds = [...new Set([...source.matchAll(/<(?:a:blip|v:imagedata)\b[^>]*(?:r:embed|r:id)="([^"]+)"/g)].map(m => m[1]))];
  const textXml = source.replace(/<w:drawing\b[\s\S]*?<\/w:drawing>|<w:pict\b[\s\S]*?<\/w:pict>/g, '');
  const answers = [];
  let seenNonEmptyRun = false;
  const displayXml = textXml.replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, run => {
    const rawText = paragraphText(run);
    const text = rawText.trim();
    const isLeading = !seenNonEmptyRun;
    if (text) seenNonEmptyRun = true;
    const color = /<w:color\b[^>]*w:val="([\da-f]{6})"/i.exec(run)?.[1];
    const red = color && parseInt(color.slice(0, 2), 16) >= 180 && parseInt(color.slice(2, 4), 16) < 90 && parseInt(color.slice(4, 6), 16) < 90;
    if (!red || !text || (isLeading && /^\d+[.、．]?$/.test(text))) return run;
    answers.push(text);
    return '<w:r><w:t>____</w:t></w:r>';
  });
  // 合并同一空被拆成多个连续红字 run 产生的相邻 ____
  const mergedDisplay = paragraphText(displayXml).replace(/[\u00a0\u3000]/g, ' ').replace(/(?:____\s*){2,}/g, '____').trim();
  return {
    text: paragraphText(textXml).replace(/[\u00a0\u3000]/g, ' ').trim(),
    displayText: mergedDisplay,
    answers,
    images: imageIds.map(id => relMap.get(id)).filter(Boolean).map(target => {
      const normalized = target.replace(/^\/+/, '');
      const key = normalized.startsWith('word/') ? normalized : 'word/' + normalized;
      const data = files[key];
      if (!data) return null;
      const ext = (key.split('.').pop() || 'png').toLowerCase().replace('jpg', 'jpeg');
      if (!['png', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return null;
      return { name: '原卷图片.' + ext, dataUrl: 'data:image/' + ext + ';base64,' + data.toString('base64') };
    }).filter(Boolean)
  };
}

function extractDocumentBlocks(buf) {
  const files = unzip(buf);
  const xml = (files['word/document.xml'] || Buffer.alloc(0)).toString('utf8');
  if (!xml) throw new Error('docx 中缺少 word/document.xml');
  const relsXml = (files['word/_rels/document.xml.rels'] || Buffer.alloc(0)).toString('utf8');
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
    if (/image/i.test(m[0])) relMap.set(m[1], m[2]);
  }
  const body = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml)?.[1] || xml;
  const blocks = [];
  for (const m of body.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>|<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/g)) {
    const raw = m[0];
    if (raw.startsWith('<w:tbl')) {
      const rows = [];
      for (const row of raw.matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g)) {
        const cells = [];
        for (const cell of row[0].matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)) {
          const paras = [...cell[0].matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)].map(p => parseParagraphXml(p[0], relMap, files));
          const dedup = (arr) => arr.filter((t, idx) => t && t !== arr[idx - 1]);
          const text = dedup(paras.map(p => p.text)).join('\n');
          const displayText = dedup(paras.map(p => p.displayText)).join('\n');
          const answers = paras.flatMap(p => p.answers);
          const images = paras.flatMap(p => p.images);
          const colSpan = Number(/<w:gridSpan\b[^>]*w:val="(\d+)"/.exec(cell[0])?.[1] || 1);
          cells.push({ text, displayText, answers, images, colSpan });
        }
        rows.push(cells);
      }
      blocks.push({ type: 'table', rows, images: rows.flat().flatMap(c => c.images) });
    } else {
      const p = parseParagraphXml(raw, relMap, files);
      if (p.text || p.images.length) blocks.push({ type: 'paragraph', ...p });
    }
  }
  return blocks;
}

module.exports = { unzip, extractParagraphs, extractImages, extractDocumentBlocks, decodeXml };
