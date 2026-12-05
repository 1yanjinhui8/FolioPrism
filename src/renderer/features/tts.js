/* ==========================================================================
   FolioPrism（棱阅）—— 语音朗读交互：段落朗读按钮、整篇播放栏与 PDF 朗读编排
   ========================================================================== */

import { $, $$, extOf, toast } from '../core/dom.js';
import { state, pdfTextCache, pdfPagesCache, PDF_TEXT_TTL } from '../core/state.js';
import { api } from '../core/api.js';
import { DOM_NON_PROSE_SELECTOR, hasReadableProseBlocks } from '../renderers/prose.js';
import { extractPdfPagesLocal } from '../renderers/pdf-extract.js';
import {
  tts, ttsClean, splitLongPiece, splitTtsChunks, prefetchTtsUrl, ttsVoiceFor,
  ttsRatePercent, stopPlayback, clearTtsCurrent, setTtsCurrent,
  readableText, readableTranslationText, playSpeech
} from './tts-audio.js';
import { bi, targetLang, detectDocLanguage, splitSentences } from './bilingual.js';
import { loadTranslateStatus } from './settings.js';
import { wordTip } from './lookup.js';

let ttsLoadToken = 0;

export function makeTtsButton(getText, el, opts) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'tts-block-btn';
  const label = (opts && opts.title) || '朗读这一段';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const text = typeof getText === 'function' ? getText() : getText;
    const lang = opts && typeof opts.lang === 'function' ? opts.lang() : ((opts && opts.lang) || '');
    if (text) speakOne(text, el, lang ? { lang: lang } : undefined);
  });
  return btn;
}

/** 给正文里的段落/标题/列表项加一个悬停朗读按钮 */
export function enhanceTts() {
  const sel = '#content h1, #content h2, #content h3, #content h4, #content p, #content li, #content figcaption';
  $$(sel).forEach((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR)) return;
    if (el.querySelector(':scope > .tts-block-btn')) return;
    if (el.querySelector('p, ul, ol, img, video, iframe, pre')) return;
    if (!readableText(el)) return;
    el.appendChild(makeTtsButton(() => readableText(el), el));
  });
}

/** 只读一个单词或一段话，不打开播放栏；长段落自动分块、首块开始后预取下一块 */
export async function speakOne(text, el, opts) {
  const q = ttsClean(text);
  if (!q) return;
  const langHint = (opts && opts.lang) || '';
  const triggerAt = performance.now();
  const chunks = splitTtsChunks(q);
  if (!chunks.length) return;

  const seq = stopPlayback();
  ttsLoadToken++;
  tts.loading = false;
  tts.mode = 'single';
  tts.playing = true;
  tts.paused = false;
  tts.index = -1;
  tts.segments = [];
  tts.lastMetric = {
    mode: 'single',
    textLength: q.length,
    chunks: chunks.length,
    firstChunkLength: chunks[0].length,
    voice: ttsVoiceFor(chunks[0], langHint),
    triggerAt: triggerAt,
    playingAt: 0,
    latencyMs: null,
    how: 'pending'
  };
  setTtsCurrent(el || null);
  const bar = $('#tts-bar');
  if (bar) bar.hidden = true;
  $('#btn-read').classList.remove('active');

  for (let k = 0; k < chunks.length; k++) {
    if (seq !== tts.seq) return;
    const nextChunk = chunks[k + 1];
    const r = await playSpeech(chunks[k], {
      seq: seq,
      lang: langHint,
      onStart: (how) => {
        if (seq !== tts.seq) return;
        if (k === 0 && tts.lastMetric && !tts.lastMetric.playingAt) {
          const now = performance.now();
          tts.lastMetric.playingAt = now;
          tts.lastMetric.latencyMs = Math.round((now - tts.lastMetric.triggerAt) * 100) / 100;
          tts.lastMetric.how = how;
        }
        if (nextChunk) prefetchTtsUrl(nextChunk, langHint);
      }
    });
    if (seq !== tts.seq) return;
    if (r.how === 'cancelled') return;
    if (r.how === 'none') {
      if (tts.lastMetric && tts.lastMetric.how === 'pending') tts.lastMetric.how = 'none';
      tts.playing = false;
      clearTtsCurrent();
      toast('语音引擎不可用，请检查网络或在「翻译设置…」里点击「安装 / 修复语音引擎」', 'err');
      return;
    }
    if (k === 0 && tts.lastMetric && tts.lastMetric.how === 'pending') {
      tts.lastMetric.how = r.how;
    }
  }

  if (seq !== tts.seq) return;
  tts.playing = false;
  clearTtsCurrent();
}

