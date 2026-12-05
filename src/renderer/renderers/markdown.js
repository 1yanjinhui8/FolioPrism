/* ==========================================================================
   FolioPrism（棱阅）—— Markdown / HTML 阅读模式 / 纯文本与代码文件渲染器
   ========================================================================== */

import { $, $$, escapeHtml, formats, extOf, toast } from '../core/dom.js';
import { state, actions, getOpenSeq } from '../core/state.js';
import { api } from '../core/api.js';
import { lib, grabLib, warnOptionalLibsOnce, warnMissingHljsOnce } from '../core/libs.js';
import { sanitizeHtml } from '../core/sanitize.js';
import {
  hasReadableProseBlocks, hasVisibleDocBody, makeDocFallbackNotice,
  rewriteImages, fixLinks, embedVideos, wrapPre, enhanceCode, buildToc, clearToc
} from './prose.js';

/**
 * 纯 DOM 安全 Markdown 语义降级渲染器（绝不使用 innerHTML）：
 * 当 marked 缺失、不可用或解析抛错时，提取标题/列表/代码块/分隔线/段落，
 * 保证正文仍具备语义结构、目录大纲、代码复制与朗读能力，且天然免疫 XSS。
 */
export function renderMarkdownFallback(text) {
  const frag = document.createDocumentFragment();
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  let para = [];
  let listEl = null;
  let listTag = '';
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let codeLines = [];

  const flushPara = () => {
    if (!para.length) return;
    const p = document.createElement('p');
    p.textContent = para.join(' ');
    frag.appendChild(p);
    para = [];
  };

  const closeList = () => {
    listEl = null;
    listTag = '';
  };

  const flushFence = () => {
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    if (fenceLang && /^[\w+-]+$/.test(fenceLang)) {
      code.className = 'language-' + fenceLang;
    }
    code.textContent = codeLines.join('\n');
    pre.appendChild(code);
    frag.appendChild(pre);
    inFence = false;
    fenceChar = '';
    fenceLen = 0;
    fenceLang = '';
    codeLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const closeM = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closeM && closeM[1][0] === fenceChar && closeM[1].length >= fenceLen) {
        flushFence();
      } else {
        codeLines.push(line);
      }
      continue;
    }

    const fenceM = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceM) {
      const info = String(fenceM[2] || '').trim();
      if (!(fenceM[1][0] === '`' && info.indexOf('`') >= 0)) {
        flushPara();
        closeList();
        inFence = true;
        fenceChar = fenceM[1][0];
        fenceLen = fenceM[1].length;
        fenceLang = info.split(/\s+/)[0] || '';
        codeLines = [];
        continue;
      }
    }

    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }

    const headM = /^\s{0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (headM) {
      flushPara();
      closeList();
      const level = Math.min(4, headM[1].length);
      const h = document.createElement('h' + level);
      h.textContent = headM[2].trim();
      frag.appendChild(h);
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      closeList();
      frag.appendChild(document.createElement('hr'));
      continue;
    }

    const ulM = /^\s{0,3}[-*+]\s+(.+)$/.exec(line);
    if (ulM) {
      flushPara();
      if (!listEl || listTag !== 'UL') {
        listEl = document.createElement('ul');
        listTag = 'UL';
        frag.appendChild(listEl);
      }
      const li = document.createElement('li');
      li.textContent = ulM[1].trim();
      listEl.appendChild(li);
      continue;
    }

    const olM = /^\s{0,3}\d+[.)]\s+(.+)$/.exec(line);
    if (olM) {
      flushPara();
      if (!listEl || listTag !== 'OL') {
        listEl = document.createElement('ol');
        listTag = 'OL';
        frag.appendChild(listEl);
      }
      const li = document.createElement('li');
      li.textContent = olM[1].trim();
      listEl.appendChild(li);
      continue;
    }

    closeList();
    para.push(line.trim());
  }

  if (inFence) flushFence();
  flushPara();
  closeList();
  return frag;
}

