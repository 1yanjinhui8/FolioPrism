/* ==========================================================================
   FolioPrism（棱阅）—— 文档正文后处理：能力识别、图片/链接/视频、代码高亮与目录大纲
   ========================================================================== */

import {
  $, $$, escapeHtml, escapeAttr, extOf, VIDEO_EXT, resolveRelative, toast
} from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { assetUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

export const DOM_NON_PROSE_BASE =
  '.trans-block, .bi-zh, .doc-meta, .doc-fallback-notice, .err-card, .card, .welcome, ' +
  'pre, .code-block, .video-embed, .sheet-tabs, .sheet-body, .img-error';

export const DOM_NON_PROSE_SELECTOR = DOM_NON_PROSE_BASE + ', .pdf-wrap';

export function hasReadableProseBlocks() {
  const sel = '#content h1, #content h2, #content h3, #content h4, ' +
    '#content p, #content li, #content td, #content th, #content figcaption';
  return $$(sel).some((el) => {
    if (el.closest(DOM_NON_PROSE_SELECTOR)) return false;
    if (el.tagName === 'LI' && el.querySelector('p, ul, ol')) return false;
    if (el.querySelector('img, video, iframe, pre')) return false;
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (t.length < 2) return false;
    const letters = (t.match(/\p{L}/gu) || []).length;
    return letters >= 2;
  });
}

export function hasVisibleDocBody(container) {
  if (!container) return false;
  if (container.querySelector('img, pre, table, video, iframe')) return true;
  return Array.from(container.childNodes).some((n) => {
    if (n.nodeType === 3) return Boolean((n.nodeValue || '').trim());
    if (n.nodeType !== 1) return false;
    if (n.classList && (n.classList.contains('doc-meta') || n.classList.contains('doc-fallback-notice'))) {
      return false;
    }
    return Boolean((n.textContent || '').trim());
  });
}

export function makeDocFallbackNotice(msg) {
  const box = document.createElement('div');
  box.className = 'doc-fallback-notice';
  box.setAttribute('role', 'status');
  box.textContent = String(msg || '');
  return box;
}

/** 按序号绑定：同一张图在文中出现多次时，点第二张也能从第二张开始翻 */
export function bindZoom(img, index) {
  img.addEventListener('click', () => {
    if (typeof actions.openLightbox === 'function') actions.openLightbox(index);
  });
}

/**
 * 第 1 步（最关键）：图片重写
 * 把 Markdown 里的 ../../../_images/xxx.png 交给 /api/asset 翻译成磁盘真实路径。
 */
export function rewriteImages(filePath) {
  const c = $('#content');
  state.lightboxItems = [];
  let imgIndex = 0;

  $$('img', c).forEach((img) => {
    const raw = img.getAttribute('src') || '';
    const alt = img.getAttribute('alt') || '';

    // 远程图 / 内联 base64 图不动；远程图不带 Referer，减少像素追踪泄露
    if (/^(https?:|data:)/i.test(raw)) {
      if (/^https?:/i.test(raw)) img.referrerPolicy = 'no-referrer';
      const idx = state.lightboxItems.push({ src: raw, caption: alt }) - 1;
      bindZoom(img, idx);
      return;
    }

    // 视频文件被当成图片引用时，换成播放器
    if (VIDEO_EXT.indexOf(extOf(raw)) >= 0) {
      const fig = document.createElement('figure');
      fig.className = 'video-embed';
      fig.innerHTML = '<div class="video-frame"><video controls preload="metadata" src="' +
        escapeAttr(assetUrl(filePath, raw)) + '"></video></div>';
      const p = img.closest('p');
      const target = p && p.childNodes.length === 1 ? p : img;
      if (target.parentNode) target.replaceWith(fig);
      return;
    }

    // 包进 <figure>（若 img 独占一个 <p>，整段替换，避免非法嵌套）
    const fig = document.createElement('figure');
    fig.className = 'md-figure';
    const p = img.parentElement;
    const alone = p && p.tagName === 'P' && p.childNodes.length === 1 && p.firstChild === img;
    const anchor = alone ? p : img;
    if (!anchor.parentNode) return;
    anchor.parentNode.insertBefore(fig, anchor);
    fig.appendChild(img);
    if (alone) p.remove();

    if (alt) {
      const cap = document.createElement('figcaption');
      cap.textContent = alt;
      fig.appendChild(cap);
    }

    img.removeAttribute('width');
    img.removeAttribute('height');
    // 首屏 3 张立即加载，其余交给浏览器懒加载：长文几十张图不再同时解码
    img.loading = imgIndex++ < 3 ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';

    img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    img.addEventListener('error', () => {
      const box = document.createElement('div');
      box.className = 'img-error';
      box.innerHTML = '图片加载失败：<code>' + escapeHtml(raw) + '</code>';
      if (fig.parentNode) fig.replaceWith(box);
    }, { once: true });

    img.src = assetUrl(filePath, raw);
    const idx = state.lightboxItems.push({ src: img.src, caption: alt }) - 1;
    bindZoom(img, idx);
  });
}

/**
 * 第 2 步：链接分流。
 *   外链      → 新窗口
 *   站内相对  → 直接在阅读器里打开目标文件（以前点了会跳到 file:// 或 404）
 */
export function fixLinks(filePath) {
  $$('#content a').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href) || /^tel:/i.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return;
    }
    // 危险协议不能只是“不处理”：<a href="file:///C:/..."> 仍然可点。
    // 直接摘掉 href，保留文字，让用户知道这里的东西被拦了。
    if (/^\s*(javascript|vbscript|data|file|blob):/i.test(href)) {
      a.removeAttribute('href');
      a.classList.add('link-blocked');
      a.title = '已阻止不安全的链接：' + href.slice(0, 80);
      return;
    }
    if (!href || href.charAt(0) === '#') return;
    if (!filePath) return;

    const hashAt = href.indexOf('#');
    const rawPath = hashAt >= 0 ? href.slice(0, hashAt) : href;
    const hash = hashAt >= 0 ? href.slice(hashAt + 1) : '';
    if (!rawPath) return;

    const target = resolveRelative(filePath, rawPath);
    a.removeAttribute('href');
    a.classList.add('internal-link');
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      if (typeof actions.openFile !== 'function') return;
      actions.openFile(target).then((ok) => {
        if (!ok) {
          toast('无法打开：' + target, 'err');
          return;
        }
        if (!hash) return;
        let el = null;
        try { el = document.getElementById(decodeURIComponent(hash)); } catch (_) { el = null; }
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  });
}