/** 收集当前文档的朗读分段（PDF 走文本抽取） */
export async function buildArticleSegments() {
  const file = state.currentFile;
  if (!file) return [];
  const segs = [];
  const pushSentence = (raw, extra) => {
    const maxLen = segs.length === 0 ? 160 : 800;
    splitLongPiece(raw, maxLen).forEach((piece) => {
      if (/\p{L}/u.test(piece)) segs.push(Object.assign({ text: piece }, extra || {}));
    });
  };

  if (extOf(file) === 'pdf') {
    if (state.pdfFlow && state.pdfFlow.active) {
      const onlyPage = state.pdfFlow.consumePendingPage ? state.pdfFlow.consumePendingPage() : null;
      return state.pdfFlow.collectSegments(onlyPage);
    }
    let pagesData = null;
    const cachedPages = pdfPagesCache.get(file);
    if (cachedPages && Date.now() - cachedPages.at < PDF_TEXT_TTL) {
      pagesData = cachedPages.data;
    } else if (window.FolioPdfLayout && typeof window.FolioPdfLayout.extractPageBlocks === 'function') {
      try {
        pagesData = await extractPdfPagesLocal(file);
        if (pagesData) pdfPagesCache.set(file, { data: pagesData, at: Date.now() });
      } catch (_) {
        pagesData = null;
      }
    }
    if (pagesData && Array.isArray(pagesData.pages)) {
      if (pagesData.lang) state.docLang = pagesData.lang;
      else if (pagesData.sample) detectDocLanguage(pagesData.sample, file);
      pagesData.pages.forEach((pg, i) => {
        const pNum = pg.page || (i + 1);
        (pg.blocks || []).forEach((b) => {
          const text = String(b.text || '').replace(/\s+/g, ' ').trim();
          if (!text) return;
          splitSentences(text).forEach((s) => {
            pushSentence(s.text, { page: pNum });
          });
        });
      });
      return segs;
    }
    let data = null;
    const cached = pdfTextCache.get(file);
    if (cached && Date.now() - cached.at < PDF_TEXT_TTL) data = cached.data;
    if (!data) {
      data = await api('/api/pdf-text', { path: file });
      pdfTextCache.set(file, { data: data, at: Date.now() });
    }
    if (data.lang) state.docLang = data.lang;
    (data.pages || []).forEach((pageText, i) => {
      const text = String(pageText || '')
        .replace(/-\s*\n\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) return;
      splitSentences(text).forEach((s) => {
        pushSentence(s.text, { page: i + 1 });
      });
    });
    return segs;
  }

  const zhOnly = bi.mode === 'zh';
  const tgtLang = targetLang();
  const sel = '#content h1, #content h2, #content h3, #content h4, #content p, #content li, #content figcaption';
  $$(sel).forEach((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR)) return;
    if (el.tagName === 'LI' && el.querySelector('p, ul, ol')) return;
    if (el.querySelector('img, video, iframe, pre')) return;

    if (el.classList.contains('bi-lines-host')) {
      $$('.bi-en', el).forEach((en) => {
        if (zhOnly) {
          const sib = en.nextElementSibling || en.nextSibling;
          const zhEl = sib && sib.classList && sib.classList.contains('bi-zh') ? sib : null;
          const zhText = readableTranslationText(zhEl);
          if (zhText) {
            pushSentence(zhText, { el: zhEl, lang: tgtLang });
            return;
          }
        }
        const t = readableText(en);
        if (t) pushSentence(t, { el: en });
      });
      return;
    }

    if (zhOnly && el.classList.contains('has-trans')) {
      let transEl = null;
      if (el.classList.contains('trans-host')) {
        transEl = el.querySelector(':scope > .trans-block');
      } else {
        const sib = el.nextElementSibling || el.nextSibling;
        if (sib && sib.classList && sib.classList.contains('trans-block')) transEl = sib;
      }
      const transText = readableTranslationText(transEl);
      if (transText) {
        splitSentences(transText).forEach((s) => {
          pushSentence(s.text, { el: transEl, lang: tgtLang });
        });
        return;
      }
    }

    const text = readableText(el);
    if (!text) return;
    splitSentences(text).forEach((s) => {
      pushSentence(s.text, { el: el });
    });
  });
  return segs;
}