/* ---------------------------------------------------------------- Markdown */

export function renderMarkdownFromData(data, filePath, isLocalPreview) {
  warnOptionalLibsOnce();
  const rawText = String(data && data.text != null ? data.text : '');
  const markedLib = lib.marked || (lib.marked = grabLib('marked'));
  let html = null;
  let fallbackReason = '';
  if (markedLib) {
    try {
      const rendered = typeof markedLib.parse === 'function'
        ? markedLib.parse(rawText, { gfm: true, breaks: false })
        : markedLib(rawText, { gfm: true, breaks: false });
      if (typeof rendered !== 'string') {
        throw new Error('marked 返回了非字符串结果');
      }
      // 消毒后再进 DOM：内嵌 HTML/事件属性/危险协议全部过滤
      html = sanitizeHtml(rendered);
    } catch (_) {
      html = null;
      fallbackReason = 'Markdown 渲染失败，已自动降级为纯文本语义排版';
    }
  } else {
    fallbackReason = 'Markdown 渲染库（marked）未加载或不可用，已自动降级为安全排版';
  }

  const c = $('#content');
  const metaLabel =
    escapeHtml(data.path) + ' · ' + data.size + ' 字节' +
    (data.encoding ? ' · ' + escapeHtml(data.encoding) : '') +
    (isLocalPreview ? ' · 浏览器本地预览' : '');
  c.innerHTML = '<div class="doc-meta">' + metaLabel + '</div>' + (html != null ? html : '');

  if (html == null) {
    c.appendChild(makeDocFallbackNotice(fallbackReason));
    c.appendChild(renderMarkdownFallback(rawText));
    toast(fallbackReason, 'warn');
  } else if (!hasVisibleDocBody(c)) {
    c.appendChild(makeDocFallbackNotice('该 Markdown 文档没有可显示的正文内容'));
  }

  rewriteImages(filePath);
  fixLinks(filePath);
  embedVideos(filePath);
  enhanceCode();
  buildToc();
  if (typeof actions.enhanceTts === 'function') actions.enhanceTts();
  state.translatable = hasReadableProseBlocks();
  if (typeof actions.detectDocLanguage === 'function') {
    actions.detectDocLanguage(rawText, filePath || data.path);
  }
}

export async function renderMarkdown(filePath, seq) {
  const data = await api('/api/read', { path: filePath });
  if (seq !== getOpenSeq()) return;
  renderMarkdownFromData(data, filePath, false);
}

/* ---------------------------------------------------------------- HTML */

/**
 * 本地 HTML 文档按「阅读模式」渲染：去掉脚本和样式，保留正文，
 * 这样也能用同一套双语对照。
 */
