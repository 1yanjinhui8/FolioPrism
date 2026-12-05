'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const http = require('node:http');
const vm = require('node:vm');
const { loadRendererIntoSandbox, analyzeRendererGraph } = require('./helpers/load_renderer');

const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: urlPath, method: 'GET', agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 1. 轻量 DOM 沙箱：验证 wrapPre / enhanceCode / renderTextFile       */
/* ------------------------------------------------------------------ */

function decodeBasicEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&colon;/gi, ':')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function parseAttrMap(raw) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const val = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : '';
    attrs[m[1].toLowerCase()] = decodeBasicEntities(val);
  }
  return attrs;
}

function escapeMockHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeMockAttr(s) {
  return escapeMockHtml(s).replace(/"/g, '&quot;');
}

function createDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const code = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');
  const hljsCalls = [];
  const dictCalls = [];
  const translateRequests = [];
  const audioInstances = [];
  const VOID_TAGS = new Set([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  ]);

  class MockTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text == null ? '' : text);
      this.parentNode = null;
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx > 0 ? list[idx - 1] : null;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    cloneNode() { return new MockTextNode(this.nodeValue); }
  }

  class MockFragment {
    constructor() {
      this.nodeType = 11;
      this.childNodes = [];
    }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const sub of child.childNodes.slice()) this.appendChild(sub);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = null;
      this.childNodes.push(child);
      return child;
    }
  }

  class MockElement {
    constructor(tag, id) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      if (this.tagName === 'IMG') this.complete = true;
      this._id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._classSet = new Set();
      this._attrMap = new Map();
      if (this._id) this._attrMap.set('id', this._id);
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.options = [];
      this.offsetWidth = 160;
      this.offsetHeight = 60;
      const syncClassAttr = () => {
        if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
        else this._attrMap.delete('class');
      };
      this.classList = {
        add: (...cls) => {
          cls.forEach((c) => c && this._classSet.add(c));
          syncClassAttr();
        },
        remove: (...cls) => {
          cls.forEach((c) => this._classSet.delete(c));
          syncClassAttr();
        },
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
          syncClassAttr();
        },
      };
    }
    get localName() {
      return this.tagName.toLowerCase();
    }
    get id() {
      return this._id;
    }
    set id(v) {
      this._id = String(v == null ? '' : v);
      if (this._id) this._attrMap.set('id', this._id);
      else this._attrMap.delete('id');
    }
    get className() {
      return Array.from(this._classSet).join(' ');
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
      if (this._classSet.size) this._attrMap.set('class', Array.from(this._classSet).join(' '));
      else this._attrMap.delete('class');
    }
    get type() {
      return this._attrMap.get('type') || '';
    }
    set type(v) {
      this.setAttribute('type', v);
    }
    get disabled() {
      return this._attrMap.has('disabled');
    }
    set disabled(v) {
      if (v) this._attrMap.set('disabled', '');
      else this._attrMap.delete('disabled');
    }
    get checked() {
      return this._attrMap.has('checked');
    }
    set checked(v) {
      if (v) this._attrMap.set('checked', '');
      else this._attrMap.delete('checked');
    }
    get src() {
      return this._attrMap.get('src') || '';
    }
    set src(v) {
      this.setAttribute('src', v);
    }
    get href() {
      return this._attrMap.get('href') || '';
    }
    set href(v) {
      this.setAttribute('href', v);
    }
    get alt() {
      return this._attrMap.get('alt') || '';
    }
    set alt(v) {
      this.setAttribute('alt', v);
    }
    get attributes() {
      return Array.from(this._attrMap.entries(), ([name, value]) => ({ name, value }));
    }
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      return idx > 0 ? list[idx - 1] : null;
    }
    get nextElementSibling() {
      let cur = this.nextSibling;
      while (cur && cur.nodeType !== 1) cur = cur.nextSibling;
      return cur || null;
    }
    get previousElementSibling() {
      let cur = this.previousSibling;
      while (cur && cur.nodeType !== 1) cur = cur.previousSibling;
      return cur || null;
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      const str = String(v == null ? '' : v);
      this.childNodes = [];
      if (str) {
        const tn = new MockTextNode(str);
        tn.parentNode = this;
        this.childNodes.push(tn);
      }
    }
    get innerText() {
      return this.textContent;
    }
    set innerText(v) {
      this.textContent = v;
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => {
          if (c.nodeType === 3) return escapeMockHtml(c.nodeValue);
          if (c.nodeType !== 1) return '';
          const tag = c.tagName.toLowerCase();
          const attrs = [];
          for (const [k, v] of c._attrMap.entries()) {
            if ((k === 'disabled' || k === 'checked') && v === '') {
              attrs.push(k);
            } else {
              attrs.push(k + '="' + escapeMockAttr(v) + '"');
            }
          }
          const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
          if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;
          return `<${tag}${attrStr}>${c.innerHTML}</${tag}>`;
        })
        .join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseFragmentInto(this, String(html || ''));
    }
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11) {
        for (const sub of child.childNodes.slice()) this.appendChild(sub);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode && newNode.nodeType === 11) {
        for (const sub of newNode.childNodes.slice()) this.insertBefore(sub, refNode);
        return newNode;
      }
      const idx = this.childNodes.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentNode) newNode.remove();
      newNode.parentNode = this;
      const nextIdx = this.childNodes.indexOf(refNode);
      this.childNodes.splice(nextIdx >= 0 ? nextIdx : this.childNodes.length, 0, newNode);
      return newNode;
    }
    replaceChild(newChild, oldChild) {
      if (!oldChild || oldChild.parentNode !== this) return newChild;
      this.insertBefore(newChild, oldChild);
      oldChild.remove();
      return oldChild;
    }
    replaceWith(...nodes) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const frag = new MockFragment();
      for (const n of nodes) {
        frag.appendChild(typeof n === 'string' ? new MockTextNode(n) : n);
      }
      parent.insertBefore(frag, this);
      this.remove();
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    }
    dispatchEvent(ev) {
      (this.listeners[ev.type] || []).forEach((fn) => fn(ev));
    }
    click() {
      this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
    }
    focus() {}
    select() {}
    setAttribute(k, v) {
      const key = String(k).toLowerCase();
      const val = String(v);
      this._attrMap.set(key, val);
      if (key === 'id') this._id = val;
      else if (key === 'class') this._classSet = new Set(val.split(/\s+/).filter(Boolean));
    }
    getAttribute(k) {
      const key = String(k).toLowerCase();
      if (key === 'id') return this._id || null;
      if (key === 'class') return this.className || null;
      return this._attrMap.has(key) ? this._attrMap.get(key) : null;
    }
    hasAttribute(k) {
      return this._attrMap.has(String(k).toLowerCase());
    }
    removeAttribute(k) {
      const key = String(k).toLowerCase();
      this._attrMap.delete(key);
      if (key === 'id') this._id = '';
      if (key === 'class') this._classSet = new Set();
    }
    cloneNode(deep) {
      const c = new MockElement(this.tagName, this._id);
      for (const [k, v] of this._attrMap.entries()) c.setAttribute(k, v);
      c.dataset = Object.assign({}, this.dataset);
      if (deep) {
        for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      }
      return c;
    }
    closest(selList) {
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && parts.some((p) => matchSimpleSelector(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selList) {
      const out = [];
      const seen = new Set();
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        const items = parseSelectorItems(part);
        walk(this, (node) => {
          if (node === this || node.nodeType !== 1) return;
          if (matchSelectorItems(node, items, items.length - 1, this) && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        });
      }
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getBoundingClientRect() {
      return { top: 100, bottom: 150, left: 10, right: 200, width: 190, height: 50 };
    }
    scrollIntoView() {}
  }

  function walk(root, fn) {
    for (const ch of root.childNodes) {
      fn(ch);
      if (ch.nodeType === 1) walk(ch, fn);
    }
  }

  function matchSimpleSelector(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel;
    const attrs = [];
    rest = rest.replace(/\[([A-Za-z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g, (_, name, v1, v2, v3) => {
      const val = v1 != null ? v1 : v2 != null ? v2 : v3 != null ? v3 : null;
      attrs.push({ name: name.toLowerCase(), val });
      return '';
    });
    const idMatch = /#([A-Za-z0-9_-]+)/.exec(rest);
    if (idMatch) {
      if (el.id !== idMatch[1]) return false;
      rest = rest.replace(idMatch[0], '');
    }
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return '';
    });
    const tag = rest.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    for (const cls of classes) {
      if (!el._classSet.has(cls)) return false;
    }
    for (const a of attrs) {
      if (!el.hasAttribute(a.name)) return false;
      if (a.val !== null && el.getAttribute(a.name) !== a.val) return false;
    }
    return true;
  }

  function parseSelectorItems(part) {
    const tokens = part.replace(/\s*([>+])\s*/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
    const items = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === '>' || t === '+') {
        items.push(t);
      } else {
        if (items.length && items[items.length - 1] !== '>' && items[items.length - 1] !== '+') {
          items.push(' ');
        }
        items.push(t);
      }
    }
    return items;
  }

  function matchSelectorItems(node, items, idx, scopeRoot) {
    if (idx < 0) return true;
    const sel = items[idx];
    if (sel === ':scope') return node === scopeRoot && idx === 0;
    if (!matchSimpleSelector(node, sel)) return false;
    if (idx === 0) return true;
    const comb = items[idx - 1];
    if (comb === '>') {
      return !!node.parentNode && matchSelectorItems(node.parentNode, items, idx - 2, scopeRoot);
    }
    if (comb === '+') {
      const prev = node.previousElementSibling;
      return !!prev && matchSelectorItems(prev, items, idx - 2, scopeRoot);
    }
    let cur = node.parentNode;
    while (cur) {
      if (matchSelectorItems(cur, items, idx - 2, scopeRoot)) return true;
      if (cur === scopeRoot) break;
      cur = cur.parentNode;
    }
    return false;
  }

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe =
      /<!--[\s\S]*?-->|<(script|style|xmp|noembed|noframes|title)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<\/?([A-Za-z][A-Za-z0-9:-]*)\b([^>]*)>|([^<]+)/gi;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[0].startsWith('<!--')) continue;
      if (m[1]) {
        const rawEl = new MockElement(m[1]);
        const attrs = parseAttrMap(m[2] || '');
        for (const [k, v] of Object.entries(attrs)) rawEl.setAttribute(k, v);
        if (m[3]) rawEl.appendChild(new MockTextNode(m[3]));
        top.appendChild(rawEl);
        continue;
      }
      if (m[6] != null) {
        const txt = decodeBasicEntities(m[6]);
        if (txt) top.appendChild(new MockTextNode(txt));
        continue;
      }
      const full = m[0];
      const tag = m[4];
      const rawAttrs = m[5] || '';
      if (full.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MockElement(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !VOID_TAGS.has(tag.toLowerCase())) {
        stack.push(el);
      }
    }
  }

  const rootDoc = new MockElement('HTML');
  const body = new MockElement('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockElement('ARTICLE', 'content'),
    toc: new MockElement('NAV', 'toc'),
    crumb: new MockElement('SPAN', 'crumb'),
    toast: new MockElement('DIV', 'toast'),
    progress: new MockElement('DIV', 'progress'),
    'root-input': new MockElement('INPUT', 'root-input'),
    tree: new MockElement('DIV', 'tree'),
    recent: new MockElement('DIV', 'recent'),
    continue: new MockElement('DIV', 'continue'),
    'font-label': new MockElement('SPAN', 'font-label'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'btn-read': new MockElement('BUTTON', 'btn-read'),
    'tts-bar': new MockElement('DIV', 'tts-bar'),
    'tts-caption': new MockElement('SPAN', 'tts-caption'),
    'tts-count': new MockElement('SPAN', 'tts-count'),
    'tts-play': new MockElement('BUTTON', 'tts-play'),
    'tts-prev': new MockElement('BUTTON', 'tts-prev'),
    'tts-next': new MockElement('BUTTON', 'tts-next'),
    'tts-stop': new MockElement('BUTTON', 'tts-stop'),
    'tts-rate': new MockElement('SELECT', 'tts-rate'),
    'find-bar': new MockElement('DIV', 'find-bar'),
    'find-input': new MockElement('INPUT', 'find-input'),
    'find-count': new MockElement('SPAN', 'find-count'),
    'find-prev': new MockElement('BUTTON', 'find-prev'),
    'find-next': new MockElement('BUTTON', 'find-next'),
    'find-close': new MockElement('BUTTON', 'find-close'),
    'word-tip': new MockElement('DIV', 'word-tip'),
    'wt-word': new MockElement('SPAN', 'wt-word'),
    'wt-phonetic': new MockElement('SPAN', 'wt-phonetic'),
    'wt-defs': new MockElement('DIV', 'wt-defs'),
    'wt-foot': new MockElement('DIV', 'wt-foot'),
    'wt-close': new MockElement('BUTTON', 'wt-close'),
    'wt-speak': new MockElement('BUTTON', 'wt-speak'),
  };
  fixedIds['btn-bilingual'].textContent = '双语';
  fixedIds['tts-bar'].hidden = true;
  fixedIds['find-bar'].hidden = true;
  fixedIds['word-tip'].hidden = true;
  const progBar = new MockElement('I');
  fixedIds.progress.appendChild(progBar);
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const child = new MockElement('DIV');
    child.className = cls;
    lightbox.appendChild(child);
  });
  lightbox.appendChild(new MockElement('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySelector = new Map();
  function queryInDoc(selList) {
    const first = rootDoc.querySelector(selList);
    if (first) return first;
    if (!fallbackBySelector.has(selList)) fallbackBySelector.set(selList, new MockElement('DIV'));
    return fallbackBySelector.get(selList);
  }

  function collectTextNodes(root) {
    const out = [];
    const rec = (n) => {
      for (const ch of n.childNodes) {
        if (ch.nodeType === 3) out.push(ch);
        else if (ch.nodeType === 1) rec(ch);
      }
    };
    if (root) rec(root);
    return out;
  }

  function cloneRangeBetween(root, startNode, startOff, endNode, endOff) {
    const frag = new MockFragment();
    const textNodes = collectTextNodes(root);
    const i0 = textNodes.indexOf(startNode);
    const i1 = textNodes.indexOf(endNode);
    if (i0 < 0 || i1 < 0 || i0 > i1) return frag;
    for (let i = i0; i <= i1; i++) {
      const tn = textNodes[i];
      const s = i === i0 ? startOff : 0;
      const e = i === i1 ? endOff : tn.nodeValue.length;
      const part = tn.nodeValue.slice(s, e);
      if (part) frag.appendChild(new MockTextNode(part));
    }
    return frag;
  }

  const files = o.files || {};
  const rawFiles = o.rawFiles || {};
  const blobTracker = { n: 0, created: [], revoked: [] };
  class MockURL extends URL {}
  if (o.trackBlobs) {
    MockURL.createObjectURL = (blob) => {
      const u = 'blob:http://127.0.0.1:7788/mock-' + (++blobTracker.n);
      blobTracker.created.push({ url: u, type: blob && blob.type, size: blob && blob.size });
      return u;
    };
    MockURL.revokeObjectURL = (u) => {
      blobTracker.revoked.push(u);
    };
  }

  const translateMap = o.translateMap || {};
  const dictMap = o.dictMap || {};
  const appConfig = Object.assign({ sourceLang: 'auto', targetLang: 'zh-CN', tts: {} }, o.config || {});
  const sandboxSetTimeout = o.fastTimers
    ? (fn, ms, ...args) => setTimeout(fn, ms >= 2000 ? 15 : ms, ...args)
    : setTimeout;

  class FakeAudio {
    constructor(src) {
      this.src = src || '';
      this.paused = true;
      this.playbackRate = 1;
      this.error = null;
      this.onended = null;
      this.onerror = null;
      audioInstances.push(this);
    }
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  const sandbox = {
    console,
    setTimeout: sandboxSetTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    URL: MockURL,
    TextDecoder,
    Uint8Array,
    Int32Array,
    Uint16Array,
    Uint32Array,
    Float64Array,
    DataView,
    ArrayBuffer,
    AbortController,
    Audio: FakeAudio,
    SpeechSynthesisUtterance: class MockUtterance {
      constructor(t) { this.text = t; this.lang = ''; this.rate = 1; }
    },
    speechSynthesis: {
      cancel() {},
      speak(u) { setTimeout(() => { if (u && u.onend) u.onend(); }, 5); },
      pause() {},
      resume() {},
    },
    CSS: { highlights: new Map() },
    Highlight: class MockHighlight {
      constructor(...ranges) { this.ranges = ranges; }
    },
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTextNode: (t) => new MockTextNode(t),
      createDocumentFragment: () => new MockFragment(),
      createTreeWalker: (root, what) => {
        const list = what === 4 ? collectTextNodes(root) : [];
        let idx = -1;
        return {
          currentNode: null,
          nextNode() {
            idx++;
            if (idx >= list.length) {
              this.currentNode = null;
              return null;
            }
            this.currentNode = list[idx];
            return this.currentNode;
          },
        };
      },
      createRange: () => {
        const r = {
          startContainer: null,
          startOffset: 0,
          endContainer: null,
          endOffset: 0,
          setStart(n, off) { this.startContainer = n; this.startOffset = off; },
          setEnd(n, off) { this.endContainer = n; this.endOffset = off; },
          cloneContents() {
            let root = this.startContainer;
            while (root && root.parentNode) root = root.parentNode;
            return cloneRangeBetween(root, this.startContainer, this.startOffset, this.endContainer, this.endOffset);
          },
          getBoundingClientRect() {
            return { top: 100, bottom: 120, left: 10, right: 40, width: 30, height: 20 };
          },
        };
        return r;
      },
      caretRangeFromPoint: o.caretRangeFromPoint || null,
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const jsonRes = (status, data) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => data,
        text: async () => JSON.stringify(data),
      });
      const u = new URL(String(url));
      if (u.pathname === '/api/config') {
        return jsonRes(200, { defaultRoot: ROOT_DIR, defaultFile: '' });
      }
      if (u.pathname === '/api/translate/status') {
        return jsonRes(200, { engine: { tts: { available: false } }, config: Object.assign({ service: 'bing' }, appConfig) });
      }
      if (u.pathname === '/api/detect') {
        return jsonRes(200, { lang: o.detectedLang || 'en' });
      }
      if (u.pathname === '/api/translate') {
        const reqBody = init && init.body ? JSON.parse(init.body) : {};
        const texts = Array.isArray(reqBody.texts) ? reqBody.texts : [];
        translateRequests.push(texts);
        return jsonRes(200, {
          translations: texts.map((t) => (t in translateMap ? translateMap[t] : '译:' + t)),
        });
      }
      if (u.pathname === '/api/dict') {
        const w = u.searchParams.get('word') || '';
        dictCalls.push(w);
        const entry = dictMap[w] || { word: w, phonetic: 'w', meanings: ['meaning of ' + w], source: 'youdao' };
        return jsonRes(200, entry);
      }
      if (u.pathname === '/api/browse') {
        return jsonRes(200, { entries: [] });
      }
      if (u.pathname === '/api/raw') {
        const p = u.searchParams.get('path');
        const buf = rawFiles[p];
        if (!buf) {
          return jsonRes(404, { error: 'not found' });
        }
        const ab = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return { ok: true, status: 200, arrayBuffer: async () => ab };
      }
      if (u.pathname === '/api/read') {
        const p = u.searchParams.get('path');
        const rec = files[p];
        if (!rec) {
          return jsonRes(404, { error: 'not found' });
        }
        if (rec.tooLarge) {
          return jsonRes(413, {
            error: '文件过大，暂不支持内联预览（上限 32 MB）',
            code: 'too-large',
            path: p,
          });
        }
        return jsonRes(200, {
          path: p,
          text: rec.text,
          size: Buffer.byteLength(rec.text, 'utf8'),
          encoding: rec.encoding || 'utf-8',
        });
      }
      return jsonRes(200, {});
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  if (o.withDomParser !== false) {
    sandbox.DOMParser = class MockDOMParser {
      parseFromString(htmlStr) {
        if (o.domParserThrow) throw new Error('mock DOMParser failure');
        const raw = String(htmlStr || '');
        let titleText = '';
        const titleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
        if (titleM) titleText = decodeBasicEntities(titleM[1]).trim();
        let bodyHtml = raw;
        const bodyM = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(raw);
        if (bodyM) {
          bodyHtml = bodyM[1];
        } else {
          bodyHtml = raw
            .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
            .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '');
        }
        const docRoot = new MockElement('HTML');
        const docBody = new MockElement('BODY');
        docRoot.appendChild(docBody);
        docBody.innerHTML = bodyHtml;
        return {
          body: docBody,
          title: titleText,
          querySelector: (sel) => docRoot.querySelector(sel),
          querySelectorAll: (sel) => docRoot.querySelectorAll(sel),
          createElement: (t) => new MockElement(t),
          createTextNode: (t) => new MockTextNode(t),
          createTreeWalker: (r, what) => sandbox.document.createTreeWalker(r, what),
        };
      }
    };
  }

  if (o.trackBlobs) {
    sandbox.Blob = class MockBlob {
      constructor(parts, opts) {
        this.parts = parts || [];
        this.type = (opts && opts.type) || '';
        this.size = this.parts.reduce((acc, p) => acc + (p ? p.byteLength || p.length || 0 : 0), 0);
      }
    };
  }
  if (o.hljsObj) {
    sandbox.hljs = o.hljsObj;
  } else if (o.withHljs) {
    const supported = new Set(o.supportedLangs || ['python', 'py', 'json', 'javascript', 'js']);
    sandbox.hljs = {
      getLanguage: (lang) => (supported.has(String(lang || '').toLowerCase()) ? { name: lang } : undefined),
      highlightElement: (el) => {
        hljsCalls.push({ className: el.className, text: el.textContent });
        el.classList.add('hljs');
      },
    };
  }
  if (o.markedObj) {
    sandbox.marked = o.markedObj;
  } else if (o.markedParse) {
    sandbox.marked = { parse: o.markedParse };
  }
  if (o.domPurifyObj) {
    sandbox.DOMPurify = o.domPurifyObj;
  } else if (o.withDomPurify !== false) {
    sandbox.DOMPurify = { sanitize: (html) => html };
  }
  if (o.mammothObj) {
    sandbox.mammoth = o.mammothObj;
  } else if (o.mammothConvertToHtml) {
    sandbox.mammoth = { convertToHtml: o.mammothConvertToHtml };
  }
  if (o.withXlsx) {
    const vendorXlsx = path.join(ROOT_DIR, 'src', 'renderer', 'vendor', 'xlsx.full.min.js');
    const xlsxPath = fs.existsSync(vendorXlsx)
      ? vendorXlsx
      : require.resolve('xlsx/dist/xlsx.full.min.js');
    const xlsxCode = fs.readFileSync(xlsxPath, 'utf8');
    sandbox.self = sandbox;
    vm.runInNewContext(xlsxCode, sandbox, { filename: xlsxPath });
  }

  sandbox.window = sandbox;
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 800;
  sandbox.scrollY = 0;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);
  return {
    sandbox,
    body,
    rootDoc,
    content: fixedIds.content,
    toc: fixedIds.toc,
    toastBox: fixedIds.toast,
    lightbox: fixedIds.lightbox,
    btnBilingual: fixedIds['btn-bilingual'],
    btnRead: fixedIds['btn-read'],
    ttsBar: fixedIds['tts-bar'],
    findBar: fixedIds['find-bar'],
    findInput: fixedIds['find-input'],
    findCount: fixedIds['find-count'],
    hljsCalls,
    dictCalls,
    translateRequests,
    audioInstances,
    blobTracker,
  };
}