/* ---------------------------------------------------------------- 第 3 步：视频自动嵌入 */

const RE_BILI = /https?:\/\/(?:www\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]+)/i;
const RE_YT = /https?:\/\/(?:www\.)?(?:youtu\.be\/|youtube\.com\/watch\?v=)([0-9A-Za-z_-]+)/i;
const RE_VIDEO_ANY = /https?:\/\/(?:www\.)?bilibili\.com\/video\/BV[0-9A-Za-z]+|https?:\/\/(?:www\.)?youtu\.be\/[0-9A-Za-z_-]+|https?:\/\/(?:www\.)?youtube\.com\/watch\?v=[0-9A-Za-z_-]+/i;

export function makeVideoFigure(url, label) {
  const bm = RE_BILI.exec(url);
  const ym = RE_YT.exec(url);
  let embed = '';
  if (bm) embed = 'https://player.bilibili.com/player.html?bvid=' + bm[1] + '&autoplay=0&high_quality=1&danmaku=0';
  else if (ym) embed = 'https://www.youtube.com/embed/' + ym[1];

  const fig = document.createElement('figure');
  fig.className = 'video-embed';
  fig.innerHTML =
    '<figcaption class="video-caption">' + escapeHtml(label || '视频') + '</figcaption>' +
    '<div class="video-frame"><iframe src="' + escapeAttr(embed) +
    '" allowfullscreen scrolling="no" frameborder="0"></iframe></div>' +
    '<div class="video-actions"><a href="' + escapeAttr(url) +
    '" target="_blank" rel="noopener">在新窗口打开 ↗</a></div>';
  return fig;
}

export function embedVideos(filePath) {
  const seen = Object.create(null);

  // 3a) 段落里的视频链接（含 B 站裸 URL、Markdown 链接两种）
  $$('#content p').forEach((p) => {
    if (p.closest('.video-embed')) return;
    const text = p.textContent || '';
    const m = RE_VIDEO_ANY.exec(text);
    if (!m) return;
    const url = m[0];
    if (seen[url]) { p.remove(); return; }
    seen[url] = true;
    // 保留原文案作为说明，内容不丢
    p.replaceWith(makeVideoFigure(url, text.trim()));
  });

  // 3b) 本地视频文件链接 -> <video>
  $$('#content a').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (VIDEO_EXT.indexOf(extOf(href)) < 0) return;
    const fig = document.createElement('figure');
    fig.className = 'video-embed';
    fig.innerHTML = '<div class="video-frame"><video controls preload="metadata" src="' +
      escapeAttr(assetUrl(filePath, href)) + '"></video></div>';
    const p = a.closest('p');
    (p && p.textContent.trim() === a.textContent.trim() ? p : a).replaceWith(fig);
  });
}

