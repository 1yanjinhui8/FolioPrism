/* ==========================================================================
   FolioPrism（棱阅）—— 双语对照翻译引擎、语言探测与逐句切分
   ========================================================================== */

import { $, $$, extOf, toast } from '../core/dom.js';
import { state, LS, runtimeCfg, actions } from '../core/state.js';
import { apiPost } from '../core/api.js';
import { DOM_NON_PROSE_SELECTOR, hasReadableProseBlocks } from '../renderers/prose.js';

export const bi = {
  mode: 'off', // off | dual | zh
  running: false,
  gen: 0,
  file: null,
  cache: new Map(), // 原文 -> 译文（跨文件复用）
  units: [], // 每一条待翻译的句子/段落
  originals: new Map() // 逐句重排前的原始 HTML，关闭双语时还原
};

export function updateBilingualButton(done, total) {
  const btn = $('#btn-bilingual');
  if (!btn) return;
  btn.classList.toggle('active', bi.mode !== 'off');
  if (bi.running && total) {
    btn.textContent = '译 ' + done + '/' + total;
  } else if (bi.mode === 'dual') {
    btn.textContent = '双语 ✓';
  } else if (bi.mode === 'zh') {
    btn.textContent = '仅译文';
  } else {
    btn.textContent = '双语';
  }
}

export function resetBilingual() {
  if (typeof actions.hideWordTip === 'function') actions.hideWordTip();
  clearBilingualDom();
  bi.mode = 'off';
  document.body.classList.remove('trans-dual', 'trans-zh');
  document.body.classList.add('trans-off');
  updateBilingualButton();
}

export function resetBilingualAfterConfigChange() {
  bi.cache.clear();
  clearBilingualDom();
  bi.mode = 'off';
  document.body.classList.remove('trans-dual', 'trans-zh');
  document.body.classList.add('trans-off');
  updateBilingualButton();
}

export function setBilingualMode(mode, opts) {
  if (mode !== 'off' && !state.translatable) {
    toast('当前文件不支持正文双语；PDF 请用页面上的「双语翻译」', 'warn');
    return;
  }
  // 双语会重排正文，正在朗读的节点会失效，先停掉
  if (typeof actions.isTtsActive === 'function' && actions.isTtsActive() && typeof actions.stopTts === 'function') {
    actions.stopTts();
  }
  bi.mode = mode;
  try { localStorage.setItem(LS.bilingual, mode); } catch (_) { /* ignore */ }
  document.body.classList.remove('trans-off', 'trans-dual', 'trans-zh');
  document.body.classList.add('trans-' + mode);
  updateBilingualButton();
  if (mode === 'off') {
    clearBilingualDom();
    toast('已关闭双语对照');
    return;
  }
  translateCurrent(opts);
}

/** 关闭双语时把逐句重排过的正文还原，并清掉所有译文节点 */
export function clearBilingualDom() {
  bi.gen++;
  bi.running = false;
  $$('#content .bi-lines-host').forEach((el) => {
    const html = bi.originals.get(el);
    if (html != null) el.innerHTML = html;
    el.classList.remove('bi-lines-host');
  });
  bi.originals.clear();
  $$('#content .trans-block').forEach((n) => n.remove());
  $$('#content .trans-src-text').forEach((span) => span.replaceWith(...Array.from(span.childNodes)));
  $$('#content .trans-src, #content .trans-host').forEach((el) => {
    el.classList.remove('trans-src', 'trans-host', 'has-trans');
  });
  bi.units = [];
  bi.file = null;
  // 还原后的朗读按钮是 innerHTML 重建的，事件丢了，重新挂一遍
  if (typeof actions.enhanceTts === 'function') actions.enhanceTts();
}

function wrapSource(el) {
  if (el.querySelector(':scope > .trans-src-text')) return;
  const span = document.createElement('span');
  span.className = 'trans-src-text';
  while (el.firstChild) span.appendChild(el.firstChild);
  el.appendChild(span);
}