test('renderTextFile renders .txt and code files with hljs without insertBefore crash', async () => {
  const files = {
    'D:\\notes\\hello.txt': { text: '第一行文本\nSecond line', encoding: 'utf-8' },
    'D:\\notes\\main.py': { text: 'def greet():\n    return "hi"', encoding: 'utf-8' },
    'D:\\notes\\cfg.json': { text: '{"ok": true}', encoding: 'utf-8' },
    'D:\\notes\\app.ini': { text: '[main]\nport=7788', encoding: 'gbk' },
  };
  const { sandbox, content, toastBox, hljsCalls } = createDomHarness({ withHljs: true, files });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\hello.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('第一行文本'));
  assert.ok(content.textContent.includes('utf-8'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(hljsCalls.length, 0, '.txt must not invoke hljs.highlightElement');

  const okPy = await sandbox.__reader.openFile('D:\\notes\\main.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('def greet():'));
  assert.equal(hljsCalls.length, 1);
  assert.ok(hljsCalls[0].className.includes('language-py'));

  const okJson = await sandbox.__reader.openFile('D:\\notes\\cfg.json');
  assert.equal(okJson, true);
  assert.equal(hljsCalls.length, 2);

  // hljs 不认识的扩展名（如未注册的 ini）应回退为 language-plaintext 而不抛错
  const okIni = await sandbox.__reader.openFile('D:\\notes\\app.ini');
  assert.equal(okIni, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('gbk'));
  assert.equal(hljsCalls.length, 2);
  assert.equal(toastBox.childNodes.length, 0);
});

test('renderTextFile gracefully renders when window.hljs is missing', async () => {
  const files = {
    'D:\\notes\\plain.txt': { text: '纯文本降级测试', encoding: 'gbk' },
    'D:\\notes\\script.py': { text: 'print(42)', encoding: 'utf-8' },
  };
  const { sandbox, content, toastBox } = createDomHarness({ withHljs: false, files });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\plain.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('纯文本降级测试'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(toastBox.childNodes.length, 0, '.txt without hljs must not show warning toast');

  const okPy = await sandbox.__reader.openFile('D:\\notes\\script.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.ok(content.textContent.includes('print(42)'));
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.ok(
    toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('纯文本')),
    'missing hljs for code file should show non-blocking warn toast'
  );
});

test('Markdown opens when hljs is missing (optional library no longer blocks rendering)', async () => {
  const LF = String.fromCharCode(10);
  const files = {
    'D:/notes/no-hljs.md': { text: ['# 标题', '', '正文内容。'].join(LF) },
  };
  const { sandbox, content, toastBox } = createDomHarness({
    withHljs: false,
    files,
    markedParse: (text) => {
      const lines = String(text).split(LF);
      return '<h1>' + lines[0].replace(/^# +/, '') + '</h1><p>' + lines.slice(2).join(' ') + '</p>';
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:/notes/no-hljs.md');
  assert.equal(ok, true, 'Markdown must open without highlight.js');
  assert.equal(content.querySelectorAll('.err-card').length, 0, 'must not render an error card');
  assert.equal(content.querySelectorAll('h1').length, 1, 'heading element must render');
  assert.equal(content.querySelectorAll('p').length, 1, 'paragraph element must render');
  assert.ok(
    toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('highlight.js')),
    'missing optional highlight.js should show a one-time non-blocking warning'
  );
});

test('enhanceCode wraps Markdown fenced code block in-place preserving sibling order', async () => {
  const files = {
    'D:\\notes\\readme.md': { text: '# Title\n\nBefore\n\n```js\nconst a = 1;\n```\n\nAfter' },
  };
  const { sandbox, content, hljsCalls } = createDomHarness({
    withHljs: true,
    files,
    markedParse: () => '<p>Before</p><pre><code class="language-js">const a = 1;</code></pre><p>After</p>',
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\readme.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(hljsCalls.length, 1);

  const tags = content.childNodes.map((n) => ({ tag: n.tagName, cls: n.className }));
  assert.equal(tags[0].cls, 'doc-meta');
  assert.equal(tags[1].tag, 'P');
  assert.equal(tags[2].tag, 'DIV');
  assert.ok(tags[2].cls.includes('code-block'));
  assert.equal(tags[3].tag, 'P');
  assert.equal(content.childNodes[2].querySelectorAll('button.code-copy').length, 1);
  assert.equal(content.childNodes[2].querySelectorAll('pre').length, 1);
});

test('openFile renders dotfiles, extensionless files, audio files, friendly 413 card, and Web local File objects', async () => {
  const files = {
    'D:\\repo\\.gitignore': { text: 'node_modules/\ndist/\n', encoding: 'utf-8' },
    'D:\\repo\\.env': { text: 'PORT=7788\n', encoding: 'utf-8' },
    'D:\\repo\\Makefile': { text: 'build:\n\tnode pack.js\n', encoding: 'utf-8' },
    'D:\\repo\\Dockerfile': { text: 'FROM node:22-alpine\n', encoding: 'utf-8' },
    'D:\\repo\\LICENSE': { text: 'MIT License\nCopyright (c) 2026 YJH', encoding: 'utf-8' },
    'D:\\repo\\huge.log': { tooLarge: true },
  };
  const { sandbox, content, hljsCalls } = createDomHarness({
    withHljs: true,
    supportedLangs: ['makefile', 'dockerfile', 'python', 'py', 'json', 'js'],
    files,
  });
  await new Promise((r) => setTimeout(r, 20));

  // 1. 点文件与无扩展名文件
  for (const p of ['D:\\repo\\.gitignore', 'D:\\repo\\.env', 'D:\\repo\\Makefile', 'D:\\repo\\Dockerfile', 'D:\\repo\\LICENSE']) {
    const ok = await sandbox.__reader.openFile(p);
    assert.equal(ok, true, 'openFile should succeed for ' + p);
    assert.equal(content.querySelectorAll('.err-card').length, 0);
    assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  }
  assert.ok(hljsCalls.some((c) => c.className.includes('language-makefile')));
  assert.ok(hljsCalls.some((c) => c.className.includes('language-dockerfile')));

  // 2. 音频文件渲染
  const okAudio = await sandbox.__reader.openFile('D:\\music\\demo.mp3');
  assert.equal(okAudio, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.audio-embed').length, 1);
  assert.equal(content.querySelectorAll('audio').length, 1);

  // 3. >32MB HTTP 413 渲染友好卡片（不含 .err-card 与无效 #btn-retry）
  const okHuge = await sandbox.__reader.openFile('D:\\repo\\huge.log');
  assert.equal(okHuge, false);
  assert.equal(content.querySelectorAll('.err-card').length, 0, '413 must NOT render red .err-card');
  assert.equal(content.querySelectorAll('#btn-retry').length, 0, '413 must NOT render useless retry button');
  assert.equal(content.querySelectorAll('.card').length, 1, '413 must render friendly info card');
  assert.ok(content.textContent.includes('32 MB'));

  // 4. Web 模式本地 File 对象预览（不污染 lastFile）
  const prevLastFile = sandbox.localStorage.getItem('media-reader/lastFile');
  const fakeLocalFile = {
    name: 'local_note.txt',
    size: 18,
    arrayBuffer: async () => Buffer.from('本地文件预览测试', 'utf8'),
  };
  const okLocal = await sandbox.__reader.openLocalFile(fakeLocalFile);
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.ok(content.textContent.includes('本地文件预览测试'));
  assert.equal(sandbox.localStorage.getItem('media-reader/lastFile'), prevLastFile, 'Web local File must not overwrite LS.lastFile');
});

function buildTestXlsxBuffer(opts) {
  const XLSX = require('xlsx');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0eQAAAAASUVORK5CYII=',
    'base64'
  );
  const cfb = XLSX.CFB.utils.cfb_new();
  const add = (p, body) => {
    XLSX.CFB.utils.cfb_add(cfb, p, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'));
  };

  add('/[Content_Types].xml', [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Default Extension="png" ContentType="image/png"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '</Types>',
  ].join(''));

  add('/_rels/.rels', [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
  ].join(''));

  if (opts.mode === 'wps') {
    add('/xl/workbook.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<sheets>',
      '<sheet name="Sheet1" sheetId="1" r:id="rId1"/>',
      '<sheet name="WpsReserved_CellImgList" sheetId="2" state="veryHidden" r:id="rId2"/>',
      '</sheets>',
      '</workbook>',
    ].join(''));

    add('/xl/_rels/workbook.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>',
      '<Relationship Id="rId3" Type="http://www.wps.cn/officeDocument/2020/cellImage" Target="cellimages.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/worksheets/sheet1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      '<dimension ref="A1:B4"/>',
      '<sheetData>',
      '<row r="1"><c r="A1" t="str"><v>图片案例</v></c><c r="B1" t="str"><v>描述词</v></c></row>',
      '<row r="2"><c r="A2" t="str"><f>_xlfn.DISPIMG("ID_VALID_1",1)</f><v>=DISPIMG("ID_VALID_1",1)</v></c><c r="B2" t="str"><v>正常嵌入图片</v></c></row>',
      '<row r="3"><c r="A3" t="str"><f>_xlfn.DISPIMG("ID_EXT_BLOCKED",1)</f><v>=DISPIMG("ID_EXT_BLOCKED",1)</v></c><c r="B3" t="str"><v>外链拦截</v></c></row>',
      '<row r="4"><c r="A4" t="str"><f>_xlfn.DISPIMG("ID_SVG_BLOCKED",1)</f><v>=DISPIMG("ID_SVG_BLOCKED",1)</v></c><c r="B4" t="str"><v>SVG拦截</v></c></row>',
      '</sheetData>',
      '</worksheet>',
    ].join(''));

    add('/xl/worksheets/sheet2.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>');

    add('/xl/cellimages.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<etc:cellImages xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:etc="http://www.wps.cn/officeDocument/2017/etCustomData">',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="ID_VALID_1" descr="小橘猫测试图"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="3" name="ID_EXT_BLOCKED" descr="外链"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId2"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '<etc:cellImage><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="4" name="ID_SVG_BLOCKED" descr="SVG"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId3"/></xdr:blipFill></xdr:pic></etc:cellImage>',
      '</etc:cellImages>',
    ].join(''));

    add('/xl/_rels/cellimages.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://evil.example/a.png" TargetMode="External"/>',
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/evil.svg"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/media/image1.png', pngBytes);
    add('/xl/media/evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  } else {
    add('/xl/workbook.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<sheets><sheet name="Photos" sheetId="1" r:id="rId1"/></sheets>',
      '</workbook>',
    ].join(''));

    add('/xl/_rels/workbook.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/worksheets/sheet1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
      '<dimension ref="A1:B2"/>',
      '<sheetData>',
      '<row r="1"><c r="A1" t="str"><v>图片</v></c><c r="B1" t="str"><v>说明</v></c></row>',
      '<row r="2"><c r="B2" t="str"><v>浮动锚点图</v></c></row>',
      '</sheetData>',
      '<drawing r:id="rId1"/>',
      '</worksheet>',
    ].join(''));

    add('/xl/worksheets/_rels/sheet1.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/drawings/drawing1.xml', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">',
      '<xdr:twoCellAnchor>',
      '<xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>',
      '<xdr:to><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>2</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>',
      '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Picture 1" descr="浮动测试图"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>',
      '</xdr:twoCellAnchor>',
      '</xdr:wsDr>',
    ].join(''));

    add('/xl/drawings/_rels/drawing1.xml.rels', [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/>',
      '</Relationships>',
    ].join(''));

    add('/xl/media/image2.png', pngBytes);
  }

  return XLSX.CFB.write(cfb, { type: 'buffer', fileType: 'zip' });
}

test('renderSheetBuffer renders WPS DISPIMG images, hides veryHidden sheet, supports lightbox/Web File, and revokes Blobs', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content, lightbox, blobTracker } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\wps_cats.xlsx': xlsxBuf },
    files: { 'D:\\notes\\after.txt': { text: '切走清理 Blob' } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\sheets\\wps_cats.xlsx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);

  // 1) 隐藏表 WpsReserved_CellImgList 不应在标签栏中出现
  const tabs = content.querySelectorAll('.sheet-tab');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].textContent, 'Sheet1');

  // 2) 合法图片渲染成 img.sheet-cell-img，外链与 SVG 被拦截降级为 .sheet-img-fallback
  const imgs = content.querySelectorAll('img.sheet-cell-img');
  assert.equal(imgs.length, 1);
  assert.ok(String(imgs[0].src).startsWith('blob:http://127.0.0.1:7788/mock-'));
  assert.equal(imgs[0].alt, '小橘猫测试图');
  assert.equal(content.querySelectorAll('.sheet-img-fallback').length, 2);
  assert.equal(content.textContent.includes('=DISPIMG('), false, 'DISPIMG formula text must not remain visible');
  assert.ok(content.textContent.includes('正常嵌入图片'));

  // 3) 点击表格内图片可打开灯箱
  imgs[0].click();
  assert.equal(lightbox.hidden, false);
  assert.equal(lightbox.querySelector('#lb-img').src, imgs[0].src);

  // 4) 切换到其他文件时应释放之前创建的全部 Blob URL
  const createdBeforeSwitch = blobTracker.created.map((b) => b.url);
  assert.equal(createdBeforeSwitch.length, 1);
  await sandbox.__reader.openFile('D:\\notes\\after.txt');
  assert.ok(blobTracker.revoked.includes(createdBeforeSwitch[0]), 'switching files must revoke sheet image Blob URLs');

  // 5) Web 本地 File 预览模式同样能渲染 XLSX 内嵌图片
  const ab = xlsxBuf.buffer.slice(xlsxBuf.byteOffset, xlsxBuf.byteOffset + xlsxBuf.byteLength);
  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'local_wps.xlsx',
    size: xlsxBuf.length,
    arrayBuffer: async () => ab,
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('img.sheet-cell-img').length, 1);
  assert.equal(content.textContent.includes('=DISPIMG('), false);
});

