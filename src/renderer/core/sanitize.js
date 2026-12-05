/* ==========================================================================
   FolioPrism（棱阅）—— HTML 消毒器（DOMPurify 优先 + 加固白名单 basicSanitize 兜底）
   ========================================================================== */

import { escapeHtml } from './dom.js';
import { lib, grabLib, warnOptionalLibsOnce } from './libs.js';

/**
 * Markdown 允许内嵌原始 HTML，而 marked 从 v5 起不再消毒：
 * 一篇下载来的论文里写 <img onerror="..."> 就能在阅读器页面里执行脚本，
 * 进而同源读取任意本地文件和 API Key。所以进入 #content 之前必须过白名单。
 *
 * 优先用 DOMPurify（vendor/purify.min.js）；它没加载成功时退回下面的
 * 白名单实现，绝不允许“消毒失败就直接 innerHTML”。
 */
export const SAFE_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'cite', 'code', 'dd', 'del', 'details',
  'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'i', 'img', 'ins', 'kbd', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'small',
  'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr'
]);

// 不放行 id：Markdown 里的 id 可能和 #content/#toast 等应用元素重名，
// 属于 DOM clobbering；正文锚点本来由 buildToc 在消毒之后生成
export const SAFE_ATTR = [
  'href', 'src', 'alt', 'title', 'class', 'colspan', 'rowspan', 'start', 'reversed',
  'type', 'checked', 'disabled', 'align', 'lang', 'dir', 'scope'
];

export const DROP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'select', 'button',
  'link', 'meta', 'base', 'svg', 'math', 'template', 'noscript', 'video', 'audio', 'source',
  'track', 'canvas', 'frame', 'frameset', 'applet', 'marquee',
  'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'listing', 'head', 'portal', 'fencedframe'
]);

const HTML_NS = 'http://www.w3.org/1999/xhtml';

function getProtoGetter(ctor, prop) {
  try {
    if (ctor && ctor.prototype) {
      const d = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
      if (d && typeof d.get === 'function') return d.get;
    }
  } catch (_) { /* ignore */ }
  return null;
}

const NODE_TYPE_GET = typeof Node !== 'undefined' ? getProtoGetter(Node, 'nodeType') : null;
const NODE_VALUE_GET = typeof Node !== 'undefined' ? getProtoGetter(Node, 'nodeValue') : null;
const CHILD_NODES_GET = typeof Node !== 'undefined' ? getProtoGetter(Node, 'childNodes') : null;
const LOCAL_NAME_GET = typeof Element !== 'undefined' ? getProtoGetter(Element, 'localName') : null;
const TAG_NAME_GET = typeof Element !== 'undefined' ? getProtoGetter(Element, 'tagName') : null;
const NS_URI_GET = typeof Element !== 'undefined' ? getProtoGetter(Element, 'namespaceURI') : null;
const ATTRIBUTES_GET = typeof Element !== 'undefined' ? getProtoGetter(Element, 'attributes') : null;

function safeNodeType(node) {
  if (NODE_TYPE_GET) {
    try { return NODE_TYPE_GET.call(node); } catch (_) { /* mock DOM */ }
  }
  return node && typeof node.nodeType === 'number' ? node.nodeType : 0;
}

function safeNodeValue(node) {
  if (NODE_VALUE_GET) {
    try { return NODE_VALUE_GET.call(node); } catch (_) { /* mock DOM */ }
  }
  return node ? node.nodeValue : '';
}

function safeChildNodes(node) {
  if (CHILD_NODES_GET) {
    try { return CHILD_NODES_GET.call(node); } catch (_) { /* mock DOM */ }
  }
  return node && node.childNodes ? node.childNodes : [];
}

function safeLocalName(node) {
  if (typeof HTMLFormElement !== 'undefined' && node instanceof HTMLFormElement) return 'form';
  if (LOCAL_NAME_GET) {
    try { return String(LOCAL_NAME_GET.call(node) || '').toLowerCase(); } catch (_) { /* mock DOM */ }
  }
  if (TAG_NAME_GET) {
    try { return String(TAG_NAME_GET.call(node) || '').toLowerCase(); } catch (_) { /* mock DOM */ }
  }
  return String((node && (node.localName || node.tagName)) || '').toLowerCase();
}

function safeNamespaceUri(node) {
  if (NS_URI_GET) {
    try { return NS_URI_GET.call(node); } catch (_) { /* mock DOM */ }
  }
  return node && typeof node.namespaceURI === 'string' ? node.namespaceURI : HTML_NS;
}

function safeAttributes(node) {
  if (ATTRIBUTES_GET) {
    try { return ATTRIBUTES_GET.call(node); } catch (_) { /* mock DOM */ }
  }
  return node && node.attributes ? node.attributes : [];
}