const RE_KANA = /[぀-ヿ]/;
const RE_HANGUL = /[가-힯]/;
const RE_HAN = /[一-鿿]/;
const RE_ARABIC = /[؀-ۿ]/;
const RE_DEVANAGARI = /[ऀ-ॿ]/;
const RE_THAI = /[฀-๿]/;
const RE_CYRILLIC = /[Ѐ-ӿ]/;
const RE_LATIN = /[A-Za-zÀ-ÿ]/;

export function hasKana(s) { return RE_KANA.test(s); }
export function hasHangul(s) { return RE_HANGUL.test(s); }
export function hasHan(s) { return RE_HAN.test(s); }
export function hasArabic(s) { return RE_ARABIC.test(s); }
export function hasDevanagari(s) { return RE_DEVANAGARI.test(s); }
export function hasThai(s) { return RE_THAI.test(s); }
export function hasCyrillic(s) { return RE_CYRILLIC.test(s); }

/** 某类字符占这段文字字母总数的比例 */
function charRatio(text, re) {
  const chars = String(text || '').match(/\p{L}/gu) || [];
  if (!chars.length) return 0;
  let n = 0;
  for (const ch of chars) if (re.test(ch)) n++;
  return n / chars.length;
}

export function localeForText(text) {
  if (hasKana(text)) return 'ja';
  if (hasHangul(text)) return 'ko';
  if (hasHan(text)) return state.docLang && /^zh-TW/i.test(state.docLang) ? 'zh-TW' : 'zh';
  if (hasArabic(text)) return 'ar';
  if (hasDevanagari(text)) return 'hi';
  if (hasThai(text)) return 'th';
  if (hasCyrillic(text)) return 'ru';
  return state.docLang || 'en';
}

export function targetLang() {
  return (runtimeCfg.trans && runtimeCfg.trans.targetLang) || 'zh-CN';
}

export function sourceSetting() {
  return (runtimeCfg.trans && runtimeCfg.trans.sourceLang) || 'auto';
}

/**
 * 这段文字已经是目标语言时就不再翻译。
 *
 * 判断必须按「占比」而不是「出现过」：英文段落里夹一个中文词
 * （比如 "使用 Vibe Coding 来写代码"）以前会被整段跳过、永远不出译文。
 */
export function shouldSkipTranslation(text) {
  const t = String(text || '');
  const target = targetLang();
  const han = charRatio(t, RE_HAN);
  const latin = charRatio(t, RE_LATIN);

  if (/^zh/i.test(target)) {
    if (state.docLang === 'ja') return false;
    return han >= 0.5 && han > latin && !hasKana(t) && !hasHangul(t);
  }
  if (target === 'ja') return charRatio(t, RE_KANA) >= 0.2;
  if (target === 'ko') return charRatio(t, RE_HANGUL) >= 0.5;
  if (target === 'ru') return charRatio(t, RE_CYRILLIC) >= 0.5;
  if (target === 'ar') return charRatio(t, RE_ARABIC) >= 0.5;
  if (target === 'hi') return charRatio(t, RE_DEVANAGARI) >= 0.5;
  if (target === 'th') return charRatio(t, RE_THAI) >= 0.5;
  if (target === 'en') return state.docLang === 'en' && latin >= 0.5;
  // 拉丁语系之间只有文档语言正好等于目标语言才跳过
  if (latin >= 0.5) return !!state.docLang && state.docLang === target;
  return false;
}

export function guessDocLang(text) {
  const s = String(text || '');
  if (hasKana(s)) return 'ja';
  if (hasHangul(s)) return 'ko';
  if (hasHan(s)) return 'zh';
  if (hasArabic(s)) return 'ar';
  if (hasDevanagari(s)) return 'hi';
  if (hasThai(s)) return 'th';
  if (hasCyrillic(s)) return 'ru';
  if (/[ăâđêôơư]/i.test(s)) return 'vi';
  if (/[ğışçöü]/i.test(s)) return 'tr';
  if (/[ąćęłńóśźż]/i.test(s)) return 'pl';
  if (/[äöüß]/.test(s)) return 'de';
  if (/[ãõ]/i.test(s)) return 'pt';
  if (/[ñ¿¡]/.test(s)) return 'es';
  if (/œ/.test(s)) return 'fr';
  if (/[àâçéèêëîïôùûüÿ]/.test(s)) return 'fr';
  return '';
}