export function updateTtsBar(seg) {
  const bar = $('#tts-bar');
  if (!bar) return;
  bar.hidden = false;
  $('#tts-caption').textContent = seg && seg.text ? seg.text.slice(0, 200) : '';
  $('#tts-count').textContent =
    tts.index >= 0
      ? '第 ' + (tts.index + 1) + ' / ' + tts.segments.length + ' 句' +
        (seg && seg.page ? ' · 第 ' + seg.page + ' 页' : '')
      : '';
  $('#tts-play').textContent = tts.paused ? '▶' : '⏸';
  $('#btn-read').classList.add('active');
}

export function playSegment(i) {
  if (!tts.segments.length) return;
  if (i < 0 || i >= tts.segments.length) {
    finishArticle();
    return;
  }
  const triggerAt = performance.now();
  const seq = stopPlayback();
  tts.mode = 'article';
  tts.index = i;
  tts.playing = true;
  tts.paused = false;

  const seg = tts.segments[i];
  const next = tts.segments[i + 1];
  tts.lastMetric = {
    mode: 'article',
    index: i,
    textLength: seg.text.length,
    chunks: tts.segments.length,
    firstChunkLength: seg.text.length,
    voice: ttsVoiceFor(seg.text, seg.lang),
    triggerAt: triggerAt,
    playingAt: 0,
    latencyMs: null,
    how: 'pending'
  };

  setTtsCurrent(seg.el || null);
  updateTtsBar(seg);

  playSpeech(seg.text, {
    seq: seq,
    rate: ttsRatePercent(),
    lang: seg.lang || '',
    onStart: (how) => {
      if (seq !== tts.seq) return;
      if (tts.lastMetric && !tts.lastMetric.playingAt) {
        const now = performance.now();
        tts.lastMetric.playingAt = now;
        tts.lastMetric.latencyMs = Math.round((now - tts.lastMetric.triggerAt) * 100) / 100;
        tts.lastMetric.how = how;
      }
      // 首句开始播放后再预取下一句，避免抢占首句合成带宽
      if (next) prefetchTtsUrl(next.text, next.lang);
    }
  }).then((r) => {
    if (seq !== tts.seq) return;
    if (r.how === 'none') {
      if (tts.lastMetric && tts.lastMetric.how === 'pending') tts.lastMetric.how = 'none';
      toast('语音引擎不可用，请检查网络或在「翻译设置…」里点击「安装 / 修复语音引擎」', 'err');
      stopTts();
      return;
    }
    if (tts.mode === 'article' && tts.playing && !tts.paused) {
      playSegment(i + 1);
    }
  });
}

export function toggleTtsPause() {
  if (tts.mode !== 'article' || !tts.segments.length) {
    startArticle();
    return;
  }
  if (tts.audio) {
    if (tts.paused) {
      tts.paused = false;
      tts.playing = true;
      if (tts.audio.error) {
        playSegment(tts.index);
        return;
      }
      tts.audio.play().catch((err) => {
        if (tts.paused || (err && err.name === 'AbortError')) return;
        if (tts.index >= 0 && tts.mode === 'article') playSegment(tts.index);
      });
    } else {
      tts.paused = true;
      tts.playing = false;
      try { tts.audio.pause(); } catch (_) {}
    }
  } else if (tts.utterance && window.speechSynthesis) {
    if (tts.paused) {
      window.speechSynthesis.resume();
      tts.paused = false;
      tts.playing = true;
    } else {
      window.speechSynthesis.pause();
      tts.paused = true;
      tts.playing = false;
    }
  } else if (tts.index >= 0) {
    playSegment(tts.index);
    return;
  }
  updateTtsBar(tts.segments[tts.index] || null);
}