function safeGetAttr(node, name) {
  if (typeof Element !== 'undefined' && Element.prototype && typeof Element.prototype.getAttribute === 'function') {
    try { return Element.prototype.getAttribute.call(node, name); } catch (_) { /* mock DOM */ }
  }
  return node && typeof node.getAttribute === 'function' ? node.getAttribute(name) : null;
}

function safeHasAttr(node, name) {
  if (typeof Element !== 'undefined' && Element.prototype && typeof Element.prototype.hasAttribute === 'function') {
    try { return Element.prototype.hasAttribute.call(node, name); } catch (_) { /* mock DOM */ }
  }
  return node && typeof node.hasAttribute === 'function' ? node.hasAttribute(name) : false;
}

export const PURIFY_CFG = {
  ALLOWED_TAGS: Array.from(SAFE_TAGS).concat(['input']),
  ALLOWED_ATTR: SAFE_ATTR,
  FORBID_ATTR: ['style', 'srcset', 'formaction', 'xlink:href'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: true
};

/** 只放行 http/https/mailto/tel、相对地址，以及位图 data URI */
export function sanitizeUrl(value, isImage) {
  const raw = String(value || '');
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  const compact = raw.replace(/[\u0000- \u007f]+/g, '');
  if (!compact) return '';
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (!m) return cleaned;
  const scheme = m[1].toLowerCase();
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel') return cleaned;
  if (isImage && /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(compact)) return compact;
  return '';
}

function copyClean(src, dst) {
  Array.prototype.forEach.call(safeChildNodes(src), (node) => {
    const nType = safeNodeType(node);
    if (nType === 3) {
      dst.appendChild(document.createTextNode(safeNodeValue(node)));
      return;
    }
    if (nType !== 1) return;

    // 拦截所有非 HTML 命名空间节点（如 SVG / MathML），防命名空间混淆类 mXSS
    const ns = safeNamespaceUri(node);
    if (ns && ns !== HTML_NS) return;

    const tag = safeLocalName(node);
    if (!tag || DROP_TAGS.has(tag)) return;

    if (tag === 'input') {
      // GFM 任务列表只允许复选框，其他 input 一律丢掉
      if (String(safeGetAttr(node, 'type') || '').toLowerCase() !== 'checkbox') return;
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = true;
      if (safeHasAttr(node, 'checked')) box.checked = true;
      dst.appendChild(box);
      return;
    }

    if (!SAFE_TAGS.has(tag)) {
      // 未知标签只保留内容（SVG/MathML/RAWTEXT 等已在上面整段丢掉）
      copyClean(node, dst);
      return;
    }

    const el = document.createElement(tag);
    Array.prototype.forEach.call(safeAttributes(node), (attr) => {
      const name = String(attr.name || '').toLowerCase();
      if (SAFE_ATTR.indexOf(name) < 0) return;

      const val = String(attr.value || '');
      if (name === 'href') {
        if (tag !== 'a') return;
        const safe = sanitizeUrl(val, false);
        if (safe) el.setAttribute(name, safe);
      } else if (name === 'src') {
        if (tag !== 'img') return;
        const safe = sanitizeUrl(val, true);
        if (safe) el.setAttribute(name, safe);
      } else if (name === 'class') {
        const cls = val
          .split(/\s+/)
          .filter((c) =>
            /^(language-[\w+#.-]+|task-list-item|contains-task-list|footnotes?|footnote-ref|footnote-backref|hljs|hljs-[\w-]+)$/.test(c)
          )
          .join(' ');
        if (cls) el.className = cls;
      } else {
        el.setAttribute(name, val);
      }
    });
    copyClean(node, el);
    dst.appendChild(el);
  });
}

export function basicSanitize(html) {
  const raw = String(html || '');
  if (typeof DOMParser === 'undefined') {
    return raw ? '<p>' + escapeHtml(raw) + '</p>' : '';
  }
  try {
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const out = document.createElement('div');
    if (doc && doc.body) copyClean(doc.body, out);
    return out.innerHTML;
  } catch (_) {
    return raw ? '<p>' + escapeHtml(raw) + '</p>' : '';
  }
}

export function sanitizeHtml(html) {
  const dp = lib.dompurify || (lib.dompurify = grabLib('dompurify'));
  if (!dp) warnOptionalLibsOnce();
  if (dp) {
    try {
      const clean = dp.sanitize(String(html || ''), PURIFY_CFG);
      if (typeof clean === 'string') return clean;
    } catch (_) {
      /* 落到白名单实现 */
    }
  }
  return basicSanitize(html);
}