export async function detectDocLanguage(text, fileFor) {
  const targetFile = fileFor || state.currentFile || '';
  const stillCurrent = () => !targetFile || state.currentFile === targetFile;

  const src = sourceSetting();
  if (src && src !== 'auto') {
    if (stillCurrent()) state.docLang = src;
    return src;
  }
  const sample = String(text || '').replace(/\s+/g, ' ').slice(0, 2000);
  if (!sample) return '';

  // 先按文字脚本/变音符号快速判断，让朗读音色立刻正确；再用服务端检测修正
  const guess = guessDocLang(sample);
  if (guess && stillCurrent()) state.docLang = guess;

  try {
    const r = await apiPost('/api/detect', { text: sample });
    // 检测是异步的：期间用户可能已经切换文件，别把语言写到新文档上
    if (r && r.lang && stillCurrent()) state.docLang = r.lang;
  } catch (_) {
    /* 检测失败就保留本地判断 */
  }
  return state.docLang;
}

function collectTransBlocks() {
  const sel = '#content p, #content h1, #content h2, #content h3, #content h4, ' +
    '#content li, #content td, #content th, #content figcaption';
  return $$(sel).filter((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR)) return false;
    if (el.tagName === 'LI' && el.querySelector('p, ul, ol')) return false;
    if (el.querySelector('img, video, iframe, pre')) return false;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t.length < 2) return false;
    const letters = (t.match(/\p{L}/gu) || []).length;
    if (letters < 2) return false;
    if (shouldSkipTranslation(t)) return false;
    return true;
  });
}

/* ---------------------------- 逐句切分 ---------------------------- */