export function nextTts(delta) {
  if (!tts.segments.length) return;
  const i = Math.max(0, Math.min(tts.segments.length - 1, tts.index + delta));
  playSegment(i);
}

export function stopTts() {
  ttsLoadToken++;
  stopPlayback();
  tts.mode = 'idle';
  tts.segments = [];
  tts.index = -1;
  tts.playing = false;
  tts.paused = false;
  tts.loading = false;
  tts.lastMetric = null;
  clearTtsCurrent();
  const bar = $('#tts-bar');
  if (bar) bar.hidden = true;
  const btn = $('#btn-read');
  if (btn) btn.classList.remove('active');
}

export function finishArticle() {
  stopTts();
  toast('朗读完成');
}

export async function startArticle() {
  if (tts.loading) return;
  if (tts.mode === 'article' && (tts.playing || tts.paused)) {
    toggleTtsPause();
    return;
  }
  if (!state.currentFile || (extOf(state.currentFile) !== 'pdf' && !hasReadableProseBlocks())) {
    stopTts();
    toast('当前文档没有可朗读的正文段落', 'warn');
    return;
  }
  const token = stopPlayback();
  const loadToken = ++ttsLoadToken;
  tts.loading = true;
  tts.lastMetric = null;
  clearTtsCurrent();
  tts.mode = 'article';
  tts.segments = [];
  tts.index = -1;
  tts.playing = false;
  tts.paused = false;

  const bar = $('#tts-bar');
  if (bar) bar.hidden = false;
  $('#tts-caption').textContent = '正在准备语音…';
  $('#tts-count').textContent = '';
  $('#btn-read').classList.add('active');

  try {
    const segs = await buildArticleSegments();
    if (token !== tts.seq) return;
    if (!segs.length) {
      stopTts();
      toast('这一页没有可朗读的文字');
      return;
    }
    tts.segments = segs;
    playSegment(0);
  } catch (e) {
    if (token !== tts.seq) return;
    stopTts();
    if (e.status === 409) {
      toast('PDF 朗读需要先安装 PDF 引擎（普通文档可独立安装语音引擎）：顶部菜单「视图 → 翻译设置…」→ 安装 / 修复 PDF 引擎', 'err');
    } else {
      toast('朗读失败：' + e.message, 'err');
    }
  } finally {
    if (loadToken === ttsLoadToken) tts.loading = false;
  }
}

export function initTts() {
  loadTranslateStatus();

  $('#btn-read').addEventListener('click', startArticle);
  $('#tts-play').addEventListener('click', toggleTtsPause);
  $('#tts-prev').addEventListener('click', () => nextTts(-1));
  $('#tts-next').addEventListener('click', () => nextTts(1));
  $('#tts-stop').addEventListener('click', stopTts);

  $('#tts-rate').addEventListener('change', () => {
    const v = parseFloat($('#tts-rate').value) || 1;
    tts.rate = v;
    // 已合成的音频不重新请求：用 playbackRate 按比例补偿，立即生效且不打断当前句
    if (tts.audio && tts.audioBaseRate > 0) {
      try {
        tts.audio.playbackRate = Math.min(4, Math.max(0.25, v / tts.audioBaseRate));
      } catch (_) { /* ignore */ }
    }
  });

  $('#wt-speak').addEventListener('click', () => {
    const word = (wordTip.data && wordTip.data.word) || $('#wt-word').textContent;
    if (word) speakOne(word, null);
  });

  window.addEventListener('beforeunload', stopPlayback);
}
