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

module.exports = { unzip, extractParagraphs, extractImages, decodeXml };