test('renderSheetBuffer renders standard Excel drawing anchor images in corresponding cells', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'drawing' });
  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\drawing_cats.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\sheets\\drawing_cats.xlsx');
  assert.equal(ok, true);
  const imgs = content.querySelectorAll('img.sheet-cell-img');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].alt, '浮动测试图');
  assert.ok(String(imgs[0].src).startsWith('blob:http://127.0.0.1:7788/mock-'));
  assert.ok(content.textContent.includes('浮动锚点图'));
});

/* ------------------------------------------------------------------ */
/* 2. server.js /api/read 多编码读取验证                               */
/* ------------------------------------------------------------------ */

test('server /api/read decodes UTF-8, UTF-8 BOM, UTF-16 LE/BE, and GBK cleanly', async () => {
  const tmpRoot = makeTempDir('fp-read-enc-');
  const fakeLocalAppData = path.join(tmpRoot, 'localappdata');
  fs.mkdirSync(fakeLocalAppData, { recursive: true });

  const utf8File = path.join(tmpRoot, 'utf8.txt');
  const bomFile = path.join(tmpRoot, 'bom.txt');
  const u16leFile = path.join(tmpRoot, 'u16le.txt');
  const u16beFile = path.join(tmpRoot, 'u16be.txt');
  const gbkFile = path.join(tmpRoot, 'gbk.txt');

  fs.writeFileSync(utf8File, 'UTF-8 中文测试', 'utf8');
  fs.writeFileSync(bomFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOM 中文测试', 'utf8')]));
  fs.writeFileSync(u16leFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF16LE 中文', 'utf16le')]));
  const u16beBody = Buffer.from('UTF16BE 中文', 'utf16le');
  u16beBody.swap16();
  fs.writeFileSync(u16beFile, Buffer.concat([Buffer.from([0xfe, 0xff]), u16beBody]));
  // 0xd6d0 0xcec4 0xb2e2 0xcad4 => "中文测试" (GBK)
  fs.writeFileSync(gbkFile, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]));

  const port = 7950 + (process.pid % 200);
  const token = 'test-read-token-1234';
  const harnessPath = path.join(tmpRoot, 'run_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `process.argv.push('--port=${port}', '--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: ${port}, root: ${JSON.stringify(tmpRoot)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p }) + '\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: fakeLocalAppData }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  srv.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      srv.stdout.on('data', (d) => {
        buf += d.toString();
        if (buf.includes('"ready":true')) {
          clearTimeout(timer);
          resolve();
        }
      });
      srv.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    const cases = [
      { file: utf8File, expectText: 'UTF-8 中文测试', expectEnc: 'utf-8' },
      { file: bomFile, expectText: 'BOM 中文测试', expectEnc: 'utf-8-bom' },
      { file: u16leFile, expectText: 'UTF16LE 中文', expectEnc: 'utf-16le' },
      { file: u16beFile, expectText: 'UTF16BE 中文', expectEnc: 'utf-16be' },
      { file: gbkFile, expectText: '中文测试', expectEnc: 'gbk' },
    ];
    for (const c of cases) {
      const res = await httpGet(port, '/api/read?token=' + token + '&path=' + encodeURIComponent(c.file));
      assert.equal(res.status, 200, 'HTTP 200 expected for ' + c.file);
      const json = JSON.parse(res.body.toString('utf8'));
      assert.equal(json.text, c.expectText);
      assert.equal(json.encoding, c.expectEnc);
      assert.ok(!json.text.includes('\uFEFF'), 'BOM must be stripped for ' + c.file);
    }
  } finally {
    try { srv.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
    if (srv.exitCode === null) {
      try { cp.spawnSync('taskkill', ['/pid', String(srv.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    rmrf(tmpRoot);
  }
});

/* ------------------------------------------------------------------ */
/* 3. Issue 1 & Issue 2: 第三方库降级、DOM 能力识别与交互隔离         */
/* ------------------------------------------------------------------ */

test('Issue 1: Markdown renders safely via basicSanitize when DOMPurify is missing', async () => {
  const md = [
    '# Safe Title',
    '',
    'Safe paragraph with [ok](https://example.com).',
    '',
    '- [x] task done',
    '',
    '<script>alert(1)</script>',
    '<img src="https://x.test/a.png" onerror="alert(1)">',
    '<a href="javascript:alert(1)">bad</a>',
    '<div id="content">clobber</div>',
    '<svg onload="alert(1)"></svg>',
  ].join('\n');

  const { sandbox, content, toc, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: true,
    files: { 'D:\\notes\\xss.md': { text: md } },
    markedParse: () =>
      '<h1>Safe Title</h1>' +
      '<p>Safe paragraph with <a href="https://example.com">ok</a>.</p>' +
      '<ul><li class="task-list-item"><input type="checkbox" checked> task done</li></ul>' +
      '<script>alert(1)</script>' +
      '<img src="https://x.test/a.png" onerror="alert(1)">' +
      '<a href="javascript:alert(1)">bad</a>' +
      '<div id="content">clobber</div>' +
      '<svg onload="alert(1)"></svg>',
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\xss.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0, '<script> must be stripped');
  assert.equal(content.querySelectorAll('svg').length, 0, '<svg> must be stripped');
  assert.equal(content.querySelectorAll('#content').length, 0, 'id="content" clobbering must be stripped');

  const imgs = content.querySelectorAll('img');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].getAttribute('onerror'), null, 'onerror attribute must be stripped');

  const links = content.querySelectorAll('a');
  const safeLink = links.find((a) => a.textContent === 'ok');
  const badLink = links.find((a) => a.textContent === 'bad');
  assert.ok(safeLink && safeLink.getAttribute('href') === 'https://example.com');
  assert.ok(badLink && badLink.getAttribute('href') === null, 'javascript: href must be stripped');

  const cb = content.querySelector('input');
  assert.ok(cb && cb.type === 'checkbox' && cb.disabled === true && cb.checked === true);
  assert.ok(toc.querySelectorAll('a').length >= 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  const domPurifyWarns = toastBox.childNodes.filter(
    (t) => t.className.includes('warn') && t.textContent.includes('DOMPurify')
  );
  assert.equal(domPurifyWarns.length, 1, 'missing DOMPurify should warn once');
});

test('Issue 1: HTML renders safely with basicSanitize when DOMPurify and hljs are missing', async () => {
  const htmlDoc =
    '<!doctype html><html><head><title>Doc</title><style>body{display:none}</style><script>evil()</script></head>' +
    '<body><p onclick="evil()">Read me.</p><a href="javascript:evil()">x</a>' +
    '<pre><code class="language-js">const x = 1;</code></pre></body></html>';

  const { sandbox, content, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: false,
    files: { 'D:\\notes\\page.html': { text: htmlDoc } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\page.html');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0);
  assert.equal(content.querySelectorAll('style').length, 0);

  const p = content.querySelector('p');
  assert.ok(p && p.textContent === 'Read me.');
  assert.equal(p.getAttribute('onclick'), null);

  const a = content.querySelector('a');
  assert.ok(a && a.getAttribute('href') === null);
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(
    toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('highlight.js') && t.textContent.includes('DOMPurify')
    )
  );
});

test('Issue 1: DOCX renders safely via basicSanitize when DOMPurify and hljs are missing', async () => {
  const { sandbox, content, toastBox } = createDomHarness({
    withDomPurify: false,
    withHljs: false,
    rawFiles: { 'D:\\notes\\a.docx': Buffer.from('PK-docx') },
    mammothConvertToHtml: async () => ({
      value:
        '<p>Word prose.</p>' +
        '<img src="https://x.test/a.png" onerror="alert(1)">' +
        '<script>bad()</script>' +
        '<pre><code class="language-py">x=1</code></pre>',
    }),
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\a.docx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('script').length, 0);
  const img = content.querySelector('img');
  assert.ok(img && img.getAttribute('onerror') === null);
  assert.ok(content.textContent.includes('Word prose.'));
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('DOMPurify')));
});

test('Issue 1: broken non-callable library objects trigger warnings and safe fallbacks', async () => {
  const md = '# Heading\n\nBody text.\n\n```js\nconst a = 1;\n```\n\n<script>bad()</script>';
  const h1 = createDomHarness({
    domPurifyObj: {},
    hljsObj: {},
    markedObj: {},
    files: { 'D:\\notes\\broken.md': { text: md } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okMd = await h1.sandbox.__reader.openFile('D:\\notes\\broken.md');
  assert.equal(okMd, true);
  assert.equal(h1.content.querySelectorAll('.err-card').length, 0);
  assert.equal(h1.content.querySelectorAll('script').length, 0);
  assert.equal(h1.content.querySelectorAll('.code-block').length, 1);
  assert.equal(h1.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.ok(
    h1.toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('highlight.js') && t.textContent.includes('DOMPurify')
    )
  );

  const h2 = createDomHarness({
    mammothObj: {},
    rawFiles: { 'D:\\notes\\broken.docx': Buffer.from('PK-docx') },
  });
  await new Promise((r) => setTimeout(r, 20));
  const okDocx = await h2.sandbox.__reader.openFile('D:\\notes\\broken.docx');
  assert.equal(okDocx, false);
  assert.equal(h2.content.querySelectorAll('.err-card').length, 1);
});

test('Issue 1: basicSanitize does not throw or inject raw script when DOMParser is missing or throws', async () => {
  for (const harnessOpts of [
    { withDomPurify: false, withDomParser: false },
    { withDomPurify: false, domParserThrow: true },
  ]) {
    const { sandbox, content } = createDomHarness(Object.assign({}, harnessOpts, {
      files: { 'D:\\notes\\raw.md': { text: '<script>alert(1)</script>' } },
      markedParse: (t) => t,
    }));
    await new Promise((r) => setTimeout(r, 20));

    const ok = await sandbox.__reader.openFile('D:\\notes\\raw.md');
    assert.equal(ok, true);
    assert.equal(content.querySelectorAll('script').length, 0);
    assert.equal(content.innerHTML.includes('<script>'), false);
  }
});

test('Issue 2: marked missing renders semantic fallback in openFile and openLocalFile with bilingual + TTS', async () => {
  const md = [
    '# Fallback Heading',
    '',
    'First fallback sentence. Second fallback sentence.',
    '',
    '- list item alpha',
    '1. ordered step one',
    '',
    '---',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '<script>alert(1)</script>',
  ].join('\n');

  const { sandbox, content, toc, toastBox, translateRequests, audioInstances } = createDomHarness({
    markedParse: null,
    withHljs: true,
    files: { 'D:\\notes\\fallback.md': { text: md } },
  });
  await new Promise((r) => setTimeout(r, 20));

  const ok = await sandbox.__reader.openFile('D:\\notes\\fallback.md');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(content.querySelectorAll('h1').length, 1);
  assert.ok(content.querySelectorAll('p').length >= 1);
  assert.equal(content.querySelectorAll('ul li').length, 1);
  assert.equal(content.querySelectorAll('ol li').length, 1);
  assert.equal(content.querySelectorAll('hr').length, 1);
  assert.equal(content.querySelectorAll('.code-block').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(content.querySelectorAll('script').length, 0);
  assert.ok(toc.querySelectorAll('a').length >= 1);
  assert.equal(sandbox.__reader.state.translatable, true);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn')));

  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(translateRequests.length >= 1);
  assert.ok(content.querySelectorAll('.bi-zh, .trans-block').length >= 1);

  await sandbox.__reader.tts.start();
  assert.ok(audioInstances.length >= 1);
  sandbox.__reader.tts.stop();

  const localOk = await sandbox.__reader.openLocalFile({
    name: 'local_fallback.md',
    size: Buffer.byteLength(md, 'utf8'),
    arrayBuffer: async () => Buffer.from(md, 'utf8'),
  });
  assert.equal(localOk, true);
  assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(content.querySelectorAll('h1').length, 1);
  assert.equal(sandbox.__reader.state.translatable, true);
});

test('Issue 2: marked.parse throwing or returning non-string triggers semantic fallback instead of raw pre trap', async () => {
  const md = '# Heading\n\nValid paragraph text.';
  for (const markedParse of [
    () => { throw new Error('parse fail'); },
    () => 42,
  ]) {
    const { sandbox, content, toastBox } = createDomHarness({
      markedParse,
      files: { 'D:\\notes\\bad_marked.md': { text: md } },
    });
    await new Promise((r) => setTimeout(r, 20));

    const ok = await sandbox.__reader.openFile('D:\\notes\\bad_marked.md');
    assert.equal(ok, true);
    assert.equal(content.querySelectorAll('.doc-fallback-notice').length, 1);
    assert.equal(content.querySelectorAll('h1').length, 1);
    assert.equal(content.querySelectorAll('p').length, 1);
    assert.equal(content.querySelectorAll('pre').length, 0);
    assert.equal(sandbox.__reader.state.translatable, true);
    assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn')));
  }
});

test('Issue 2: empty and code-only MD, HTML, and DOCX set state.translatable = false', async () => {
  const h = createDomHarness({
    markedParse: (t) => (t.includes('```') ? '<pre><code class="language-js">const a = 1;</code></pre>' : ''),
    files: {
      'D:\\notes\\code_only.md': { text: '```js\nconst a = 1;\n```' },
      'D:\\notes\\empty.md': { text: '' },
      'D:\\notes\\empty.html': { text: '<script>alert(1)</script>' },
    },
    rawFiles: {
      'D:\\notes\\empty.docx': Buffer.from('PK-empty'),
      'D:\\notes\\code.docx': Buffer.from('PK-code'),
    },
    mammothConvertToHtml: async ({ arrayBuffer }) => {
      const s = Buffer.from(arrayBuffer).toString('utf8');
      if (s === 'PK-code') return { value: '<pre><code>x = 1</code></pre>' };
      return { value: '' };
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await h.sandbox.__reader.openFile('D:\\notes\\code_only.md');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.md');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.html');
  assert.equal(h.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\empty.docx');
  assert.equal(h.content.querySelectorAll('.doc-fallback-notice').length, 1);
  assert.equal(h.sandbox.__reader.state.translatable, false);

  await h.sandbox.__reader.openFile('D:\\notes\\code.docx');
  assert.equal(h.sandbox.__reader.state.translatable, false);

  const hNoMarked = createDomHarness({
    markedParse: null,
    files: { 'D:\\notes\\code_nomarked.md': { text: '```js\nconst a = 1;\n```' } },
  });
  await new Promise((r) => setTimeout(r, 20));
  await hNoMarked.sandbox.__reader.openFile('D:\\notes\\code_nomarked.md');
  assert.equal(hNoMarked.sandbox.__reader.state.translatable, false);
});

test('Issue 2: setBilingualMode reverts to off on 0-unit target-language docs and rejects non-translatable docs', async () => {
  const { sandbox, body, btnBilingual, toastBox } = createDomHarness({
    config: { targetLang: 'zh-CN', sourceLang: 'auto', tts: {} },
    detectedLang: 'zh',
    markedParse: (t) => (t.includes('```') ? '<pre><code>const a = 1;</code></pre>' : '<h1>中文标题</h1><p>这是纯中文正文段落。</p>'),
    files: {
      'D:\\notes\\zh.md': { text: '中文正文' },
      'D:\\notes\\code.md': { text: '```\ncode\n```' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\zh.md');
  assert.equal(sandbox.__reader.state.translatable, true);

  sandbox.__reader.bilingual.setMode('dual');
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(body.classList.contains('trans-off'), true);
  assert.equal(body.classList.contains('trans-dual'), false);
  assert.equal(btnBilingual.textContent, '双语');
  assert.equal(btnBilingual.classList.contains('active'), false);
  assert.equal(sandbox.localStorage.getItem('media-reader/bilingualMode'), 'off');
  assert.ok(toastBox.childNodes.some((t) => t.textContent.includes('已是目标语言')));
  assert.equal(sandbox.__reader.state.translatable, true, 'pure-Chinese prose must remain TTS-capable');

  // autoResume on openFile should revert active mode without erasing saved preference
  sandbox.localStorage.setItem('media-reader/bilingualMode', 'dual');
  await sandbox.__reader.openFile('D:\\notes\\zh.md');
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(body.classList.contains('trans-off'), true);
  assert.equal(sandbox.localStorage.getItem('media-reader/bilingualMode'), 'dual');

  // clicking #btn-bilingual on code-only doc keeps mode off and shows toast
  const beforeToasts = toastBox.childNodes.length;
  await sandbox.__reader.openFile('D:\\notes\\code.md');
  assert.equal(sandbox.__reader.state.translatable, false);
  btnBilingual.click();
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.ok(toastBox.childNodes.length > beforeToasts);
});

test('Issue 2: startArticle rejects empty or code-only docs cleanly without flashing ttsBar', async () => {
  const { sandbox, ttsBar, btnRead, toastBox } = createDomHarness({
    markedParse: () => '<pre><code>const a = 1;</code></pre>',
    files: { 'D:\\notes\\code.md': { text: '```js\nconst a = 1;\n```' } },
    rawFiles: { 'D:\\notes\\empty.docx': Buffer.from('PK-empty') },
    mammothConvertToHtml: async () => ({ value: '' }),
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\code.md');
  await sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(ttsBar.hidden, true);
  assert.equal(btnRead.classList.contains('active'), false);
  assert.ok(toastBox.childNodes.some((t) => t.className.includes('warn') && t.textContent.includes('可朗读')));

  await sandbox.__reader.openFile('D:\\notes\\empty.docx');
  await sandbox.__reader.tts.start();
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(ttsBar.hidden, true);
  assert.equal(btnRead.classList.contains('active'), false);
});

test('Issue 2: wordAtPoint and collectFindRanges exclude fallback notices, cards, code, metadata, and translations', async () => {
  let activeRange = null;
  const h = createDomHarness({
    fastTimers: true,
    caretRangeFromPoint: () => activeRange,
    markedParse: null,
    files: {
      'D:\\notes\\doc.md': { text: '# TargetWord Heading\n\nHello TargetWord prose.' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await h.sandbox.__reader.openFile('D:\\notes\\doc.md');

  const excludedClasses = ['doc-fallback-notice', 'err-card', 'card', 'code-block', 'doc-meta', 'bi-zh', 'trans-block', 'sheet-body'];
  for (const cls of excludedClasses) {
    const box = h.sandbox.document.createElement('div');
    box.className = cls;
    const p = h.sandbox.document.createElement('p');
    const tn = h.sandbox.document.createTextNode('TargetWord sample');
    p.appendChild(tn);
    box.appendChild(p);
    h.content.appendChild(box);
    activeRange = { startContainer: tn, startOffset: 2 };
    h.content.dispatchEvent({ type: 'mousemove', clientX: 10, clientY: 10 });
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(h.dictCalls.length, 0, 'excluded containers must never trigger /api/dict');

  const proseP = h.content.querySelector('p');
  const proseText = proseP.firstChild;
  activeRange = { startContainer: proseText, startOffset: 1 };
  h.content.dispatchEvent({ type: 'mousemove', clientX: 10, clientY: 10 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.dictCalls.length, 1, 'prose <p> hover must trigger /api/dict');

  h.findInput.value = 'TargetWord';
  h.findInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 160));
  const findAll = h.sandbox.CSS.highlights.get('find-all');
  // .code-block and .sheet-body are searchable in Ctrl+F, while notices/cards/meta/translations are excluded
  assert.equal(h.findCount.textContent, '1/4');
  assert.equal(findAll.ranges.length, 4);
  for (const r of findAll.ranges) {
    assert.equal(
      Boolean(r.startContainer.parentElement.closest('.doc-fallback-notice, .err-card, .card, .doc-meta, .bi-zh, .trans-block')),
      false,
      'find ranges must exclude notices, error/info cards, doc-meta, and translation blocks'
    );
  }
});

test('Issue 2: mammoth conversion error is isolated and does not break subsequent openFile or openLocalFile', async () => {
  const { sandbox, content, toc, audioInstances } = createDomHarness({
    markedParse: (t) => '<h1>' + t + '</h1><p>Valid English sentence.</p>',
    rawFiles: { 'D:\\notes\\bad.docx': Buffer.from('corrupt') },
    files: { 'D:\\notes\\good.md': { text: 'Good Doc' } },
    mammothConvertToHtml: async () => { throw new Error('corrupt docx'); },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okBad = await sandbox.__reader.openFile('D:\\notes\\bad.docx');
  assert.equal(okBad, false);
  assert.equal(content.querySelectorAll('.err-card').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);
  assert.equal(sandbox.__reader.bilingual.mode(), 'off');
  assert.equal(sandbox.__reader.tts.state.mode, 'idle');
  assert.equal(toc.querySelectorAll('a').length, 0);
  assert.equal(sandbox.__reader.ready, true);

  const okGood = await sandbox.__reader.openFile('D:\\notes\\good.md');
  assert.equal(okGood, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(sandbox.__reader.state.translatable, true);
  sandbox.__reader.bilingual.setMode('dual');
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(content.querySelectorAll('.trans-block').length >= 1);
  await sandbox.__reader.tts.start();
  assert.ok(audioInstances.length >= 1);
  sandbox.__reader.tts.stop();

  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'good_local.md',
    size: 10,
    arrayBuffer: async () => Buffer.from('Local Good', 'utf8'),
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(sandbox.__reader.state.translatable, true);
});

test('Regression guard: renderTextFromData and PDF #btn-bilingual behavior remain intact in upgraded harness', async () => {
  const { sandbox, body, content, btnBilingual, toastBox } = createDomHarness({
    withHljs: true,
    files: {
      'D:\\notes\\plain.txt': { text: 'Plain text line.' },
      'D:\\notes\\app.py': { text: 'print("ok")' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const okTxt = await sandbox.__reader.openFile('D:\\notes\\plain.txt');
  assert.equal(okTxt, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(content.querySelectorAll('button.code-copy').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);

  const okPy = await sandbox.__reader.openFile('D:\\notes\\app.py');
  assert.equal(okPy, true);
  assert.equal(content.querySelectorAll('.code-block.file-code').length, 1);
  assert.equal(sandbox.__reader.state.translatable, false);

  const okPdf = await sandbox.__reader.openFile('D:\\papers\\demo.pdf');
  assert.equal(okPdf, true);
  assert.equal(body.classList.contains('pdf-view'), true);
  assert.equal(sandbox.__reader.state.translatable, false);
  btnBilingual.click();
  assert.ok(toastBox.childNodes.some((t) => t.textContent.includes('流式阅读')));
});

test('R2.2b: extractXlsxImages failure isolates gracefully and renders Excel tabs and text tables', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content, toastBox } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\broken_imgs.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const origRead = sandbox.XLSX.read.bind(sandbox.XLSX);
  sandbox.XLSX.read = function (data, opts) {
    const wb = origRead(data, opts);
    Object.defineProperty(wb, 'files', {
      configurable: true,
      get() {
        throw new Error('simulated corrupt zip wb.files');
      },
    });
    return wb;
  };

  const ok = await sandbox.__reader.openFile('D:\\sheets\\broken_imgs.xlsx');
  assert.equal(ok, true, 'openFile must succeed even if extractXlsxImages throws');
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('.sheet-tab').length, 1);
  assert.equal(content.querySelector('.sheet-tab').textContent, 'Sheet1');
  assert.equal(content.querySelectorAll('table.sheet-table').length, 1);
  assert.ok(content.textContent.includes('正常嵌入图片'));
  assert.ok(content.textContent.includes('图片案例'));
  assert.ok(
    content.querySelectorAll('.sheet-img-fallback').length >= 1,
    'DISPIMG cells should degrade to .sheet-img-fallback when image extraction fails'
  );
  assert.ok(
    toastBox.childNodes.some(
      (t) => t.className.includes('warn') && t.textContent.includes('Excel 图片提取失败')
    )
  );

  // Web local File 预览同样隔离
  const ab = xlsxBuf.buffer.slice(xlsxBuf.byteOffset, xlsxBuf.byteOffset + xlsxBuf.byteLength);
  const okLocal = await sandbox.__reader.openLocalFile({
    name: 'local_broken_imgs.xlsx',
    size: xlsxBuf.length,
    arrayBuffer: async () => ab,
  });
  assert.equal(okLocal, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('table.sheet-table').length, 1);
  assert.ok(content.textContent.includes('正常嵌入图片'));
});

test('R2.2b: single corrupt media entry in getUrl degrades only that image to .sheet-img-fallback', async () => {
  const xlsxBuf = buildTestXlsxBuffer({ mode: 'wps' });
  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    trackBlobs: true,
    rawFiles: { 'D:\\sheets\\partial_img_err.xlsx': xlsxBuf },
  });
  await new Promise((r) => setTimeout(r, 20));

  const origRead = sandbox.XLSX.read.bind(sandbox.XLSX);
  sandbox.XLSX.read = function (data, opts) {
    const wb = origRead(data, opts);
    const key = Object.keys(wb.files).find((k) => k.toLowerCase().endsWith('image1.png'));
    assert.ok(key, 'test fixture must contain xl/media/image1.png');
    wb.files[key] = {
      get content() {
        throw new Error('simulated corrupt png entry');
      },
    };
    return wb;
  };

  const ok = await sandbox.__reader.openFile('D:\\sheets\\partial_img_err.xlsx');
  assert.equal(ok, true);
  assert.equal(content.querySelectorAll('.err-card').length, 0);
  assert.equal(content.querySelectorAll('img.sheet-cell-img').length, 0);
  assert.equal(content.querySelectorAll('.sheet-img-fallback').length, 3);
  assert.ok(content.textContent.includes('正常嵌入图片'));
});

test('R1-C2 & R1-C4: missing hljs warns once across code+markdown and Ctrl+F excludes UI placeholders', async () => {
  const { sandbox, content, toastBox, findInput, findCount } = createDomHarness({
    withHljs: false,
    withXlsx: true,
    markedParse: (t) => '<p>' + t + '</p><pre><code class="language-js">FindNeedle();</code></pre>',
    files: {
      'D:\\notes\\a.py': { text: 'print("FindNeedle")' },
      'D:\\notes\\b.md': { text: 'FindNeedle prose' },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\notes\\a.py');
  await sandbox.__reader.openFile('D:\\notes\\b.md');
  const hljsWarns = toastBox.childNodes.filter(
    (t) =>
      t.className.includes('warn') &&
      (t.textContent.includes('代码高亮库未加载') || t.textContent.includes('highlight.js'))
  );
  assert.equal(hljsWarns.length, 1, 'missing hljs should warn only once across code + markdown');

  for (const cls of ['welcome', 'img-error', 'media-error', 'pdf-flow-loading']) {
    const el = sandbox.document.createElement('div');
    el.className = cls;
    el.textContent = 'FindNeedle';
    content.appendChild(el);
  }
  const sheet = sandbox.document.createElement('div');
  sheet.className = 'sheet-body';
  sheet.textContent = 'FindNeedle';
  content.appendChild(sheet);

  findInput.value = 'FindNeedle';
  findInput.dispatchEvent({ type: 'input' });
  await new Promise((r) => setTimeout(r, 160));
  // Matches <p>, .code-block, and .sheet-body (= 3); excludes .welcome/.img-error/.media-error/.pdf-flow-loading
  assert.equal(findCount.textContent, '1/3');
});

/* ------------------------------------------------------------------ */
/* 4. P0-1 ~ P0-4 安全加固回归与单元测试                                */
/* ------------------------------------------------------------------ */

test('P0-1: Electron main BrowserWindow enables sandbox: true and preload uses no Node APIs', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'main', 'index.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'preload', 'index.js'), 'utf8');

  assert.match(mainSrc, /contextIsolation:\s*true/, 'main must set contextIsolation: true');
  assert.match(mainSrc, /nodeIntegration:\s*false/, 'main must set nodeIntegration: false');
  assert.match(mainSrc, /sandbox:\s*true/, 'main must explicitly enable sandbox: true');

  const reqMatches = Array.from(preloadSrc.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g), (m) => m[1]);
  assert.deepStrictEqual(reqMatches, ['electron'], 'preload must only require("electron") with no Node modules');
});

test('P0-2: SheetJS 0.20.3 renders multi-sheet workbooks, merged cells, CSV, and legacy .xls cleanly', async () => {
  const XLSX = require('xlsx');
  const pkgPath = path.join(ROOT_DIR, 'node_modules', 'xlsx', 'package.json');
  const xlsxPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  assert.equal(xlsxPkg.version, '0.20.3', 'installed xlsx must be SheetJS 0.20.3');

  // 1) Multi-sheet .xlsx with merged cells
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet([
    ['地区', 'Q1', 'Q2'],
    ['华东', 120, 180],
    ['合计', 300, ''],
  ]);
  ws1['!merges'] = [{ s: { r: 2, c: 1 }, e: { r: 2, c: 2 } }];
  const ws2 = XLSX.utils.aoa_to_sheet([
    ['项目', '状态'],
    ['安全升级', '已完成'],
  ]);
  XLSX.utils.book_append_sheet(wb, ws1, '季度汇总');
  XLSX.utils.book_append_sheet(wb, ws2, '明细表');
  const multiBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

  // 2) Legacy binary .xls (BIFF8)
  const xlsBuf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' });

  // 3) CSV
  const csvBuf = Buffer.from('Name,Score,Note\nAlice,98,"Hello, world"\nBob,85,OK\n', 'utf8');

  const { sandbox, content } = createDomHarness({
    withXlsx: true,
    rawFiles: {
      'D:\\sheets\\multi.xlsx': multiBuf,
      'D:\\sheets\\legacy.xls': xlsBuf,
      'D:\\sheets\\scores.csv': csvBuf,
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Multi-sheet .xlsx + merged colSpan + tab switching
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\multi.xlsx'), true);
  const tabs = content.querySelectorAll('.sheet-tab');
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].textContent, '季度汇总');
  assert.equal(tabs[1].textContent, '明细表');
  assert.ok(content.textContent.includes('华东'));
  assert.ok(content.querySelectorAll('td').some((td) => td.colSpan === 2), 'merged cell must keep colSpan=2');
  tabs[1].click();
  assert.ok(content.textContent.includes('安全升级'));

  // Legacy .xls
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\legacy.xls'), true);
  assert.equal(content.querySelectorAll('.sheet-tab').length, 2);
  assert.ok(content.textContent.includes('华东'));

  // CSV
  assert.equal(await sandbox.__reader.openFile('D:\\sheets\\scores.csv'), true);
  assert.ok(content.textContent.includes('Alice'));
  assert.ok(content.textContent.includes('Hello, world'));
});

test('P0-3: translator apiKey encrypts via safeStorage adapter, auto-migrates legacy plaintext, and handles Web fallback safely', () => {
  const tmpRoot = makeTempDir('fp-key-sec-');
  const tmpLocal = path.join(tmpRoot, 'localapp');
  const appDir = path.join(tmpLocal, 'folioprism');
  const cfgPath = path.join(appDir, 'config.json');
  fs.mkdirSync(appDir, { recursive: true });

  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const translatorPath = require.resolve('../src/translator');
  const mainMod = require('../src/main');

  // Verify createElectronSecretStore rejects Linux basic_text fallback and accepts real backends
  const basicStore = mainMod.createElectronSecretStore(
    {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
    'linux'
  );
  assert.equal(basicStore.isAvailable(), false, 'Linux basic_text fallback must not be treated as real encryption');

  const dpapiStore = mainMod.createElectronSecretStore(
    {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'dpapi',
      encryptString: (s) => Buffer.from('DPAPI::' + s, 'utf8'),
      decryptString: (b) => {
        const str = b.toString('utf8');
        if (!str.startsWith('DPAPI::')) throw new Error('DPAPI decrypt failed');
        return str.slice('DPAPI::'.length);
      },
    },
    'win32'
  );
  assert.equal(dpapiStore.isAvailable(), true);
  assert.equal(dpapiStore.decrypt(dpapiStore.encrypt('sk-roundtrip')), 'sk-roundtrip');

  function loadFreshTranslator() {
    delete require.cache[translatorPath];
    return require('../src/translator');
  }

  try {
    process.env.LOCALAPPDATA = tmpLocal;
    process.env.XDG_DATA_HOME = tmpLocal;

    // 1) Legacy plaintext config.json auto-migrates to encrypted storage on Desktop startup
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ service: 'openai', openai: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-legacy-plain-999', model: 'deepseek-chat' } }, null, 2),
      'utf8'
    );
    let tr = loadFreshTranslator();
    const mig = tr.configureSecretStore(dpapiStore);
    assert.equal(mig.migrated, true, 'legacy plaintext apiKey should auto-migrate');
    assert.equal(mig.keyStorage, 'encrypted');
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'encrypted');
    assert.equal(tr.publicConfig().openai.encryptionAvailable, true);

    let diskRaw = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(diskRaw.includes('sk-legacy-plain-999'), false, 'plaintext key must never remain on disk after migration');
    let diskJson = JSON.parse(diskRaw);
    assert.equal(diskJson.openai.apiKey, '');
    assert.ok(diskJson.openai.apiKeyEncrypted, 'disk config must store apiKeyEncrypted');
    assert.equal(diskJson.openai.apiKeyEncoding, 'safeStorage-v1');

    // 2) Restart in Desktop mode: decrypts ciphertext and saves a new encrypted key
    tr = loadFreshTranslator();
    tr.configureSecretStore(dpapiStore);
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'encrypted');

    tr.updateConfig({ openai: { apiKey: 'sk-desktop-updated-777' } });
    diskRaw = fs.readFileSync(cfgPath, 'utf8');
    assert.equal(diskRaw.includes('sk-desktop-updated-777'), false, 'updated desktop key must not be stored in plaintext');
    const savedEnc = JSON.parse(diskRaw).openai.apiKeyEncrypted;
    assert.equal(dpapiStore.decrypt(savedEnc), 'sk-desktop-updated-777');

    // 3) Pure Web mode (no secretStore): reports locked and preserves desktop ciphertext when updating other settings
    tr = loadFreshTranslator();
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'locked');
    assert.equal(tr.publicConfig().openai.encryptionAvailable, false);
    tr.updateConfig({ targetLang: 'en' });
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.targetLang, 'en');
    assert.equal(diskJson.openai.apiKeyEncrypted, savedEnc, 'pure Web config save must preserve desktop ciphertext');

    // 4) Unreadable ciphertext in Desktop mode (e.g. copied from another user) degrades safely without crashing
    const wrongStore = mainMod.createElectronSecretStore(
      {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('OTHER::' + s, 'utf8'),
        decryptString: () => { throw new Error('bad key'); },
      },
      'win32'
    );
    tr = loadFreshTranslator();
    tr.configureSecretStore(wrongStore);
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'unreadable');

    // 5) Pure Web mode explicitly saving a new key falls back to plaintext, and clearing removes both
    tr = loadFreshTranslator();
    tr.updateConfig({ openai: { apiKey: 'sk-web-plain-123' } });
    assert.equal(tr.publicConfig().openai.hasKey, true);
    assert.equal(tr.publicConfig().openai.keyStorage, 'plain');
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.openai.apiKey, 'sk-web-plain-123');
    assert.equal(diskJson.openai.apiKeyEncrypted, undefined);

    tr.updateConfig({ openai: { apiKey: '' } });
    assert.equal(tr.publicConfig().openai.hasKey, false);
    assert.equal(tr.publicConfig().openai.keyStorage, 'none');
    diskJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(diskJson.openai.apiKey, '');
    assert.equal(diskJson.openai.apiKeyEncrypted, undefined);
  } finally {
    delete require.cache[translatorPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmrf(tmpRoot);
  }
});

test('P0-4: basicSanitize blocks XSS bypass vectors, obfuscated URLs, nested templates/styles, and DOM clobbering', async () => {
  const { sandbox } = createDomHarness({ withDomPurify: false });
  await new Promise((r) => setTimeout(r, 20));
  const sanitize = sandbox.__reader.basicSanitize;
  assert.equal(typeof sanitize, 'function', 'basicSanitize must be exposed for testing');

  const cases = [
    {
      name: 'svg onload event & nested script',
      input: '<svg onload="alert(1)"><script>alert(2)</script></svg><p>ok</p>',
      forbid: ['<svg', 'onload', '<script', 'alert('],
      expect: '<p>ok</p>',
    },
    {
      name: 'svg slash attribute bypass',
      input: '<svg/onload=alert(1)></svg>text',
      forbid: ['<svg', 'onload', 'alert('],
      expect: 'text',
    },
    {
      name: 'mathml / mXSS style smuggling',
      input: '<math><mi>x</mi><mtext><table><mglyph><style><!--</style><img src=x onerror=alert(1)></mglyph></table></mtext></math><p>safe</p>',
      forbid: ['<math', '<style', 'onerror', 'alert('],
      expect: '<p>safe</p>',
    },
    {
      name: 'mixed-case & whitespace/control-char obfuscated javascript: URL',
      input: '<a href="  JaVaScRiPt:alert(1)">a</a><a href="java\t\n\rscript:alert(2)">b</a><a href="\u0000javascript:alert(3)">c</a>',
      forbid: ['javascript:', 'href='],
      expect: '<a>a</a><a>b</a><a>c</a>',
    },
    {
      name: 'HTML entity encoded javascript: URL',
      input: '<a href="&#106;&#97;vascript:alert(1)">dec</a><a href="&#x6a;ava&#x09;script:alert(2)">hex</a><a href="java&Tab;script&colon;alert(3)">named</a>',
      forbid: ['javascript:', 'href='],
      expect: '<a>dec</a><a>hex</a><a>named</a>',
    },
    {
      name: 'vbscript:, file:, blob:, and data:text/html URLs',
      input:
        '<a href="vbscript:msgbox(1)">vb</a>' +
        '<a href="file:///C:/Windows/win.ini">f</a>' +
        '<a href="blob:http://127.0.0.1/abc">bl</a>' +
        '<a href="data:text/html,<script>alert(1)</script>">dh</a>' +
        '<img src="data:text/html;base64,PHNjcmlwdD4=" alt="bad">',
      forbid: ['vbscript:', 'file:', 'blob:', 'data:text/html', 'href=', 'src='],
      expect: '<a>vb</a>',
    },
    {
      name: 'data:image/svg+xml blocked on img and data:image/png blocked on a',
      input:
        '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+">' +
        '<a href="data:image/png;base64,iVBORw0KGgo=">pnglink</a>',
      forbid: ['svg+xml', 'href=', 'src='],
      expect: '<a>pnglink</a>',
    },
    {
      name: 'nested template and style blocks dropped entirely',
      input:
        '<template><script>alert(1)</script><img src=x onerror=alert(2)></template>' +
        '<div><template><p>hidden-tpl</p></template><style>body{background:url(javascript:alert(1))}</style><p>visible</p></div>',
      forbid: ['<template', '<style', '<script', 'hidden-tpl', 'javascript:', 'onerror'],
      expect: '<div><p>visible</p></div>',
    },
    {
      name: 'RAWTEXT / RCDATA / legacy dangerous elements dropped',
      input:
        '<xmp><img src=x onerror=alert(1)></xmp>' +
        '<noembed><script>alert(1)</script></noembed>' +
        '<noframes><script>alert(1)</script></noframes>' +
        '<title><img src=x onerror=alert(1)></title>' +
        '<iframe srcdoc="<script>alert(1)</script>"></iframe>' +
        '<object data="javascript:alert(1)"></object>' +
        '<embed src="javascript:alert(1)">' +
        '<base href="https://evil.test/">' +
        '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">' +
        '<link rel="stylesheet" href="https://evil.test/x.css">' +
        '<p>clean</p>',
      forbid: ['<xmp', '<noembed', '<noframes', '<title', '<iframe', '<object', '<embed', '<base', '<meta', '<link', 'onerror', 'alert('],
      expect: '<p>clean</p>',
    },
    {
      name: 'dangerous attributes, cross-tag href/src, and non-whitelisted classes stripped',
      input:
        '<div id="content" name="body" style="position:fixed" class="err-card language-js">' +
        '<a href="https://example.com" src="https://evil.test/a.png" formaction="javascript:alert(1)" xlink:href="javascript:alert(2)" onclick="alert(3)">ok</a>' +
        '<img src="https://example.com/a.png" href="https://evil.test/" srcset="https://evil.test/b.png 2x" onerror="alert(4)" alt="pic">' +
        '</div>',
      forbid: ['id=', 'name=', 'style=', 'err-card', 'formaction', 'xlink:href', 'onclick', 'srcset', 'onerror', 'evil.test'],
      expect: '<div class="language-js"><a href="https://example.com">ok</a><img src="https://example.com/a.png" alt="pic"></div>',
    },
    {
      name: 'safe bitmap data URI, mailto/tel, relative paths, and GFM checkboxes preserved',
      input:
        '<img src="data:image/png;base64,iVBORw0KGgo=" alt="dot">' +
        '<a href="mailto:test@example.com">mail</a>' +
        '<a href="docs/guide.md">rel</a>' +
        '<input type="checkbox" checked><input type="text" value="secret">',
      forbid: ['type="text"', 'secret'],
      expect: 'data:image/png;base64,iVBORw0KGgo=',
    },
  ];

  for (const tc of cases) {
    const out = sanitize(tc.input);
    for (const bad of tc.forbid) {
      assert.equal(
        out.toLowerCase().includes(bad.toLowerCase()),
        false,
        `[${tc.name}] output must not contain ${JSON.stringify(bad)}, got: ${out}`
      );
    }
    if (tc.expect) {
      assert.ok(out.includes(tc.expect), `[${tc.name}] output should preserve ${JSON.stringify(tc.expect)}, got: ${out}`);
    }
  }

  // Non-HTML namespace node & clobbered form element guard
  const nsDoc = new sandbox.DOMParser().parseFromString('<p>keep</p>', 'text/html');
  const foreignEl = sandbox.document.createElement('div');
  foreignEl.namespaceURI = 'http://www.w3.org/2000/svg';
  foreignEl.textContent = 'foreign-payload';
  nsDoc.body.appendChild(foreignEl);
  const origParse = sandbox.DOMParser.prototype.parseFromString;
  sandbox.DOMParser.prototype.parseFromString = () => nsDoc;
  try {
    const nsOut = sanitize('ignored');
    assert.equal(nsOut.includes('foreign-payload'), false, 'non-HTML namespace element must be dropped');
    assert.ok(nsOut.includes('<p>keep</p>'));
  } finally {
    sandbox.DOMParser.prototype.parseFromString = origParse;
  }
});

test('P1-1: all renderer ES modules are acyclic, strictly layered, reachable, and <= 800 lines each', () => {
  const graph = analyzeRendererGraph();
  assert.deepStrictEqual(graph.cycles, [], 'renderer ES module graph must have zero circular dependencies');

  const coreFiles = graph.files.filter((f) => f.startsWith('src/renderer/core/'));
  const rendererFiles = graph.files.filter((f) => f.startsWith('src/renderer/renderers/'));
  const featureFiles = graph.files.filter((f) => f.startsWith('src/renderer/features/'));
  assert.ok(coreFiles.length >= 5, 'expected at least 5 core/ modules, got ' + coreFiles.length);
  assert.ok(rendererFiles.length >= 7, 'expected at least 7 renderers/ modules, got ' + rendererFiles.length);
  assert.ok(featureFiles.length >= 9, 'expected at least 9 features/ modules, got ' + featureFiles.length);
  assert.ok(graph.files.includes('src/renderer/app.js'), 'app.js must be entry point of module graph');

  // Verify no orphaned .js files exist under src/renderer/ (excluding vendor/)
  const walkRendererJs = (dir) => {
    const found = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'vendor') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) found.push(...walkRendererJs(full));
      else if (ent.isFile() && ent.name.endsWith('.js')) {
        found.push(path.relative(ROOT_DIR, full).replace(/\\/g, '/'));
      }
    }
    return found;
  };
  const diskFiles = walkRendererJs(path.join(ROOT_DIR, 'src', 'renderer')).sort();
  const graphFilesSorted = [...graph.files].sort();
  assert.deepStrictEqual(graphFilesSorted, diskFiles, 'every non-vendor JS file under src/renderer/ must be reachable from app.js');

  for (const rel of graph.files) {
    const abs = path.join(ROOT_DIR, rel);
    const lineCount = fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `${rel} must stay <= 800 lines (got ${lineCount})`);

    const deps = graph.edges.get(rel) || [];
    for (const dep of deps) {
      if (rel.startsWith('src/renderer/core/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/'),
          `layer violation: ${rel} must only import core/, found ${dep}`
        );
      } else if (rel.startsWith('src/renderer/renderers/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/') || dep.startsWith('src/renderer/renderers/'),
          `layer violation: ${rel} must not import upper layers, found ${dep}`
        );
      } else if (rel.startsWith('src/renderer/features/')) {
        assert.ok(
          dep.startsWith('src/renderer/core/') ||
            dep.startsWith('src/renderer/renderers/') ||
            dep.startsWith('src/renderer/features/'),
          `layer violation: ${rel} must not import app.js, found ${dep}`
        );
      }
    }
  }
});

test('P1-2: translator modules are acyclic, strictly layered, <= 800 lines, reload-isolated, and python scripts compile cleanly', () => {
  const translatorDir = path.join(ROOT_DIR, 'src', 'translator');
  const pyDir = path.join(translatorDir, 'python');

  const diskJs = fs
    .readdirSync(translatorDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name)
    .sort();

  const BASE_LAYER = new Set(['http.js', 'config.js', 'runtime.js']);
  const DOMAIN_LAYER = new Set(['engines.js', 'tts.js', 'pdf.js', 'installer.js']);
  const ENTRY = 'index.js';

  // Parse local CommonJS require('./...') edges
  const edges = new Map();
  for (const file of diskJs) {
    const abs = path.join(translatorDir, file);
    const src = fs.readFileSync(abs, 'utf8');
    const lineCount = src.split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `src/translator/${file} must stay <= 800 lines (got ${lineCount})`);

    const deps = [];
    const reqRe = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(src)) !== null) {
      let dep = m[1].replace(/^\.\//, '');
      if (!dep.endsWith('.js')) dep += '.js';
      deps.push(dep);
    }
    edges.set(file, deps);

    for (const dep of deps) {
      assert.ok(diskJs.includes(dep), `src/translator/${file} requires missing local module ${dep}`);
      if (BASE_LAYER.has(file)) {
        assert.ok(
          BASE_LAYER.has(dep) && dep !== file,
          `layer violation: base module ${file} must not require ${dep}`
        );
      } else if (DOMAIN_LAYER.has(file)) {
        assert.ok(
          BASE_LAYER.has(dep),
          `layer violation: domain module ${file} must only require base layer, found ${dep}`
        );
      } else if (file === ENTRY) {
        assert.ok(dep !== ENTRY, 'index.js must not require itself');
      }
    }
  }

  // Reachability from index.js + DFS cycle detection
  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  const walk = (node, trail) => {
    if (stack.has(node)) {
      cycles.push([...trail, node].join(' -> '));
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    stack.add(node);
    for (const dep of edges.get(node) || []) {
      walk(dep, [...trail, node]);
    }
    stack.delete(node);
  };
  walk(ENTRY, []);
  assert.deepStrictEqual(cycles, [], 'src/translator/ must have zero circular dependencies');
  assert.deepStrictEqual(
    Array.from(visited).sort(),
    diskJs,
    'every .js file under src/translator/ must be reachable from index.js'
  );

  // Verify reload isolation when only index.js is evicted from require.cache (plus no exit-listener leak)
  const translatorPath = require.resolve('../src/translator');
  const prevLocal = process.env.LOCALAPPDATA;
  const prevXdg = process.env.XDG_DATA_HOME;
  const tmpA = makeTempDir('fp-p12-reload-a-');
  const tmpB = makeTempDir('fp-p12-reload-b-');
  const exitCountBefore = process.listenerCount('exit');
  try {
    process.env.LOCALAPPDATA = tmpA;
    process.env.XDG_DATA_HOME = tmpA;
    delete require.cache[translatorPath];
    const modA = require('../src/translator');
    assert.equal(modA.APP_DIR, path.join(tmpA, 'folioprism'));

    process.env.LOCALAPPDATA = tmpB;
    process.env.XDG_DATA_HOME = tmpB;
    delete require.cache[translatorPath];
    const modB = require('../src/translator');
    assert.equal(modB.APP_DIR, path.join(tmpB, 'folioprism'));
    assert.equal(Object.keys(modB).length, 37, 'src/translator must preserve all 37 public exports');
    assert.ok(
      process.listenerCount('exit') <= exitCountBefore + 1,
      'reloading src/translator must not accumulate process exit listeners'
    );
  } finally {
    delete require.cache[translatorPath];
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmrf(tmpA);
    rmrf(tmpB);
  }

  // Verify extracted standalone Python scripts exist and pass py_compile cleanly without polluting src/
  const pyFiles = fs
    .readdirSync(pyDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.py'))
    .map((e) => e.name)
    .sort();
  assert.deepStrictEqual(pyFiles, ['pdf2zh_wrapper.py', 'pdf_pages_extract.py', 'tts_worker.py']);
  for (const pyf of pyFiles) {
    const content = fs.readFileSync(path.join(pyDir, pyf), 'utf8');
    assert.ok(content.trim().length > 100, `python/${pyf} must not be empty`);
  }

  const pyCandidates = process.platform === 'win32' ? ['python3', 'python'] : ['python3', 'python'];
  let pyBin = '';
  for (const cand of pyCandidates) {
    const probe = cp.spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) {
      pyBin = cand;
      break;
    }
  }
  if (pyBin) {
    const pyCacheDir = makeTempDir('fp-pycache-');
    try {
      const absPyFiles = pyFiles.map((f) => path.join(pyDir, f));
      const res = cp.spawnSync(pyBin, ['-m', 'py_compile', ...absPyFiles], {
        encoding: 'utf8',
        windowsHide: true,
        env: Object.assign({}, process.env, {
          PYTHONPYCACHEPREFIX: pyCacheDir,
          PYTHONUTF8: '1',
        }),
      });
      assert.equal(res.status, 0, 'py_compile failed: ' + (res.stderr || res.stdout));
      assert.equal(
        fs.existsSync(path.join(pyDir, '__pycache__')),
        false,
        'py_compile must not create __pycache__ inside src/translator/python/'
      );
    } finally {
      rmrf(pyCacheDir);
    }
  }
});

test('P1-3: server modules are acyclic, strictly layered, zero third-party deps, reachable, and <= 800 lines', () => {
  const serverDir = path.join(ROOT_DIR, 'src', 'server');
  const walkJs = (dir, relBase) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      if (ent.isDirectory()) out.push(...walkJs(full, rel));
      else if (ent.isFile() && ent.name.endsWith('.js')) out.push(rel);
    }
    return out;
  };

  const diskJs = walkJs(serverDir, '').sort();
  assert.deepStrictEqual(diskJs, [
    'auth.js',
    'files.js',
    'http_utils.js',
    'index.js',
    'routes/files.js',
    'routes/static.js',
    'routes/translate.js',
  ]);

  const BASE_LAYER = new Set(['http_utils.js', 'auth.js', 'files.js']);
  const ROUTE_LAYER = new Set(['routes/static.js', 'routes/files.js', 'routes/translate.js']);
  const edges = new Map();

  for (const rel of diskJs) {
    const abs = path.join(serverDir, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const lineCount = src.split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `src/server/${rel} must stay <= 800 lines (got ${lineCount})`);

    const localDeps = [];
    const reqRe = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(src)) !== null) {
      const spec = m[1];
      if (spec.startsWith('node:')) continue;
      assert.ok(
        spec.startsWith('.'),
        `src/server/${rel} must stay zero third-party npm dependencies, found require(${JSON.stringify(spec)})`
      );
      const resolvedAbs = path.resolve(path.dirname(abs), spec.endsWith('.js') ? spec : spec + '.js');
      const relToServer = path.relative(serverDir, resolvedAbs).replace(/\\/g, '/');
      if (!relToServer.startsWith('..')) {
        localDeps.push(relToServer);
      }
    }
    edges.set(rel, localDeps);

    for (const dep of localDeps) {
      assert.ok(diskJs.includes(dep), `src/server/${rel} requires missing local module ${dep}`);
      if (rel === 'http_utils.js') {
        assert.fail(`http_utils.js must not require other server modules, found ${dep}`);
      } else if (BASE_LAYER.has(rel)) {
        assert.equal(dep, 'http_utils.js', `base module ${rel} may only require http_utils.js, found ${dep}`);
      } else if (ROUTE_LAYER.has(rel)) {
        assert.ok(
          BASE_LAYER.has(dep),
          `route module ${rel} must only require base server modules, found ${dep}`
        );
      } else if (rel === 'index.js') {
        assert.ok(dep !== 'index.js', 'index.js must not require itself');
      }
    }
  }

  const visited = new Set();
  const stack = new Set();
  const cycles = [];
  const walk = (node, trail) => {
    if (stack.has(node)) {
      cycles.push([...trail, node].join(' -> '));
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    stack.add(node);
    for (const dep of edges.get(node) || []) {
      walk(dep, [...trail, node]);
    }
    stack.delete(node);
  };
  walk('index.js', []);
  assert.deepStrictEqual(cycles, [], 'src/server/ must have zero circular dependencies');
  assert.deepStrictEqual(
    Array.from(visited).sort(),
    diskJs,
    'every .js file under src/server/ must be reachable from index.js'
  );
});

test('P1-3 security boundaries: host/CSRF/token guards, safeJoin, Range 206/416, raw policy, and ticket isolation', async () => {
  const authMod = require('../src/server/auth');
  const filesMod = require('../src/server/files');

  // 1) Pure auth & URL redaction checks
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'localhost:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '[::1]:7788' } }), true);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: 'attacker.com:7788' } }), false);
  assert.equal(authMod.isLocalHostHeader({ headers: { host: '127.0.0.1.evil.test' } }), false);

  assert.equal(authMod.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'cross-site' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'https://evil.test' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'not-a-url' } }), true);
  assert.equal(authMod.isCrossSiteRequest({ headers: { origin: 'http://127.0.0.1:7788' } }), false);
  assert.equal(authMod.isCrossSiteRequest({ headers: {} }), false);

  assert.equal(
    authMod.redactUrl('/api/tts?token=secret123&text=hello%20world&word=secret'),
    '/api/tts?token=***&text=***&word=***'
  );

  // 2) safeJoin path traversal & sibling-prefix defense
  const baseDir = path.join(ROOT_DIR, 'src', 'renderer');
  assert.ok(filesMod.safeJoin(baseDir, 'core/state.js'));
  assert.equal(filesMod.safeJoin(baseDir, '../server/index.js'), null);
  assert.equal(filesMod.safeJoin(baseDir, '../renderer-evil/app.js'), null);

  // 3) Live HTTP boundary verification against real server
  const tmpRoot = makeTempDir('fp-p13-sec-');
  const sampleHtml = path.join(tmpRoot, 'untrusted.html');
  const samplePng = path.join(tmpRoot, 'pixel.png');
  const sampleTxt = path.join(tmpRoot, 'secret.txt');
  fs.writeFileSync(sampleHtml, '<script>alert(1)</script>', 'utf8');
  fs.writeFileSync(samplePng, Buffer.from('0123456789ABCDEF', 'ascii'));
  fs.writeFileSync(sampleTxt, 'top-secret-text', 'utf8');

  const harnessPath = path.join(tmpRoot, 'run_sec_server.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const server = require(${JSON.stringify(path.join(ROOT_DIR, 'src', 'server', 'index.js'))});`,
      `server.start({ port: 0, root: ${JSON.stringify(tmpRoot)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const child = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: Object.assign({}, process.env, { LOCALAPPDATA: tmpRoot, XDG_DATA_HOME: tmpRoot }),
  });

  const httpReq = (port, { method = 'GET', urlPath, headers = {}, body = '' }) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: urlPath, method, headers, agent: false },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
          );
        }
      );
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      child.stderr.on('data', (d) => { stderr += d.toString(); });
      child.stdout.on('data', (d) => {
        buf += d.toString();
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line);
            if (j.ready) {
              clearTimeout(timer);
              resolve(j);
              return;
            }
          } catch (_) {}
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    const { port, token } = info;
    const authHdr = { 'x-reader-token': token };

    // DNS rebinding Host rejection
    const rHost = await httpReq(port, {
      urlPath: '/api/health',
      headers: { Host: 'attacker.example:7788' },
    });
    assert.equal(rHost.status, 403);

    // Cross-site Origin rejection
    const rOrigin = await httpReq(port, {
      urlPath: '/api/health',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(rOrigin.status, 403);

    // Unauthorized /api/read rejected with 401
    const rUnauth = await httpReq(port, {
      urlPath: '/api/read?path=' + encodeURIComponent(sampleTxt),
    });
    assert.equal(rUnauth.status, 401);

    // Regression: /api/raw?path=...&ticket=fake without token MUST NOT bypass auth
    const rBypass = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(sampleTxt) + '&ticket=fake-ticket',
    });
    assert.equal(rBypass.status, 401, '/api/raw with both path and ticket must require auth');

    // One-time ticket: disallows .txt (403), allows .png (200), and expires immediately after first use (403)
    const rTicketTxt = await httpReq(port, {
      method: 'POST',
      urlPath: '/api/ticket',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr),
      body: JSON.stringify({ path: sampleTxt }),
    });
    assert.equal(rTicketTxt.status, 403);

    const rTicketPng = await httpReq(port, {
      method: 'POST',
      urlPath: '/api/ticket',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHdr),
      body: JSON.stringify({ path: samplePng }),
    });
    assert.equal(rTicketPng.status, 200);
    const ticketUrl = new URL(JSON.parse(rTicketPng.body.toString('utf8')).url);
    const rUse1 = await httpReq(port, { urlPath: ticketUrl.pathname + ticketUrl.search });
    assert.equal(rUse1.status, 200);
    assert.equal(rUse1.body.toString('ascii'), '0123456789ABCDEF');
    const rUse2 = await httpReq(port, { urlPath: ticketUrl.pathname + ticketUrl.search });
    assert.equal(rUse2.status, 403, 'ticket must be single-use');

    // /api/raw HTML forces attachment + sandbox CSP
    const rRawHtml = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(sampleHtml),
      headers: authHdr,
    });
    assert.equal(rRawHtml.status, 200);
    assert.equal(rRawHtml.headers['content-disposition'], 'attachment');
    assert.ok(String(rRawHtml.headers['content-security-policy'] || '').includes('sandbox'));

    // Range 206 partial content and Range 416 out-of-bounds rejection
    const rRangeOk = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(samplePng),
      headers: Object.assign({ Range: 'bytes=2-5' }, authHdr),
    });
    assert.equal(rRangeOk.status, 206);
    assert.equal(rRangeOk.body.toString('ascii'), '2345');
    assert.equal(rRangeOk.headers['content-range'], 'bytes 2-5/16');

    const rRangeBad = await httpReq(port, {
      urlPath: '/api/raw?path=' + encodeURIComponent(samplePng),
      headers: Object.assign({ Range: 'bytes=99-120' }, authHdr),
    });
    assert.equal(rRangeBad.status, 416);

    // /assets traversal & /api/asset extension / absolute ref blocks
    const rTrav = await httpReq(port, { urlPath: '/assets/..%2F..%2Fpackage.json', headers: authHdr });
    assert.equal(rTrav.status, 403);

    const rAssetAbs = await httpReq(port, {
      urlPath: '/api/asset?file=' + encodeURIComponent(sampleTxt) + '&ref=' + encodeURIComponent('C:\\Windows\\win.ini'),
      headers: authHdr,
    });
    assert.equal(rAssetAbs.status, 403);

    const rAssetExt = await httpReq(port, {
      urlPath: '/api/asset?file=' + encodeURIComponent(sampleTxt) + '&ref=secret.txt',
      headers: authHdr,
    });
    assert.equal(rAssetExt.status, 403);
  } finally {
    try { child.stdin.write('shutdown\n'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
    try { child.kill(); } catch (_) {}
    rmrf(tmpRoot);
  }
});
