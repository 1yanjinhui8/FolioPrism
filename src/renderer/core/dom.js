/* ==========================================================================
   FolioPrism（棱阅）—— 基础 DOM、路径、格式与 Toast 工具
   ========================================================================== */

export const $ = (sel, root) => (root || document).querySelector(sel);
export const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function escapeAttr(s) {
  return escapeHtml(s);
}

export const formats = window.FolioFormats;
if (!formats) {
  throw new Error('FolioFormats 未加载：请确认 /shared/formats.js 已在 app.js 之前引入');
}

export function extOf(p) {
  return formats.extOf(p);
}
export function baseName(p) {
  return formats.baseNameOf(p);
}
export function dirOf(p) {
  return formats.dirOf(p);
}
export function kindOf(p) {
  return formats.kindOf(p);
}
export function joinPath(dir, name) {
  return String(dir).replace(/[\\/]+$/, '') + '\\' + name;
}

export const IMAGE_EXT = formats.IMAGE_EXT;
export const VIDEO_EXT = formats.VIDEO_EXT;
export const AUDIO_EXT = formats.AUDIO_EXT;
export const DOCX_EXT = formats.DOCX_EXT;
export const SHEET_EXT = formats.SHEET_EXT;
export const TEXT_EXT = formats.TEXT_EXT;

/** 把 Markdown 里的相对链接解析成磁盘绝对路径（Windows 路径） */
export function resolveRelative(baseFile, ref) {
  let p = String(ref || '').replace(/\\/g, '/');
  try { p = decodeURIComponent(p); } catch (_) { /* 保留原样 */ }
  const base = dirOf(baseFile).replace(/\\/g, '/');
  const abs = p.charAt(0) === '/' ? p : base + '/' + p;
  const out = [];
  abs.split('/').forEach((seg) => {
    if (!seg || seg === '.') return;
    if (seg === '..') {
      if (out.length > 1) out.pop();
      return;
    }
    out.push(seg);
  });
  return out.join('\\');
}

export function toast(msg, kind) {
  const box = $('#toast');
  if (!box) return;
  const t = document.createElement('div');
  t.className = 'toast-item' + (kind ? ' ' + kind : '');
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity .3s'; }, 2400);
  setTimeout(() => t.remove(), 2800);
}