export function renderHtmlFromData(data, filePath, isLocalPreview) {
  warnOptionalLibsOnce();
  if (typeof DOMParser === 'undefined') throw new Error('DOMParser 不可用');
  const doc = new DOMParser().parseFromString(data.text, 'text/html');

  // 1) 去掉会执行代码或改变布局的标签
  $$('script, style, link, meta, iframe, object, embed, form, input, button, textarea, select, noscript', doc)
    .forEach((n) => n.remove());

  // 2) 去掉内联事件、危险协议和会影响布局的属性
  $$('*', doc).forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      if (attr.name === 'style' || attr.name === 'srcset' || attr.name === 'formaction') {
        el.removeAttribute(attr.name);
      }
      if (
        (attr.name === 'href' || attr.name === 'src') &&
        /^\s*(javascript|vbscript|data|file|blob):/i.test(attr.value) &&
        !(attr.name === 'src' && /^data:image\//i.test(attr.value))
      ) {
        el.removeAttribute(attr.name);
      }
    }
  });

  const body = doc.body;
  if (!body) throw new Error('这个 HTML 没有正文');

  // 3) 把包住标题/段落的 inline 外壳拆掉（老网页常见 <span> 包一切）
  $$('span, font, center', body).forEach((el) => {
    if (el.querySelector('h1, h2, h3, h4, h5, h6, p, div, ul, ol, table, blockquote')) {
      el.replaceWith(...Array.from(el.childNodes));
    }
  });

  // 4) 裸文本节点包成 <p>，否则双语对照收不到它
  const texts = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const t = walker.currentNode;
    if (!t.textContent.trim() || t.textContent.trim().length < 30) continue;
    const pe = t.parentElement;
    if (pe && pe.closest('p, h1, h2, h3, h4, h5, h6, li, td, th, blockquote, figcaption, pre, code')) {
      continue;
    }
    texts.push(t);
  }
  texts.forEach((t) => {
    const p = doc.createElement('p');
    p.textContent = t.textContent.trim();
    if (t.parentNode) t.parentNode.replaceChild(p, t);
  });

  const title = (doc.title || '').trim();
  const hasH1 = !!body.querySelector('h1');
  const c = $('#content');
  // 前面的“删标签”不是消毒：style、srcset、data: 图片、远程追踪像素都还在。
  // 统一再走一次白名单，保证 HTML 文档和 Markdown 的信任边界一致。
  const safeBody = sanitizeHtml(body.innerHTML);
  const metaLabel =
    escapeHtml(data.path) + ' · ' + data.size + ' 字节' +
    (data.encoding ? ' · ' + escapeHtml(data.encoding) : '') +
    (isLocalPreview ? ' · 浏览器本地预览' : '');
  c.innerHTML =
    '<div class="doc-meta">' + metaLabel + '</div>' +
    (title && !hasH1 ? '<h1 class="html-title">' + escapeHtml(title) + '</h1>' : '') +
    safeBody;

  if (!hasVisibleDocBody(c)) {
    c.appendChild(makeDocFallbackNotice('该 HTML 文档没有可显示的正文内容（原始内容可能为空或仅包含被过滤的脚本/样式）'));
  }

  rewriteImages(filePath);
  fixLinks(filePath);
  enhanceCode();
  buildToc();
  if (typeof actions.enhanceTts === 'function') actions.enhanceTts();
  state.translatable = hasReadableProseBlocks();
  if (typeof actions.detectDocLanguage === 'function') {
    actions.detectDocLanguage(body.textContent, filePath || data.path);
  }
}

export async function renderHtml(filePath, seq) {
  if (seq !== getOpenSeq()) return;
  const data = await api('/api/read', { path: filePath });
  if (seq !== getOpenSeq()) return;
  renderHtmlFromData(data, filePath, false);
}

/* ---------------------------------------------------------------- 文本 / 代码文件 */

export function renderTextFromData(data, filePath) {
  const lang = extOf(filePath) || 'text';
  const hljsLang = formats.hljsLangFor(filePath);
  const isPlain = !hljsLang;

  const c = $('#content');
  c.innerHTML =
    '<div class="doc-meta">' +
    escapeHtml(data.path) + ' · ' + data.size + ' 字节' +
    (data.encoding ? ' · ' + escapeHtml(data.encoding) : '') +
    '</div>';

  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = data.text;
  pre.appendChild(code);

  const hljs = lib.hljs || (lib.hljs = grabLib('hljs'));
  if (!isPlain && hljs) {
    if (!hljs.getLanguage || hljs.getLanguage(hljsLang)) {
      code.className = 'language-' + hljsLang;
      try { hljs.highlightElement(code); } catch (_) { /* ignore */ }
    } else {
      code.className = 'language-plaintext';
    }
  } else {
    code.className = 'language-plaintext';
    if (!isPlain && !hljs) {
      warnMissingHljsOnce();
    }
  }

  const wrap = wrapPre(pre, lang);
  wrap.classList.add('file-code');
  c.appendChild(wrap);
  clearToc();
}

export async function renderTextFile(filePath, seq) {
  const data = await api('/api/read', { path: filePath });
  if (seq !== getOpenSeq()) return;
  renderTextFromData(data, filePath);
}
