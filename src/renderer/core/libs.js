/* ==========================================================================
   FolioPrism（棱阅）—— 本地第三方渲染库能力探测与可选库降级提示
   ========================================================================== */

import { toast } from './dom.js';

export const lib = { marked: null, hljs: null, mammoth: null, XLSX: null, dompurify: null, pdfjs: null };

export const LIB_LABEL = {
  marked: 'Markdown 渲染',
  hljs: '代码高亮',
  mammoth: 'Word 解析',
  XLSX: 'Excel 解析',
  dompurify: 'HTML 消毒',
  pdfjs: 'PDF 解析'
};

export function grabLib(name) {
  if (name === 'marked') {
    const m = window.marked;
    return m && (typeof m.parse === 'function' || typeof m === 'function') ? m : null;
  }
  if (name === 'hljs') {
    const h = window.hljs;
    return h && typeof h.highlightElement === 'function' ? h : null;
  }
  if (name === 'mammoth') {
    const m = window.mammoth;
    return m && typeof m.convertToHtml === 'function' ? m : null;
  }
  if (name === 'XLSX') {
    const x = window.XLSX;
    return x && typeof x.read === 'function' ? x : null;
  }
  if (name === 'dompurify') {
    const d = window.DOMPurify;
    return d && typeof d.sanitize === 'function' ? d : null;
  }
  if (name === 'pdfjs') {
    const p = window.pdfjsLib;
    return p && typeof p.getDocument === 'function' ? p : null;
  }
  return null;
}

/**
 * 只认本地 vendor 里的库。
 *
 * 以前本地缺失时会去 cdn.jsdelivr.net 拉一份：既扩大供应链攻击面，
 * 又会在断网/CDN 卡住时让页面永远停在「正在载入…」。现在缺库直接报错，
 * 并提示运行 npm run setup（prepare-vendor.js 会补齐 vendor）。
 */
export async function ensureLib(names) {
  const missing = [];
  for (const n of names) {
    if (!lib[n]) lib[n] = grabLib(n);
    if (!lib[n]) missing.push(LIB_LABEL[n] || n);
  }
  if (missing.length) {
    throw new Error(
      '本地渲染库缺失（' + missing.join('、') + '）。请运行 npm run setup 后重启，' +
      '不要从 CDN 加载脚本。'
    );
  }
}

/**
 * 可选增强库缺失时只提示一次，不阻断渲染：
 * - highlight.js 缺失只影响代码高亮，enhanceCode() 会按纯文本渲染；
 * - DOMPurify 缺失时 sanitizeHtml() 会退回 basicSanitize() 白名单消毒。
 * 这两个库不该成为「打不开文档」的理由。
 */
let optionalLibWarned = false;

export function warnOptionalLibsOnce() {
  if (optionalLibWarned) return;
  const missing = [];
  const hljs = lib.hljs || (lib.hljs = grabLib('hljs'));
  const dp = lib.dompurify || (lib.dompurify = grabLib('dompurify'));
  if (!hljs) missing.push('highlight.js');
  if (!dp) missing.push('DOMPurify');
  if (!missing.length) return;
  optionalLibWarned = true;
  toast('本地增强库缺失（' + missing.join('、') + '），已自动降级显示；运行 npm run setup 可恢复', 'warn');
}

export function warnMissingHljsOnce() {
  if (optionalLibWarned) return;
  optionalLibWarned = true;
  toast('代码高亮库未加载，已按纯文本显示', 'warn');
}