/** 把一段英文/多语切成句子，返回相对 textContent 的起止位置 */
export function splitSentences(raw) {
  const text = String(raw || '');
  if (!text.trim()) return [];

  // 先把缩写、小数、人名首字母里的句点保护起来，避免误切
  const protectedText = text
    .replace(/(\d)\.(\d)/g, '$1\u0001$2')
    .replace(/\b([A-Z])\./g, '$1\u0001')
    // 内部带点的缩写要把每个点都保护起来，否则 e.g. 会被切成 e. / g.
    .replace(/\b(e\.g|i\.e|a\.k\.a|Ph\.D)\./gi, (m) => m.replace(/\./g, '\u0001'))
    .replace(
      /\b(et al|Fig|Figs|Eq|Eqs|Sec|Secs|Dr|Mr|Mrs|Ms|vs|cf|approx|No|Ref|Refs|Tab|Alg|etc|Inc|Ltd|Corp)\./gi,
      (m) => m.slice(0, -1) + '\u0001'
    );

  const re = /[^.!?。！？؟۔।॥]+[.!?。！？؟۔।॥]+["'”’)\]]*\s*/g;
  const spans = [];
  let m;
  let last = 0;
  while ((m = re.exec(protectedText)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
    last = m.index + m[0].length;
  }
  if (last < text.length) spans.push([last, text.length]);

  const out = [];
  for (const [a0, b0] of spans) {
    let a = a0;
    let b = b0;
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    if (b > a) out.push({ start: a, end: b, text: text.slice(a, b) });
  }

  // 太短的碎片（比如单独一个编号）并到上一句，避免译文碎成渣
  const merged = [];
  for (const s of out) {
    if (merged.length && (s.text.length < 15 || !/[A-Za-z0-9]/.test(s.text))) {
      const p = merged[merged.length - 1];
      p.end = s.end;
      p.text = text.slice(p.start, p.end).trim();
    } else {
      merged.push(s);
    }
  }
  return merged;
}

function textNodeIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let pos = 0;
  while (walker.nextNode()) {
    const n = walker.currentNode;
    const len = (n.nodeValue || '').length;
    if (!len) continue;
    nodes.push({ node: n, start: pos, end: pos + len });
    pos += len;
  }
  return nodes;
}

function locateOffset(nodes, offset, isEnd) {
  for (let i = 0; i < nodes.length; i++) {
    const it = nodes[i];
    if (offset < it.end) return { node: it.node, offset: offset - it.start };
    if (offset === it.end) {
      if (isEnd) return { node: it.node, offset: it.node.nodeValue.length };
      if (i + 1 < nodes.length) return { node: nodes[i + 1].node, offset: 0 };
      return { node: it.node, offset: it.node.nodeValue.length };
    }
  }
  const last = nodes[nodes.length - 1];
  return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
}

/** 把块拆成「英文行 / 中文行」交替的结构，保留链接、粗体等行内标记 */
function buildSentenceLines(el, sentences) {
  const nodes = textNodeIndex(el);
  const frags = sentences.map((s) => {
    const a = locateOffset(nodes, s.start, false);
    const b = locateOffset(nodes, s.end, true);
    if (!a || !b) return document.createDocumentFragment();
    try {
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
      return r.cloneContents();
    } catch (_) {
      return document.createDocumentFragment();
    }
  });

  const holder = document.createElement('div');
  holder.className = 'bi-lines';
  const lines = [];
  sentences.forEach((s, i) => {
    const en = document.createElement('div');
    en.className = 'bi-en';
    en.appendChild(frags[i]);
    if (typeof actions.makeTtsButton === 'function') {
      en.appendChild(actions.makeTtsButton(s.text, en));
    }
    const zh = document.createElement('div');
    zh.className = 'bi-zh';
    holder.appendChild(en);
    holder.appendChild(zh);
    lines.push({ text: s.text, zhEl: zh, enEl: en });
  });

  el.innerHTML = '';
  el.appendChild(holder);
  return lines;
}

export function setTranslatedNodeText(el, zh) {
  const text = String(zh || '');
  const clean = typeof actions.ttsClean === 'function'
    ? actions.ttsClean(text)
    : text.replace(/\s+/g, ' ').trim();
  const hasBtn = !!el.querySelector(':scope > .tts-block-btn');
  if (el.dataset.transText === text && (!clean || hasBtn)) return;
  el.dataset.transText = text;
  el.textContent = text;
  if (clean && typeof actions.makeTtsButton === 'function') {
    const readTrans = () => (
      typeof actions.readableTranslationText === 'function'
        ? actions.readableTranslationText(el)
        : text
    );
    el.appendChild(
      actions.makeTtsButton(readTrans, el, {
        title: '朗读这一段译文',
        lang: () => targetLang()
      })
    );
  }
}

/** 收集这一页所有翻译单元：多句段落拆成逐句，单句/标题保持整块 */
function collectUnits() {
  const units = [];
  collectTransBlocks().forEach((el) => {
    const raw = el.textContent || '';
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) return;

    const isHeading = /^H[1-4]$/.test(el.tagName);
    if (!isHeading) {
      const sentences = splitSentences(raw);
      if (sentences.length > 1) {
        const clean = el.cloneNode(true);
        $$('.tts-block-btn', clean).forEach((n) => n.remove());
        bi.originals.set(el, clean.innerHTML);
        const lines = buildSentenceLines(el, sentences);
        el.classList.add('bi-lines-host');
        lines.forEach((line) => {
          units.push({
            text: line.text,
            zh: '',
            fill: (zh) => {
              setTranslatedNodeText(line.zhEl, zh);
              line.zhEl.classList.add('filled');
              // 「仅译文」模式只隐藏已经有译文的英文行：
              // 翻译失败/还没返回的句子仍显示原文，不会变成空白
              if (zh) line.enEl.classList.add('has-trans');
            }
          });
        });
        return;
      }
    }

    const host = el.tagName === 'LI' || el.tagName === 'TD' || el.tagName === 'TH';
    if (host) {
      el.classList.add('trans-src', 'trans-host');
      wrapSource(el);
    } else {
      el.classList.add('trans-src');
    }

    let node = null;
    units.push({
      text: text,
      zh: '',
      fill: (zh) => {
        if (!node) {
          node = document.createElement('span');
          node.className =
            'trans-block' +
            (host ? ' in-host' : '') +
            (el.tagName === 'TD' || el.tagName === 'TH' ? ' in-cell' : '');
          if (host) el.appendChild(node);
          else if (el.parentNode) el.parentNode.insertBefore(node, el.nextSibling);
          el.classList.add('has-trans');
        }
        setTranslatedNodeText(node, zh);
      }
    });
  });
  return units;
}