/* ---------------------------------------------------------------- 第 4 步：代码高亮 + 复制 */

export function makeCopyButton(getText) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'code-copy';
  btn.textContent = '复制';
  btn.addEventListener('click', async () => {
    const text = getText();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      btn.textContent = '已复制 ✓';
      btn.classList.add('done');
    } catch (_) {
      btn.textContent = '复制失败';
    }
    setTimeout(() => { btn.textContent = '复制'; btn.classList.remove('done'); }, 1500);
  });
  return btn;
}

/** 构建代码块包装元素（不操作现有 DOM，由调用方负责挂载） */
export function wrapPre(pre, lang) {
  const wrap = document.createElement('div');
  wrap.className = 'code-block';
  const head = document.createElement('div');
  head.className = 'code-head';
  const label = document.createElement('span');
  label.className = 'code-lang';
  label.textContent = lang || 'text';
  head.appendChild(label);
  const code = pre.querySelector('code') || pre;
  head.appendChild(makeCopyButton(() => code.innerText || code.textContent || ''));
  wrap.appendChild(head);
  wrap.appendChild(pre);
  return wrap;
}

export function enhanceCode() {
  const hljs = lib.hljs || (lib.hljs = grabLib('hljs'));
  $$('#content pre').forEach((pre) => {
    if (pre.closest('.code-block')) return;
    const code = pre.querySelector('code') || pre;
    const m = /language-([\w+-]+)/.exec(code.className || '');
    const lang = m ? m[1] : 'text';
    if (hljs) {
      try { hljs.highlightElement(code); } catch (_) { /* ignore */ }
    }
    const parent = pre.parentNode;
    const next = pre.nextSibling;
    const wrap = wrapPre(pre, lang);
    if (parent) parent.insertBefore(wrap, next);
  });
}

/* ---------------------------------------------------------------- 第 5 步：目录大纲 */

export function slugify(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\w\u4e00-\u9fa5\-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
}

export function clearToc(hint) {
  const toc = $('#toc');
  state.tocLinks = [];
  if (!toc) return;
  toc.innerHTML = '<div class="toc-empty">' + escapeHtml(hint || '当前文档暂无标题目录') + '</div>';
}

export function buildToc() {
  const toc = $('#toc');
  if (!toc) return;
  toc.innerHTML = '';
  state.tocLinks = [];

  const heads = $$('#content h1, #content h2, #content h3');
  if (!heads.length) {
    clearToc();
    return;
  }
  const used = Object.create(null);

  heads.forEach((h, i) => {
    let base = slugify(h.textContent) || ('section-' + i);
    let id = base;
    let n = 1;
    while (used[id]) { id = base + '-' + (++n); }
    used[id] = true;
    h.id = id;

    const a = document.createElement('a');
    a.href = '#' + id;
    a.textContent = (h.textContent || '').trim();
    a.className = 'lv' + Math.min(4, Number(h.tagName.slice(1)));
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      history.replaceState(null, '', '#' + id);
    });
    toc.appendChild(a);
    state.tocLinks.push({ a: a, h: h });
  });
}

/**
 * 只等首屏/已经开始的图片。
 * 以前等全部图片、超时 25 秒：一张远程图挂住，整页恢复阅读位置就要卡 25 秒。
 */
export function settleImages(timeout) {
  const all = $$('#content img');
  const nearViewport = window.innerHeight * 1.5;
  const imgs = all.filter((img) => {
    if (img.loading !== 'lazy' || img.complete) return true;
    const r = img.getBoundingClientRect();
    return r.top < nearViewport;
  });
  if (!imgs.length) return Promise.resolve();
  const limit = timeout || 4000;
  return new Promise((resolve) => {
    let left = imgs.length;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const timer = setTimeout(finish, limit);
    const tick = () => { if (--left <= 0) { clearTimeout(timer); finish(); } };
    imgs.forEach((img) => {
      if (img.complete) { tick(); return; }
      img.addEventListener('load', tick, { once: true });
      img.addEventListener('error', tick, { once: true });
    });
  });
}
