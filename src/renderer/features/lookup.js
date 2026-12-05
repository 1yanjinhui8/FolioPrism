/* ==========================================================================
   FolioPrism（棱阅）—— 悬停 / 选词翻译浮层（停留 2 秒自动查词）
   ========================================================================== */

import { $ } from '../core/dom.js';
import { actions } from '../core/state.js';
import { api } from '../core/api.js';
import { DOM_NON_PROSE_BASE } from '../renderers/prose.js';

export const wordTip = {
  timer: null,
  hideTimer: null,
  current: '',
  seq: 0,
  data: null
};

export function hideWordTip() {
  clearTimeout(wordTip.timer);
  clearTimeout(wordTip.hideTimer);
  wordTip.timer = null;
  wordTip.hideTimer = null;
  wordTip.current = '';
  wordTip.seq++;
  const tip = $('#word-tip');
  if (tip) tip.hidden = true;
}

/** 取鼠标位置下面的英文/多语单词；不处理代码、译文和 PDF 区域 */
export function wordAtPoint(x, y) {
  if (!document.caretRangeFromPoint) return null;
  const range = document.caretRangeFromPoint(x, y);
  if (!range || !range.startContainer || range.startContainer.nodeType !== 3) return null;

  const node = range.startContainer;
  const el = node.parentElement;
  if (!el || !el.closest('#content')) return null;
  if (el.closest('code') || el.closest(DOM_NON_PROSE_BASE)) {
    return null;
  }
  if (el.closest('.pdf-wrap') && !el.closest('.pdf-flow-src-text, .bi-en')) {
    return null;
  }

  const text = node.nodeValue || '';
  let off = Math.max(0, Math.min(range.startOffset, text.length));
  let start = -1;
  let end = -1;
  let word = '';

  // 用 Intl.Segmenter 按语言分词：中文/日文/泰文这类没有空格的语言也能选中词
  try {
    const locale = typeof actions.localeForText === 'function' ? actions.localeForText(text) : 'en';
    const seg = new Intl.Segmenter(locale, { granularity: 'word' });
    for (const part of seg.segment(text)) {
      if (part.index <= off && off < part.index + part.segment.length) {
        if (!part.isWordLike) return null;
        start = part.index;
        end = part.index + part.segment.length;
        word = part.segment;
        break;
      }
    }
  } catch (_) {
    /* 老环境没有 Intl.Segmenter，走正则兜底 */
  }

  if (start < 0) {
    const isWordChar = (ch) => /[\p{L}\p{M}'’-]/u.test(ch);
    if (!isWordChar(text[off]) && off > 0 && isWordChar(text[off - 1])) off -= 1;
    start = off;
    end = off;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    word = text.slice(start, end);
  }

  word = word.replace(/^[-'’]+|[-'’]+$/g, '');
  if (!word || !/\p{L}/u.test(word)) return null;

  const r = document.createRange();
  r.setStart(node, start);
  r.setEnd(node, end);
  const rect = r.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) return null;
  return { word: word, rect: rect };
}

function showWordTip(data, rect) {
  const tip = $('#word-tip');
  wordTip.data = data;
  $('#wt-word').textContent = data.word || '';
  $('#wt-phonetic').textContent = data.phonetic ? '/' + data.phonetic + '/' : '';

  const defs = $('#wt-defs');
  defs.innerHTML = '';
  const meanings = (data.meanings || []).filter(Boolean);
  meanings.forEach((m) => {
    const d = document.createElement('div');
    d.className = 'wt-def';
    d.textContent = m;
    defs.appendChild(d);
  });
  if (!meanings.length) {
    const d = document.createElement('div');
    d.className = 'wt-loading';
    d.textContent = '没有查到释义';
    defs.appendChild(d);
  }

  $('#wt-foot').textContent =
    (data.source === 'youdao' ? '有道词典' : '机器翻译') + ' · 悬停 / 选中 2 秒自动查词';
  tip.hidden = false;

  requestAnimationFrame(() => {
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = rect.bottom + 8;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 8);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  });

  clearTimeout(wordTip.hideTimer);
  wordTip.hideTimer = setTimeout(hideWordTip, 12000);
}

async function lookupWord(text, rect, seq) {
  try {
    const data = await api('/api/dict', { word: text });
    if (seq !== wordTip.seq) return;
    showWordTip(data, rect);
  } catch (_) {
    if (seq !== wordTip.seq) return;
    hideWordTip();
  }
}

function scheduleWord(text, rect) {
  if (!text) return;
  if (wordTip.current === text && wordTip.timer) return;
  clearTimeout(wordTip.timer);
  wordTip.current = text;
  const seq = ++wordTip.seq;
  wordTip.timer = setTimeout(() => {
    wordTip.timer = null;
    lookupWord(text, rect, seq);
  }, 2000);
}

export function initWordTip() {
  const content = $('#content');

  content.addEventListener('mousemove', (e) => {
    const hit = wordAtPoint(e.clientX, e.clientY);
    if (!hit) {
      clearTimeout(wordTip.timer);
      wordTip.timer = null;
      wordTip.current = '';
      return;
    }
    if (hit.word !== wordTip.current) {
      if (!$('#word-tip').hidden) hideWordTip();
      scheduleWord(hit.word, hit.rect);
    }
  });

  content.addEventListener('mouseleave', () => {
    clearTimeout(wordTip.timer);
    wordTip.timer = null;
    wordTip.current = '';
  });

  // 选中一段文字后停 2 秒也翻译（单词或短语）
  content.addEventListener('mouseup', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return;
    let rect = null;
    try {
      rect = sel.getRangeAt(0).getBoundingClientRect();
    } catch (_) {
      rect = null;
    }
    if (!rect || (!rect.width && !rect.height)) return;
    scheduleWord(text, rect);
  });

  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#word-tip')) hideWordTip();
  });

  window.addEventListener('scroll', hideWordTip, { passive: true });
  $('#wt-close').addEventListener('click', hideWordTip);
}