export async function translateCurrent(opts) {
  if (bi.running) return false;
  if (!state.currentFile || !state.translatable) return false;
  const file = state.currentFile;

  if (bi.file !== file || !bi.units.length) {
    bi.file = file;
    bi.units = collectUnits();
  }

  const units = bi.units;
  if (!units.length) {
    const hasProse = extOf(file) === 'pdf' ? false : hasReadableProseBlocks();
    bi.mode = 'off';
    bi.file = null;
    bi.units = [];
    document.body.classList.remove('trans-dual', 'trans-zh');
    document.body.classList.add('trans-off');
    updateBilingualButton();
    if (!(opts && opts.autoResume)) {
      try { localStorage.setItem(LS.bilingual, 'off'); } catch (_) { /* ignore */ }
    }
    if (!hasProse) {
      state.translatable = false;
      toast('当前文档没有可翻译的正文段落', 'warn');
    } else {
      toast('当前文档已是目标语言，无需翻译');
    }
    return false;
  }

  if (bi.mode === 'zh') toast('只显示译文（未翻译的句子仍保留原文）');

  // 先把已经缓存的译文填进去（切换文件回来时立刻可见）
  units.forEach((u) => {
    if (!u.zh) u.zh = bi.cache.get(u.text) || '';
    if (u.zh) u.fill(u.zh);
  });

  const unique = [];
  const seen = Object.create(null);
  units.forEach((u) => {
    if (!seen[u.text]) {
      seen[u.text] = true;
      unique.push(u.text);
    }
  });
  const missing = unique.filter((t) => !bi.cache.has(t));
  const total = unique.length;
  let done = total - missing.length;

  if (!missing.length) {
    updateBilingualButton(total, total);
    return;
  }

  const gen = ++bi.gen;
  bi.running = true;
  updateBilingualButton(done, total);

  let failed = 0;
  try {
    const BATCH = 20;
    for (let i = 0; i < missing.length; i += BATCH) {
      if (gen !== bi.gen) return;
      const part = missing.slice(i, i + BATCH);
      const r = await apiPost('/api/translate', { texts: part });
      const trs = (r && r.translations) || [];
      let got = 0;
      part.forEach((t, j) => {
        const zh = trs[j] ? String(trs[j]).trim() : '';
        if (!zh) {
          failed++;
          return;
        }
        // 译文和原文相同通常意味着服务端没翻（纯数字/公式），不算失败
        if (zh !== t) bi.cache.set(t, zh);
        got++;
      });
      // 只按实际成功条数推进，不要用 part.length 假装全部完成
      done += got;
      if (gen !== bi.gen) return;
      units.forEach((u) => {
        if (!u.zh) u.zh = bi.cache.get(u.text) || '';
        if (u.zh) u.fill(u.zh);
      });
      updateBilingualButton(done, total);
    }
    if (gen === bi.gen) {
      if (failed) {
        toast('双语已生成，但有 ' + failed + ' 句翻译失败，可再次点击「双语」重试', 'warn');
      } else {
        toast('逐句双语已生成，共 ' + total + ' 句');
      }
    }
  } catch (e) {
    if (gen === bi.gen) toast('翻译失败：' + e.message, 'err');
  } finally {
    if (gen === bi.gen) {
      bi.running = false;
      updateBilingualButton(done, total);
    }
  }
}
