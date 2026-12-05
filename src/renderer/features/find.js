/* ==========================================================================
   FolioPrism（棱阅）—— 文档内查找（Ctrl+F，CSS Custom Highlight API）
   用 CSS Custom Highlight API 标记命中，不改 DOM，不干扰双语、朗读高亮与滚动位置。
   ========================================================================== */

import { $, toast } from '../core/dom.js';

const findState = { ranges: [], index: -1, query: '' };
let findTimer = null;

export function findSupported() {
  return typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined';
}

export function clearFind(hideBar) {
  findState.ranges = [];
  findState.index = -1;
  findState.query = '';
  if (findSupported()) {
    CSS.highlights.delete('find-all');
    CSS.highlights.delete('find-current');
  }
  const input = $('#find-input');
  if (input) input.value = '';
  const count = $('#find-count');
  if (count) count.textContent = '';
  if (hideBar) {
    const bar = $('#find-bar');
    if (bar) bar.hidden = true;
  }
}

export function collectFindRanges(query) {
  const root = $('#content');
  const q = String(query || '').toLowerCase();
  if (!root || !q) return [];
  const ranges = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node && ranges.length < 2000) {
    const pe = node.parentElement;
    if (pe && pe.closest('.bi-zh, .trans-block, .doc-meta, .doc-fallback-notice, .err-card, .card, .welcome, .img-error, .media-error, .tts-block-btn, .code-copy, .pdf-bar, .pdf-flow-bar, .pdf-flow-page-head, .pdf-flow-loading, .pdf-progress, .pdf-log, .pdf-block-trans-btn')) {
      node = walker.nextNode();
      continue;
    }
    const text = node.nodeValue || '';
    const lower = text.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lower.indexOf(q, from);
      if (at < 0) break;
      const r = document.createRange();
      try {
        r.setStart(node, at);
        r.setEnd(node, at + q.length);
        ranges.push(r);
      } catch (_) {
        break;
      }
      from = at + q.length;
      if (ranges.length >= 2000) break;
    }
    node = walker.nextNode();
  }
  return ranges;
}

function paintFind() {
  if (!findSupported()) return;
  CSS.highlights.delete('find-all');
  CSS.highlights.delete('find-current');
  if (!findState.ranges.length) return;
  CSS.highlights.set('find-all', new Highlight(...findState.ranges));
  const cur = findState.ranges[findState.index];
  if (cur) CSS.highlights.set('find-current', new Highlight(cur));
}

function updateFindCount() {
  const el = $('#find-count');
  if (!el) return;
  const n = findState.ranges.length;
  el.textContent = n ? (findState.index + 1) + '/' + n : '0/0';
}

function scrollToFindRange(r) {
  if (!r) return;
  const rect = r.getBoundingClientRect();
  const top = window.scrollY + rect.top - window.innerHeight * 0.35;
  window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

export function jumpFind(delta) {
  const n = findState.ranges.length;
  if (!n) return;
  findState.index = (findState.index + delta + n) % n;
  paintFind();
  updateFindCount();
  scrollToFindRange(findState.ranges[findState.index]);
}

export function runFind(query) {
  findState.query = String(query || '');
  findState.ranges = collectFindRanges(findState.query);
  findState.index = findState.ranges.length ? 0 : -1;
  paintFind();
  updateFindCount();
  if (findState.index >= 0) scrollToFindRange(findState.ranges[0]);
}

export function openFind() {
  if (!findSupported()) {
    toast('当前 Electron 版本不支持文档内高亮查找', 'err');
    return;
  }
  const bar = $('#find-bar');
  const input = $('#find-input');
  if (!bar || !input) return;
  bar.hidden = false;
  input.focus();
  input.select();
  if (input.value.trim()) runFind(input.value.trim());
}

export function closeFind() {
  clearFind(true);
}

export function initFind() {
  const bar = $('#find-bar');
  const input = $('#find-input');
  if (!bar || !input) return;

  input.addEventListener('input', () => {
    clearTimeout(findTimer);
    findTimer = setTimeout(() => runFind(input.value.trim()), 120);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpFind(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFind();
    }
  });

  const prev = $('#find-prev');
  const next = $('#find-next');
  const close = $('#find-close');
  if (prev) prev.addEventListener('click', () => jumpFind(-1));
  if (next) next.addEventListener('click', () => jumpFind(1));
  if (close) close.addEventListener('click', closeFind);

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && String(e.key).toLowerCase() === 'f') {
      e.preventDefault();
      openFind();
      return;
    }
    if (e.key === 'F3') {
      e.preventDefault();
      if (bar.hidden) openFind();
      else jumpFind(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === 'Escape' && !bar.hidden) closeFind();
  });
}
