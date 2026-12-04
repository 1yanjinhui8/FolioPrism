'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..');
const translator = require('../src/translator');
const pdfLayout = require('../src/shared/pdf_layout');
const { readSystemTextScale } = require('../src/main');

function parseAttrMap(raw) {
  const attrs = {};
  const re = /([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] != null ? m[2] : m[3] != null ? m[3] : m[4] != null ? m[4] : '';
  }
  return attrs;
}

function decodeBasicEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function createPdfDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');

  const cssVars = {};
  const postCalls = [];
  const getCalls = [];

  class MockElement {
    constructor(tag, id) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._text = '';
      this._classSet = new Set();
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this.attributes = {};
      this.src = '';
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
        },
      };
    }
    get className() {
      return Array.from(this._classSet).join(' ');
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get children() { return this.childNodes; }
    get parentElement() { return this.parentNode; }
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v == null ? '' : v);
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => `<${c.tagName.toLowerCase()} class="${c.className}">${c.innerHTML}</${c.tagName.toLowerCase()}>`)
        .join('') || this._text;
    }
    set innerHTML(html) {
      this.childNodes = [];
      this._text = '';
      parseFragmentInto(this, String(html || ''));
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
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
    setAttribute(k, v) {
      const val = String(v);
      this.attributes[k] = val;
      if (k === 'id') this.id = val;
      else if (k === 'class') this.className = val;
      else if (k === 'src') this.src = val;
      else if (k === 'hidden') this.hidden = true;
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      if (k === 'src') return this.src || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    cloneNode(deep) {
      const c = new MockElement(this.tagName, this.id);
      c.className = this.className;
      c._text = this._text;
      if (deep) {
        for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      }
      return c;
    }
    closest() { return null; }
    querySelectorAll(selList) {
      const out = [];
      const seen = new Set();
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      const walk = (root, fn) => {
        for (const ch of root.childNodes) {
          fn(ch);
          walk(ch, fn);
        }
      };
      const matchSimple = (el, sel) => {
        let rest = sel;
        const attrs = [];
        rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, k, v) => {
          attrs.push([k, v]);
          return '';
        });
        const idM = /#([A-Za-z0-9_-]+)/.exec(rest);
        if (idM) {
          if (el.id !== idM[1]) return false;
          rest = rest.replace(idM[0], '');
        }
        const classes = [];
        rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
          classes.push(cls);
          return '';
        });
        const tag = rest.trim();
        if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
        if (!classes.every((cls) => el._classSet.has(cls))) return false;
        return attrs.every(([k, v]) => {
          const got = el.getAttribute(k);
          if (got === null && k.startsWith('data-')) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            return v === undefined ? el.dataset[dk] != null : el.dataset[dk] === v;
          }
          return v === undefined ? got !== null : got === v;
        });
      };
      for (const part of parts) {
        const tokens = part.split(/\s+/).filter(Boolean);
        walk(this, (node) => {
          if (node === this || !matchSimple(node, tokens[tokens.length - 1])) return;
          let ti = tokens.length - 2;
          let cur = node.parentNode;
          while (ti >= 0 && cur) {
            if (matchSimple(cur, tokens[ti])) ti--;
            if (cur === this) break;
            cur = cur.parentNode;
          }
          if (ti < 0 && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        });
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe = /<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[3] != null) {
        const txt = decodeBasicEntities(m[3]);
        if (!top.childNodes.length) top._text += txt;
        continue;
      }
      const full = m[0];
      const tag = m[1];
      const rawAttrs = m[2] || '';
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
      if (!/\/\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) {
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
    continue: new MockElement('DIV', 'continue'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
    'tm-install': new MockElement('BUTTON', 'tm-install'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
  };
  fixedIds.progress.appendChild(new MockElement('I'));
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new MockElement('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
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

  let currentOutput = o.initialOutput || null;
  let jobSeq = 0;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    TextDecoder,
    Uint8Array,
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
      documentElement: {
        scrollHeight: 1000,
        clientHeight: 800,
        style: {
          setProperty(k, v) { cssVars[k] = v; },
        },
      },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    readerNative: o.systemTextScale != null
      ? { isElectron: true, systemTextScale: async () => o.systemTextScale }
      : undefined,
    fetch: async (url, init) => {
      const u = new URL(String(url));
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: { available: true, tts: { available: false } },
            config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
          }),
        };
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return { ok: true, status: 200, json: async () => ({ job: null, output: currentOutput }) };
      }
      if (u.pathname === '/api/pdf-translate' && method === 'POST') {
        const id = 'job-' + (++jobSeq);
        const out = { dual: '/api/pdf-result?key=abcd1234&kind=dual', mono: '/api/pdf-result?key=abcd1234&kind=mono' };
        currentOutput = out;
        if (!bodyObj.force && o.cachedOnFirst) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ job: { id, status: 'done', progress: 100, log: ['cached'] }, output: out, cached: true }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id, status: 'running', progress: 0, log: [] }, output: out }),
        };
      }
      if (u.pathname === '/api/pdf-translate/status') {
        const id = u.searchParams.get('id');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: { id, status: 'done', progress: 100, log: ['done'] },
            output: currentOutput,
          }),
        };
      }
      if (u.pathname === '/api/read') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ path: u.searchParams.get('path'), text: 'hello', size: 5, encoding: 'utf-8' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (html) => html };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  vm.runInNewContext(appCode, sandbox, { filename: 'src/renderer/app.js' });

  return { sandbox, body, content: fixedIds.content, cssVars, postCalls, getCalls };
}

test('body.pdf-view toggles on PDF open and clears on non-PDF open; stepFont & systemTextScale drive PDF zoom', async () => {
  const { sandbox, body, content, cssVars } = createPdfDomHarness({ systemTextScale: 1.25 });
  await new Promise((r) => setTimeout(r, 30));

  // 系统文本缩放比例应写入 --text-scale，且 --font-size-base 保持基线字号
  assert.equal(cssVars['--text-scale'], '1.25');
  assert.equal(cssVars['--font-size-base'], '18px');

  const okPdf = await sandbox.__reader.openFile('D:\\papers\\demo.pdf');
  assert.equal(okPdf, true);
  assert.equal(body.classList.contains('pdf-view'), true, 'opening PDF must add body.pdf-view');

  const frame1 = content.querySelector('.pdf-frame.active');
  assert.ok(frame1, 'active PDF iframe must exist');
  assert.ok(frame1.src.includes('#zoom=125'), 'initial PDF iframe must reflect systemTextScale 125%, got ' + frame1.src);

  // 在 PDF 视图下调用「增大字号（stepFont(1)）」应联动放大 PDF 缩放而不是只改无效的 DOM 字号
  sandbox.__reader.stepFont(1);
  const frameAfterInc = content.querySelector('.pdf-frame.active');
  // 115% * 1.25 = 143.75 -> 144%
  assert.ok(frameAfterInc.src.includes('#zoom=144'), 'stepFont(1) in pdf-view must scale PDF to 144%, got ' + frameAfterInc.src);
  assert.equal(content.querySelector('#pdf-zoom-val').textContent, '144%');

  // 切换到非 PDF 文件后必须移除 body.pdf-view，恢复文章阅读流
  const okTxt = await sandbox.__reader.openFile('D:\\papers\\notes.txt');
  assert.equal(okTxt, true);
  assert.equal(body.classList.contains('pdf-view'), false, 'opening non-PDF must remove body.pdf-view');
});

test('clicking 重新翻译 after PDF translation sends force=true and busts iframe version', async () => {
  const { sandbox, content, postCalls } = createPdfDomHarness({ cachedOnFirst: true });
  await new Promise((r) => setTimeout(r, 30));

  await sandbox.__reader.openFile('D:\\papers\\paper.pdf');
  const transBtn = content.querySelector('#pdf-translate');
  assert.ok(transBtn);

  // 首次点击「双语翻译」：force 应为 false，命中缓存后按钮变为「重新翻译」
  transBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].pathname, '/api/pdf-translate');
  assert.equal(postCalls[0].body.force, false);
  assert.equal(transBtn.textContent, '重新翻译');

  const dualBefore = content.querySelector('.pdf-frame[data-frame="dual"]');
  assert.ok(dualBefore && dualBefore.src.includes('kind=dual'));

  // 再次点击「重新翻译」：必须传 force: true 并刷新译文 iframe URL
  transBtn.click();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(postCalls.length, 2);
  assert.equal(postCalls[1].pathname, '/api/pdf-translate');
  assert.equal(postCalls[1].body.force, true);

  const dualAfter = content.querySelector('.pdf-frame[data-frame="dual"]');
  assert.ok(dualAfter && dualAfter.src.includes('_t='), 're-translated dual iframe must carry cache-busting _t param');
});

test('validatePdfLanguages blocks same-language and mismatched source/target pairs', () => {
  const same = translator.validatePdfLanguages('zh-CN', 'en', 'zh-CN');
  assert.equal(same.ok, false);

  const mismatch = translator.validatePdfLanguages('zh-CN', 'en', 'en');
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes('自动检测'));

  const autoSame = translator.validatePdfLanguages('auto', 'zh-CN', 'zh-CN');
  assert.equal(autoSame.ok, false);

  const valid = translator.validatePdfLanguages('auto', 'en', 'zh-CN');
  assert.equal(valid.ok, true);
  assert.equal(valid.sourceCode, 'en');
  assert.equal(valid.targetCode, 'zh');
});

test('readSystemTextScale resolves to a bounded positive number', async () => {
  const s = await readSystemTextScale();
  assert.equal(typeof s, 'number');
  assert.ok(s >= 0.8 && s <= 2.25, 'unexpected systemTextScale: ' + s);
});

test('PDF2ZH_WRAPPER_SCRIPT splits >1000-char paragraphs without truncation or splitting {v*} placeholders', () => {
  const py = translator.findPdf2zhPython();
  if (!py) return; // 未安装 pdf2zh 时跳过 Python 侧验证

  const longPara =
    'The biggest successes in natural-language-related machine learning have been statistical speech recognition and statistical machine translation. ' +
    'The reason for these successes is not that these tasks are easier than other tasks; they are in fact much harder than tasks such as document classification. ' +
    'The reason is that translation is a natural task routinely done every day for a real human need (think of the European Union or news agencies). ' +
    'In other words, a large training set of the input-output behavior {v10} is available to us. ' +
    'In contrast, traditional natural language processing problems such as document classification, part-of-speech tagging, named-entity recognition, or parsing are not routine tasks, ' +
    'so they have no large corpus available in the wild. Instead, a corpus for these tasks requires skilled human annotation. ' +
    'Such annotation is not only slow and expensive to acquire but also difficult for experts to agree on, being bedeviled by many of the difficulties we discuss later in relation to the Semantic Web. ' +
    'The first lesson of Web-scale learning is to use available large-scale data rather than hoping for annotated data that is not available. ' +
    'For instance, we find that useful semantic relationships can be automatically learned from the statistics of search queries and Web tables {v12} in both cases without needing any manually annotated data.';

  const script =
    'import json, sys\n' +
    'ns = {}\n' +
    'exec(compile(sys.stdin.read(), "wrapper", "exec"), ns)\n' +
    'chunks = ns["_fp_split_chunks"](sys.argv[1], 900)\n' +
    'print("__CHUNKS__:" + json.dumps(chunks))\n';

  const res = cp.spawnSync(py, ['-c', script, longPara], {
    input: translator.PDF2ZH_WRAPPER_SCRIPT,
    encoding: 'utf8',
    windowsHide: true,
    // Windows 上 Python 默认按 GBK 解码 stdin，含非 ASCII 的脚本会直接抛
    // UnicodeEncodeError；强制 UTF-8 才能与生产环境（-u 子进程）一致。
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  assert.equal(res.status, 0, res.stderr);
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__CHUNKS__:'));
  assert.ok(line, 'missing __CHUNKS__ output: ' + res.stdout);
  const chunks = JSON.parse(line.slice('__CHUNKS__:'.length));
  assert.ok(chunks.length >= 2, '1200+ char paragraph must split into >=2 chunks');
  for (const ch of chunks) {
    assert.ok(ch.length <= 900, 'each chunk must stay <= 900 chars, got ' + ch.length);
  }
  assert.equal(chunks.join(''), longPara, 'joining chunks must preserve 100% of original text');
  assert.ok(chunks.some((c) => c.includes('{v10}')), '{v10} placeholder must stay intact');
  assert.ok(chunks.some((c) => c.includes('{v12}')), '{v12} placeholder must stay intact');
});

/* ------------------------------------------------------------------ */
/* PDF 流式阅读：后端结构化抽取 + 前端逐页/逐段翻译与朗读联动              */
/* ------------------------------------------------------------------ */

test('translator.extractPdfPages extracts structured reading-order pages from sample PDF', async () => {
  const py = translator.findPdf2zhPython();
  const samplePdf = path.join(ROOT_DIR, '02-The-Unreasonable-Effectiveness-of-Data.pdf');
  if (!py || !fs.existsSync(samplePdf)) return;

  const pages = await translator.extractPdfPages(samplePdf);
  assert.equal(pages.length, 5, 'sample PDF should have 5 pages');

  for (let i = 0; i < pages.length; i++) {
    assert.equal(pages[i].page, i + 1);
    assert.ok(Array.isArray(pages[i].blocks) && pages[i].blocks.length > 0, `page ${i + 1} must have blocks`);
    for (const blk of pages[i].blocks) {
      assert.ok(blk.id && blk.text.trim().length > 0);
      assert.ok(blk.kind === 'heading' || blk.kind === 'paragraph');
    }
  }

  const p1Texts = pages[0].blocks.map((b) => b.text);
  const titleIdx = p1Texts.findIndex((t) => t.includes('The Unreasonable Effectiveness of Data'));
  const wignerIdx = p1Texts.findIndex((t) => t.includes('Eugene Wigner'));
  const webScaleIdx = p1Texts.findIndex((t) => t.includes('Learning from Text at Web Scale'));
  assert.ok(titleIdx >= 0, 'page 1 must contain paper title');
  assert.equal(pages[0].blocks[titleIdx].kind, 'heading');
  assert.ok(wignerIdx > titleIdx, 'Eugene Wigner drop-cap paragraph must come after title');
  assert.ok(webScaleIdx > wignerIdx, 'right-column Web Scale section must come after Eugene Wigner paragraph');
});

function createPdfFlowHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');

  const translateCalls = [];
  const pdfPagesCalls = [];
  const pdfTextCalls = [];
  const audioInstances = [];

  function matchSimple(el, sel) {
    if (!el || el.nodeType !== 1 || !sel) return false;
    let rest = sel;
    const attrs = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g, (_, k, v) => {
      attrs.push([k, v]);
      return '';
    });
    const idM = /#([A-Za-z0-9_-]+)/.exec(rest);
    if (idM) {
      if (el.id !== idM[1]) return false;
      rest = rest.replace(idM[0], '');
    }
    const classes = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_, cls) => {
      classes.push(cls);
      return '';
    });
    const tag = rest.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    if (!classes.every((cls) => el._classSet.has(cls))) return false;
    return attrs.every(([k, v]) => {
      const got = el.getAttribute(k);
      if (got === null && k.startsWith('data-')) {
        const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return v === undefined ? el.dataset[dk] != null : el.dataset[dk] === v;
      }
      return v === undefined ? got !== null : got === v;
    });
  }

  function parseSelItems(part) {
    const tokens = part.replace(/\s*([>+])\s*/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
    const items = [];
    for (const t of tokens) {
      if (t === '>' || t === '+') items.push(t);
      else {
        if (items.length && items[items.length - 1] !== '>' && items[items.length - 1] !== '+') items.push(' ');
        items.push(t);
      }
    }
    return items;
  }

  function matchItems(node, items, idx, scopeRoot) {
    if (idx < 0) return true;
    const sel = items[idx];
    if (sel === ':scope') return node === scopeRoot && idx === 0;
    if (!matchSimple(node, sel)) return false;
    if (idx === 0) return true;
    const comb = items[idx - 1];
    if (comb === '>') {
      return !!node.parentNode && matchItems(node.parentNode, items, idx - 2, scopeRoot);
    }
    if (comb === '+') {
      const prev = node.previousElementSibling;
      return !!prev && matchItems(prev, items, idx - 2, scopeRoot);
    }
    let cur = node.parentNode;
    while (cur) {
      if (matchItems(cur, items, idx - 2, scopeRoot)) return true;
      if (cur === scopeRoot) break;
      cur = cur.parentNode;
    }
    return false;
  }

  class MockText {
    constructor(val) {
      this.nodeType = 3;
      this.nodeValue = String(val == null ? '' : val);
      this.parentNode = null;
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v == null ? '' : v); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    cloneNode() { return new MockText(this.nodeValue); }
  }

  class MockEl {
    constructor(tag, id) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._classSet = new Set();
      this.style = {
        _vars: {},
        setProperty(k, v) { this._vars[k] = String(v); },
      };
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this.attributes = {};
      this.src = '';
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
        },
      };
    }
    get className() { return Array.from(this._classSet).join(' '); }
    set className(val) { this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean)); }
    get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i > 0 ? this.parentNode.childNodes[i - 1] : null;
    }
    get nextElementSibling() {
      let c = this.nextSibling;
      while (c && c.nodeType !== 1) c = c.nextSibling;
      return c || null;
    }
    get previousElementSibling() {
      let c = this.previousSibling;
      while (c && c.nodeType !== 1) c = c.previousSibling;
      return c || null;
    }
    get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
    set textContent(v) {
      this.childNodes = [];
      const s = String(v == null ? '' : v);
      if (s) this.appendChild(new MockText(s));
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => c.nodeType === 3 ? c.nodeValue : `<${c.tagName.toLowerCase()} class="${c.className}">${c.innerHTML}</${c.tagName.toLowerCase()}>`)
        .join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      parseFragmentInto(this, String(html || ''));
    }
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        this.options.push(child);
      }
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.childNodes.indexOf(this);
      if (i >= 0) this.parentNode.childNodes.splice(i, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatchEvent(ev) { (this.listeners[ev.type] || []).forEach((fn) => fn(ev)); }
    click() { this.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} }); }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes[k] = val;
      if (k === 'id') this.id = val;
      else if (k === 'class') this.className = val;
      else if (k === 'src') this.src = val;
      else if (k === 'hidden') this.hidden = true;
      else if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[key] = val;
      }
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      if (k === 'src') return this.src || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    cloneNode(deep) {
      const c = new MockEl(this.tagName, this.id);
      c.className = this.className;
      c.dataset = Object.assign({}, this.dataset);
      if (deep) for (const ch of this.childNodes) c.appendChild(ch.cloneNode(true));
      return c;
    }
    closest(selList) {
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && parts.some((p) => matchSimple(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selList) {
      const out = [];
      const seen = new Set();
      const walk = (root, fn) => {
        for (const ch of root.childNodes) {
          fn(ch);
          if (ch.nodeType === 1) walk(ch, fn);
        }
      };
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        const items = parseSelItems(part);
        walk(this, (node) => {
          if (node === this || node.nodeType !== 1) return;
          if (matchItems(node, items, items.length - 1, this) && !seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        });
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getBoundingClientRect() { return { top: 100, bottom: 150 }; }
    scrollIntoView() {}
  }

  function parseFragmentInto(root, html) {
    const stack = [root];
    const tokenRe = /<\/?([A-Za-z][A-Za-z0-9]*)\b([^>]*)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(html)) !== null) {
      const top = stack[stack.length - 1];
      if (m[3] != null) {
        top.appendChild(new MockText(decodeBasicEntities(m[3])));
        continue;
      }
      const full = m[0];
      const tag = m[1];
      const rawAttrs = m[2] || '';
      if (full.startsWith('</')) {
        for (let i = stack.length - 1; i >= 1; i--) {
          if (stack[i].tagName === tag.toUpperCase()) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const el = new MockEl(tag);
      const attrs = parseAttrMap(rawAttrs);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      top.appendChild(el);
      if (!/\/\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) stack.push(el);
    }
  }

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.preload = '';
      this.paused = false;
      this.error = null;
      this.playbackRate = 1;
      audioInstances.push(this);
    }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute(k) { if (k === 'src') this.src = ''; }
    load() {}
  }

  const rootDoc = new MockEl('HTML');
  const body = new MockEl('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockEl('ARTICLE', 'content'),
    toc: new MockEl('NAV', 'toc'),
    crumb: new MockEl('SPAN', 'crumb'),
    toast: new MockEl('DIV', 'toast'),
    progress: new MockEl('DIV', 'progress'),
    continue: new MockEl('DIV', 'continue'),
    'btn-bilingual': new MockEl('BUTTON', 'btn-bilingual'),
    'btn-read': new MockEl('BUTTON', 'btn-read'),
    'tts-bar': new MockEl('DIV', 'tts-bar'),
    'tts-caption': new MockEl('SPAN', 'tts-caption'),
    'tts-count': new MockEl('SPAN', 'tts-count'),
    'tts-play': new MockEl('BUTTON', 'tts-play'),
    'tts-prev': new MockEl('BUTTON', 'tts-prev'),
    'tts-next': new MockEl('BUTTON', 'tts-next'),
    'tts-stop': new MockEl('BUTTON', 'tts-stop'),
    'tts-rate': new MockEl('SELECT', 'tts-rate'),
    'tm-service': new MockEl('SELECT', 'tm-service'),
    'tm-base': new MockEl('INPUT', 'tm-base'),
    'tm-key': new MockEl('INPUT', 'tm-key'),
    'tm-model': new MockEl('INPUT', 'tm-model'),
    'tm-src-lang': new MockEl('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockEl('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockEl('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockEl('SELECT', 'tm-voice-zh'),
    'tm-save': new MockEl('BUTTON', 'tm-save'),
    'tm-install': new MockEl('BUTTON', 'tm-install'),
    'trans-modal': new MockEl('DIV', 'trans-modal'),
  };
  fixedIds['tts-bar'].hidden = true;
  fixedIds['trans-modal'].hidden = true;
  fixedIds.progress.appendChild(new MockEl('I'));
  const lightbox = new MockEl('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new MockEl('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
  });
  lightbox.appendChild(new MockEl('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySel = new Map();
  const queryInDoc = (sel) => {
    const first = rootDoc.querySelector(sel);
    if (first) return first;
    if (!fallbackBySel.has(sel)) fallbackBySel.set(sel, new MockEl('DIV'));
    return fallbackBySel.get(sel);
  };

  const jsonRes = (obj, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  const pagesPayload = o.pages || [];
  const translateMap = o.translateMap || {};

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    Uint8Array,
    AbortController,
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    Audio: FakeAudio,
    SpeechSynthesisUtterance: function (text) { this.text = text; this.lang = ''; this.rate = 1; },
    speechSynthesis: { getVoices: () => [], speak() {}, cancel() {}, pause() {}, resume() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
      querySelector: (s) => queryInDoc(s),
      querySelectorAll: (s) => rootDoc.querySelectorAll(s),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockEl(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === '/api/config') return jsonRes({ defaultRoot: ROOT_DIR, defaultFile: '' });
      if (u.pathname === '/api/translate/status') {
        return jsonRes({
          engine: { available: true, tts: { available: true } },
          config: {
            service: 'bing',
            sourceLang: 'auto',
            targetLang: 'zh-CN',
            openai: {},
            tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
          },
        });
      }
      if (u.pathname === '/api/pdf-translate/current') return jsonRes({ job: null, output: null });
      if (u.pathname === '/api/raw') {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
        };
      }
      if (u.pathname === '/api/pdf-pages') {
        pdfPagesCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pageCount: pagesPayload.length, pages: pagesPayload, lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/pdf-text') {
        pdfTextCalls.push(u.searchParams.get('path'));
        if (o.failBackendPdfExtract) {
          return jsonRes({ error: '需要先安装 PDF 引擎', code: 'engine-missing' }, 409);
        }
        return jsonRes({ path: u.searchParams.get('path'), pages: [], lang: 'en', mtime: 1 });
      }
      if (u.pathname === '/api/translate') {
        const bodyReq = JSON.parse((init && init.body) || '{}');
        const texts = bodyReq.texts || [];
        translateCalls.push(texts.slice());
        const translations = texts.map((t) =>
          Object.prototype.hasOwnProperty.call(translateMap, t) ? translateMap[t] : '译：' + t
        );
        return jsonRes({ translations });
      }
      return jsonRes({});
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (h) => h };
  if (o.pdfjsLib) sandbox.pdfjsLib = o.pdfjsLib;

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  if (o.withPdfLayout) {
    const layoutCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'pdf_layout.js'), 'utf8');
    vm.runInNewContext(layoutCode, sandbox, { filename: 'src/shared/pdf_layout.js' });
  }
  vm.runInNewContext(appCode, sandbox, { filename: 'src/renderer/app.js' });
  return { sandbox, content: fixedIds.content, btnBilingual: fixedIds['btn-bilingual'], translateCalls, pdfPagesCalls, pdfTextCalls, audioInstances };
}

test('PDF flow reader supports toggle, paragraph translation, page translation, sentence granularity, and zh TTS', async () => {
  const pages = [
    {
      page: 1,
      blocks: [
        { id: 'p1-b0', kind: 'heading', text: 'Introduction to Data' },
        { id: 'p1-b1', kind: 'paragraph', text: 'Data drives modern machine learning systems effectively.' },
      ],
    },
    {
      page: 2,
      blocks: [
        { id: 'p2-b0', kind: 'paragraph', text: 'First page two sentence. Second page two sentence.' },
      ],
    },
  ];
  const translateMap = {
    'Introduction to Data': '数据导论',
    'Data drives modern machine learning systems effectively.': '数据有效驱动现代机器学习系统。',
    'First page two sentence.': '第二页第一句。',
    'Second page two sentence.': '第二页第二句。',
  };

  const { sandbox, content, btnBilingual, translateCalls, pdfPagesCalls, audioInstances } = createPdfFlowHarness({
    pages,
    translateMap,
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\papers\\flow.pdf');
  const frames = content.querySelector('#pdf-frames');
  const flowRoot = content.querySelector('#pdf-flow');
  const flowToggle = content.querySelector('#pdf-flow-toggle');
  assert.ok(frames && flowRoot && flowToggle);
  assert.equal(frames.hidden, false);
  assert.equal(flowRoot.hidden, true);
  assert.equal(pdfPagesCalls.length, 0);

  // 1. 切换到流式阅读
  flowToggle.click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(frames.hidden, true);
  assert.equal(flowRoot.hidden, false);
  assert.equal(flowToggle.textContent, '原版 PDF');
  assert.equal(pdfPagesCalls.length, 1);

  const pageEls = content.querySelectorAll('.pdf-flow-page');
  assert.equal(pageEls.length, 2);

  // 2. 逐段翻译：只翻译第 1 页第 1 段，第 1 页第 2 段与第 2 页不触发翻译
  const p1Blk0Btn = pageEls[0].querySelectorAll('.pdf-block-trans-btn')[0];
  p1Blk0Btn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 1);
  assert.deepStrictEqual(Array.from(translateCalls[0]), ['Introduction to Data']);
  const p1Blk0Zh = pageEls[0].querySelectorAll('.pdf-flow-block')[0].querySelector('.pdf-flow-zh');
  assert.ok(p1Blk0Zh && p1Blk0Zh.textContent === '数据导论');
  assert.equal(p1Blk0Zh.querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(pageEls[0].querySelector('.pdf-page-status').textContent, '已译 1/2 段');
  assert.equal(pageEls[1].querySelector('.pdf-page-status').textContent, '共 1 段');

  // 点击译文朗读按钮
  p1Blk0Zh.querySelector(':scope > .tts-block-btn').click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(p1Blk0Zh.classList.contains('tts-current'), true);
  const u0 = new URL(audioInstances[0].src);
  assert.equal(u0.searchParams.get('text'), '数据导论');
  assert.equal(u0.searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  sandbox.__reader.tts.stop();

  // 3. 逐页翻译：只翻译第 1 页剩余未译段落，第 2 页仍未翻译
  pageEls[0].querySelector('.pdf-page-trans-btn').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 2);
  assert.deepStrictEqual(Array.from(translateCalls[1]), ['Data drives modern machine learning systems effectively.']);
  assert.equal(pageEls[0].querySelector('.pdf-page-status').textContent, '已译 2/2 段');
  assert.equal(pageEls[0].querySelector('.pdf-page-trans-btn').textContent, '已译本页');
  assert.equal(pageEls[1].querySelector('.pdf-page-status').textContent, '共 1 段');

  // 4. 切换为「逐句」粒度，逐段翻译第 2 页多句段落
  content.querySelector('.pdf-flow-gran button[data-gran="sent"]').click();
  pageEls[1].querySelector('.pdf-block-trans-btn').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(translateCalls.length, 3);
  assert.deepStrictEqual(Array.from(translateCalls[2]), ['First page two sentence.', 'Second page two sentence.']);
  const p2ZhLines = pageEls[1].querySelectorAll('.bi-zh');
  assert.equal(p2ZhLines.length, 2);
  assert.equal(p2ZhLines[0].querySelectorAll(':scope > .tts-block-btn').length, 1);
  assert.equal(p2ZhLines[1].querySelectorAll(':scope > .tts-block-btn').length, 1);

  // 5. 顶部 #btn-bilingual 切到「仅译文」并触发全文朗读
  btnBilingual.click();
  assert.equal(flowRoot.classList.contains('flow-mode-zh'), true);
  assert.equal(btnBilingual.textContent, '仅译文');

  const beforeStart = audioInstances.length;
  await sandbox.__reader.tts.start();
  const segs = sandbox.__reader.tts.state.segments;
  assert.deepStrictEqual(
    Array.from(segs.map((s) => s.text)),
    ['数据导论', '数据有效驱动现代机器学习系统。', '第二页第一句。', '第二页第二句。']
  );
  assert.equal(new URL(audioInstances[beforeStart].src).searchParams.get('voice'), 'zh-CN-XiaoxiaoNeural');
  sandbox.__reader.tts.stop();

  // 6. 切回原版 PDF 并验证原有缩放仍可用
  flowToggle.click();
  assert.equal(frames.hidden, false);
  assert.equal(flowRoot.hidden, true);
  assert.equal(flowToggle.textContent, '流式阅读');
  assert.equal(btnBilingual.textContent, '双语');
  sandbox.__reader.stepPdfZoom(1);
  assert.ok(content.querySelector('.pdf-frame.active').src.includes('#zoom=115'));
});

test('FolioPdfLayout reconstructs real sample PDF pages via pdfjs-dist without pdf2zh', async () => {
  const samplePdf = path.join(ROOT_DIR, '02-The-Unreasonable-Effectiveness-of-Data.pdf');
  assert.ok(fs.existsSync(samplePdf), 'sample PDF must exist for local pdf.js test');

  const pdfjs = await import('../node_modules/pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(samplePdf));
  const task = pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 });
  const doc = await task.promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      pages.push(pdfLayout.extractPageBlocks(tc.items, vp, p));
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }

  assert.equal(pages.length, 5, 'sample PDF should have 5 pages');
  for (let i = 0; i < pages.length; i++) {
    assert.equal(pages[i].page, i + 1);
    assert.ok(Array.isArray(pages[i].blocks) && pages[i].blocks.length > 0, `page ${i + 1} must have blocks`);
    for (const blk of pages[i].blocks) {
      assert.ok(blk.id && blk.text.trim().length > 0);
      assert.ok(blk.kind === 'heading' || blk.kind === 'paragraph');
    }
  }

  const p1Texts = pages[0].blocks.map((b) => b.text);
  const titleIdx = p1Texts.findIndex((t) => t.includes('The Unreasonable Effectiveness of Data'));
  const wignerIdx = p1Texts.findIndex((t) => t.includes('Eugene Wigner'));
  const webScaleIdx = p1Texts.findIndex((t) => t.includes('Learning from Text at Web Scale'));
  assert.ok(titleIdx >= 0, 'page 1 must contain paper title');
  assert.equal(pages[0].blocks[titleIdx].kind, 'heading');
  assert.ok(wignerIdx > titleIdx, 'Eugene Wigner drop-cap paragraph must come after title');
  assert.ok(webScaleIdx > wignerIdx, 'right-column Web Scale section must come after Eugene Wigner paragraph');
  assert.equal(
    p1Texts[wignerIdx].includes('Learning from Text at Web Scale'),
    false,
    'left-column Eugene Wigner block must not merge with right-column heading'
  );
});

test('FolioPdfLayout handles CJK joining, English hyphenation, footer noise, and two-column order', () => {
  const viewport = { width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] };
  const items = [
    // 左栏：英文断词 + 第二段
    { str: 'First column discusses compu-', width: 180, height: 10, transform: [10, 0, 0, 10, 50, 700], fontName: 'f1' },
    { str: 'ting in modern systems.', width: 150, height: 10, transform: [10, 0, 0, 10, 50, 686], fontName: 'f1' },
    // 右栏：中文无空格拼接
    { str: '右栏第一行中文', width: 90, height: 10, transform: [10, 0, 0, 10, 340, 700], fontName: 'f2' },
    { str: '接续第二行内容。', width: 90, height: 10, transform: [10, 0, 0, 10, 340, 686], fontName: 'f2' },
    // 底部纯页码噪声（cy < 3% 或 > 97%）
    { str: '9', width: 6, height: 8, transform: [8, 0, 0, 8, 297, 12], fontName: 'f1' },
  ];

  const res = pdfLayout.extractPageBlocks(items, viewport, 2);
  assert.equal(res.page, 2);
  assert.equal(res.blocks.length, 2, 'footer page number should be dropped and 2 columns preserved');
  assert.equal(res.blocks[0].text, 'First column discusses computing in modern systems.');
  assert.equal(res.blocks[1].text, '右栏第一行中文接续第二行内容。');
});

test('PDF flow reader and PDF TTS work locally via pdf.js when backend pdf2zh returns 409', async () => {
  const mockPdfjsLib = {
    GlobalWorkerOptions: { workerSrc: '' },
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
          getTextContent: async () => ({
            items: [
              { str: 'Local PDF Heading', width: 160, height: 18, transform: [18, 0, 0, 18, 60, 720], fontName: 'f1' },
              { str: 'Local extraction works without python engine.', width: 240, height: 10, transform: [10, 0, 0, 10, 60, 690], fontName: 'f2' },
            ],
          }),
          cleanup() {},
        }),
        async cleanup() {},
      }),
      async destroy() {},
    }),
  };

  const { sandbox, content, translateCalls, pdfPagesCalls, pdfTextCalls } = createPdfFlowHarness({
    withPdfLayout: true,
    pdfjsLib: mockPdfjsLib,
    failBackendPdfExtract: true,
    translateMap: {
      'Local PDF Heading': '本地 PDF 标题',
      'Local extraction works without python engine.': '无需 Python 引擎即可完成本地抽取。',
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await sandbox.__reader.openFile('D:\\papers\\local_only.pdf');
  const flowToggle = content.querySelector('#pdf-flow-toggle');
  flowToggle.click();
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(pdfPagesCalls.length, 0, 'must not call /api/pdf-pages when local pdf.js succeeds');
  assert.ok(
    mockPdfjsLib.GlobalWorkerOptions.workerSrc.endsWith('/vendor/pdf.worker.min.mjs'),
    'must configure local workerSrc'
  );
  const pageEls = content.querySelectorAll('.pdf-flow-page');
  assert.equal(pageEls.length, 1);

  pageEls[0].querySelector('.pdf-page-trans-btn').click();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(translateCalls.length, 1);
  assert.deepStrictEqual(Array.from(translateCalls[0]), [
    'Local PDF Heading',
    'Local extraction works without python engine.',
  ]);

  // 切回原版 PDF 视图并触发 PDF 全文朗读，也不应调用 /api/pdf-text
  flowToggle.click();
  await sandbox.__reader.tts.start();
  assert.equal(pdfTextCalls.length, 0, 'must not call /api/pdf-text when local pdfPagesCache/pdf.js succeeds');
  assert.ok(sandbox.__reader.tts.state.segments.length >= 2);
  sandbox.__reader.tts.stop();
});

const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const TRANSLATOR_MOD_PATH = require.resolve('../src/translator');

function makePdfFakeChild() {
  const child = new EventEmitter();
  child.pid = 80000 + Math.floor(Math.random() * 9000);
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

async function withIsolatedPdfTranslator(opts, fn) {
  const o = opts || {};
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pdf-unit-'));
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });

  const prevEnv = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
  };
  process.env.LOCALAPPDATA = localAppData;
  process.env.APPDATA = appData;
  process.env.USERPROFILE = userProfile;
  process.env.HOME = userProfile;
  process.env.PATH = pathDir;

  const origExecFileSync = cp.execFileSync;
  const origExecFile = cp.execFile;
  const origSpawn = cp.spawn;

  cp.execFileSync = function (file) {
    if (String(file).toLowerCase().includes('where')) {
      const err = new Error('not found');
      err.status = 1;
      throw err;
    }
    return origExecFileSync.apply(this, arguments);
  };

  const execFileCalls = [];
  if (typeof o.onExecFile === 'function') {
    cp.execFile = function (file, args, execOpts, cb) {
      execFileCalls.push({ file, args: Array.isArray(args) ? args.slice() : [] });
      return o.onExecFile(file, args, execOpts, cb);
    };
  }

  const spawnCalls = [];
  if (typeof o.onSpawn === 'function') {
    cp.spawn = function (cmd, args, spawnOpts) {
      const cmdLower = String(cmd).toLowerCase();
      if (cmdLower.includes('taskkill')) {
        const tk = makePdfFakeChild();
        process.nextTick(() => {
          tk.exitCode = 0;
          tk.emit('close', 0);
        });
        return tk;
      }
      spawnCalls.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: spawnOpts });
      return o.onSpawn(cmd, args || [], spawnOpts, { tmpRoot, makePdfFakeChild });
    };
  }

  if (o.preConfig) {
    const cfgDir = path.join(localAppData, 'folioprism');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify(o.preConfig(tmpRoot)), 'utf8');
  }

  delete require.cache[TRANSLATOR_MOD_PATH];
  const isolatedTranslator = require(TRANSLATOR_MOD_PATH);

  try {
    await fn({
      translator: isolatedTranslator,
      tmpRoot,
      appData,
      localAppData,
      execFileCalls,
      spawnCalls,
      makePdfFakeChild,
    });
  } finally {
    try {
      isolatedTranslator.killAllChildren();
    } catch (_) {}
    cp.spawn = origSpawn;
    cp.execFile = origExecFile;
    cp.execFileSync = origExecFileSync;
    delete require.cache[TRANSLATOR_MOD_PATH];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  }
}

test('R2.2c & R1-C1: extractPdfText, extractPdfPages, and engineInfo resolve custom pdf2zhPath sibling python', async () => {
  await withIsolatedPdfTranslator({}, async ({ translator: iso }) => {
    assert.ok(
      iso.status().engine.hint.includes('安装 / 修复 PDF 引擎'),
      'stale engineInfo hint must reference 安装 / 修复 PDF 引擎'
    );
  });

  let expectedExe = '';
  let expectedPy = '';
  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'custom-pdf2zh');
        fs.mkdirSync(customDir, { recursive: true });
        const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
        const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
        expectedExe = path.join(customDir, exeName);
        expectedPy = path.join(customDir, pyName);
        fs.writeFileSync(expectedExe, 'stub-exe', 'utf8');
        fs.writeFileSync(expectedPy, 'stub-py', 'utf8');
        return { pdf: { pdf2zhPath: expectedExe } };
      },
      onExecFile: (_file, args, _opts, cb) => {
        const script = String((args && args[1]) || '');
        if (script.includes('_extract_pages')) {
          cb(null, JSON.stringify([{ page: 1, blocks: [{ id: 'p1-b0', kind: 'paragraph', text: 'Custom py page' }] }]), '');
        } else {
          cb(null, JSON.stringify(['Custom py text']), '');
        }
      },
    },
    async ({ translator: iso, execFileCalls }) => {
      assert.equal(iso.findPdf2zhPython(), expectedPy);
      assert.equal(iso.status().engine.toolPython, expectedPy);

      const texts = await iso.extractPdfText('dummy.pdf');
      assert.deepEqual(texts, ['Custom py text']);
      const pages = await iso.extractPdfPages('dummy.pdf');
      assert.equal(pages.length, 1);
      assert.equal(pages[0].blocks[0].text, 'Custom py page');
      assert.equal(execFileCalls.length, 2);
      assert.equal(execFileCalls[0].file, expectedPy);
      assert.equal(execFileCalls[1].file, expectedPy);
    }
  );
});

function findSystemPython() {
  const candidates = process.platform === 'win32'
    ? [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python', 'python3']
    : [translator.findPdf2zhPython(), translator.findEdgeTtsPython(), 'python3', 'python'];
  for (const cand of candidates) {
    if (!cand) continue;
    const probe = cp.spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (!probe.error && probe.status === 0) return cand;
  }
  return '';
}

test('R2.2a: PDF2ZH_WRAPPER_SCRIPT isolates missing/incompatible pdf2zh and tags Bing auth failures', (t) => {
  const py = findSystemPython();
  if (!py) {
    t.skip('python3/python not installed on host');
    return;
  }
  const runPy = (driverCode) =>
    cp.spawnSync(py, ['-c', driverCode], {
      input: translator.PDF2ZH_WRAPPER_SCRIPT,
      encoding: 'utf8',
      windowsHide: true,
      env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
    });

  // 1) Missing pdf2zh import in __main__ -> emits [FolioPrism][wrapper-failed] and exits non-zero
  const resImportFail = runPy(
    [
      'import sys',
      'sys.modules["pdf2zh"] = None',
      'sys.modules["pdf2zh.translator"] = None',
      'sys.modules["pdf2zh.pdf2zh"] = None',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.notEqual(resImportFail.status, 0);
  assert.ok(
    resImportFail.stderr.includes('[FolioPrism][wrapper-failed]'),
    'missing pdf2zh must emit [FolioPrism][wrapper-failed], got: ' + resImportFail.stderr
  );

  // 2) Incompatible BingTranslator API -> skips patch cleanly and runs unpatched _pdf2zh_main
  const resIncompat = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'pt.BingTranslator = object()',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    print("NATIVE_MAIN_RAN")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resIncompat.status, 0, resIncompat.stderr);
  assert.ok(resIncompat.stderr.includes('[FolioPrism][wrapper-patch-skipped]'));
  assert.ok(resIncompat.stdout.includes('NATIVE_MAIN_RAN'));

  // 3) Bing auth parse failure emits [FolioPrism][bing-auth-failed]
  const resBingAuth = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
      '        self.endpoint = "https://www.bing.com/translator"',
      '        self.headers = {"User-Agent": "test"}',
      '        self.lang_in = lang_in',
      '        self.lang_out = lang_out',
      '    def add_cache_impact_parameters(self, k, v): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    tr = pt.BingTranslator("en", "zh", "bing")',
      '    tr.do_translate("Hello world")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'req = types.ModuleType("requests")',
      'class FakeResp:',
      '    url = "https://www.bing.com/translator"',
      '    text = "<html>blocked</html>"',
      '    def raise_for_status(self): pass',
      'class FakeSess:',
      '    cookies = type("C", (), {"get_dict": lambda self: {}})()',
      '    def get(self, *a, **k): return FakeResp()',
      'req.Session = FakeSess',
      'sys.modules["requests"] = req',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.notEqual(resBingAuth.status, 0);
  assert.ok(
    resBingAuth.stderr.includes('[FolioPrism][bing-auth-failed]'),
    'Bing auth parse error must emit [FolioPrism][bing-auth-failed], got: ' + resBingAuth.stderr
  );
  assert.ok(
    !resBingAuth.stderr.includes('[FolioPrism][wrapper-failed]'),
    'Bing auth parse error must NOT emit [FolioPrism][wrapper-failed], got: ' + resBingAuth.stderr
  );

  // 4) Happy path: full mocked Bing auth + chunked translation succeeds cleanly
  const resHappy = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
      '        self.endpoint = "https://www.bing.com/translator"',
      '        self.headers = {"User-Agent": "test"}',
      '        self.lang_in = lang_in',
      '        self.lang_out = lang_out',
      '    def add_cache_impact_parameters(self, k, v): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    tr = pt.BingTranslator("en", "zh", "bing")',
      '    print("TR=" + tr.do_translate("Hello world."))',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'req = types.ModuleType("requests")',
      'class FakeGetResp:',
      '    url = "https://www.bing.com/translator"',
      '    text = \'"ig":"IG1" data-iid="translator.1" params_AbusePreventionHelper = [123,"TOK",1];\'',
      '    def raise_for_status(self): pass',
      'class FakePostResp:',
      '    def raise_for_status(self): pass',
      '    def json(self): return [{"translations": [{"text": "你好世界。"}]}]',
      'class FakeSess:',
      '    cookies = type("C", (), {"get_dict": lambda self: {"MUID": "1"}, "update": lambda self, d: None})()',
      '    def get(self, *a, **k): return FakeGetResp()',
      '    def post(self, *a, **k): return FakePostResp()',
      'req.Session = FakeSess',
      'sys.modules["requests"] = req',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resHappy.status, 0, resHappy.stderr);
  assert.ok(resHappy.stdout.includes('TR=你好世界。'));

  // 5) Missing requests library -> skips patch cleanly and runs unpatched _pdf2zh_main without bing-auth-failed
  const resMissingReq = runPy(
    [
      'import sys, types',
      'pkg = types.ModuleType("pdf2zh")',
      'pt = types.ModuleType("pdf2zh.translator")',
      'class FakeBing:',
      '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw): pass',
      '    def do_translate(self, text): return "orig"',
      'pt.BingTranslator = FakeBing',
      'pm = types.ModuleType("pdf2zh.pdf2zh")',
      'def _fake_main():',
      '    print("NATIVE_MAIN_RAN")',
      '    return 0',
      'pm.main = _fake_main',
      'sys.modules["pdf2zh"] = pkg',
      'sys.modules["pdf2zh.translator"] = pt',
      'sys.modules["pdf2zh.pdf2zh"] = pm',
      'sys.modules["requests"] = None',
      'code = sys.stdin.read()',
      'ns = {"__name__": "__main__", "__file__": "wrapper.py"}',
      'exec(compile(code, "wrapper.py", "exec"), ns)',
    ].join('\n')
  );
  assert.equal(resMissingReq.status, 0, resMissingReq.stderr);
  assert.ok(resMissingReq.stderr.includes('[FolioPrism][wrapper-patch-skipped]'));
  assert.ok(!resMissingReq.stderr.includes('[FolioPrism][bing-auth-failed]'));
  assert.ok(resMissingReq.stdout.includes('NATIVE_MAIN_RAN'));
});

test('R2.2a: real wrapper Bing-auth stderr (and dual-tag defense) routes directly to -s google without wasting bing-native retry', async (t) => {
  const py = findSystemPython();
  if (!py) {
    t.skip('python3/python not installed on host');
    return;
  }
  const driver = [
    'import sys, types',
    'pkg = types.ModuleType("pdf2zh")',
    'pt = types.ModuleType("pdf2zh.translator")',
    'class FakeBing:',
    '    def __init__(self, lang_in, lang_out, model, ignore_cache=False, **kw):',
    '        self.endpoint = "https://www.bing.com/translator"',
    '        self.headers = {"User-Agent": "test"}',
    '        self.lang_in = lang_in',
    '        self.lang_out = lang_out',
    '    def add_cache_impact_parameters(self, k, v): pass',
    '    def do_translate(self, text): return "orig"',
    'pt.BingTranslator = FakeBing',
    'pm = types.ModuleType("pdf2zh.pdf2zh")',
    'def _fake_main():',
    '    tr = pt.BingTranslator("en", "zh", "bing")',
    '    tr.do_translate("Hello world")',
    '    return 0',
    'pm.main = _fake_main',
    'sys.modules["pdf2zh"] = pkg',
    'sys.modules["pdf2zh.translator"] = pt',
    'sys.modules["pdf2zh.pdf2zh"] = pm',
    'req = types.ModuleType("requests")',
    'class FakeResp:',
    '    url = "https://www.bing.com/translator"',
    '    text = "<html>blocked</html>"',
    '    def raise_for_status(self): pass',
    'class FakeSess:',
    '    cookies = type("C", (), {"get_dict": lambda self: {}})()',
    '    def get(self, *a, **k): return FakeResp()',
    'req.Session = FakeSess',
    'sys.modules["requests"] = req',
    'exec(compile(sys.stdin.read(), "wrapper.py", "exec"), {"__name__": "__main__", "__file__": "wrapper.py"})',
  ].join('\n');
  const realWrapRes = cp.spawnSync(py, ['-c', driver], {
    input: translator.PDF2ZH_WRAPPER_SCRIPT,
    encoding: 'utf8',
    windowsHide: true,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  assert.notEqual(realWrapRes.status, 0);
  assert.ok(realWrapRes.stderr.includes('[FolioPrism][bing-auth-failed]'));
  assert.ok(!realWrapRes.stderr.includes('[FolioPrism][wrapper-failed]'));

  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  for (const stderrSample of [
    realWrapRes.stderr,
    '[FolioPrism][bing-auth-failed] Bing auth parse failed\n[FolioPrism][wrapper-failed] [FolioPrism][bing-auth-failed] Bing auth parse failed\n',
  ]) {
    await withIsolatedPdfTranslator(
      {
        preConfig: (tmpRoot) => {
          const customDir = path.join(tmpRoot, 'tools-bing-direct');
          fs.mkdirSync(customDir, { recursive: true });
          const exePath = path.join(customDir, exeName);
          const pyPath = path.join(customDir, pyName);
          fs.writeFileSync(exePath, 'stub', 'utf8');
          fs.writeFileSync(pyPath, 'stub', 'utf8');
          return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
        },
        onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
        onSpawn: (_cmd, args, spawnOpts, ctx) => {
          const ch = ctx.makePdfFakeChild();
          process.nextTick(() => {
            if (args.includes('-c')) {
              ch.stderr.write(stderrSample);
              ch.exitCode = 1;
              ch.emit('close', 1);
              return;
            }
            const sIdx = args.indexOf('-s');
            if (sIdx >= 0 && args[sIdx + 1] === 'google') {
              fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
              ch.exitCode = 0;
              ch.emit('close', 0);
              return;
            }
            ch.exitCode = 1;
            ch.emit('close', 1);
          });
          return ch;
        },
      },
      async ({ translator: iso, tmpRoot, spawnCalls }) => {
        const exePath = path.join(tmpRoot, 'tools-bing-direct', exeName);
        const pdfFile = path.join(tmpRoot, 'paper.pdf');
        fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

        const started = await iso.startPdfTranslate(pdfFile, { force: true });
        const res = await pollPdfTranslateDone(iso, started.job.id);

        assert.equal(spawnCalls.length, 2);
        assert.equal(spawnCalls[1].cmd, exePath);
        const sIdx = spawnCalls[1].args.indexOf('-s');
        assert.equal(spawnCalls[1].args[sIdx + 1], 'google');
        assert.equal(res.job.status, 'done');
        assert.equal(res.job.meta.fallbackService, 'google');
        assert.equal(res.job.meta.wrapperFallback, undefined);
      }
    );
  }
});

async function pollPdfTranslateDone(iso, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = iso.getJob(jobId);
    if (job && job.status !== 'running') {
      const output = job.meta && job.meta.key ? iso.outputUrls(job.meta.key) : null;
      return { job, output };
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for PDF job ' + jobId);
}

test('R2.2a: startPdfTranslate falls back from wrapper failure to native exe and from Bing auth failure to -s google without breaking other features', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
  const mkToolsConfig = (dirName) => (tmpRoot) => {
    const customDir = path.join(tmpRoot, dirName);
    fs.mkdirSync(customDir, { recursive: true });
    const exePath = path.join(customDir, exeName);
    const pyPath = path.join(customDir, pyName);
    fs.writeFileSync(exePath, 'stub', 'utf8');
    fs.writeFileSync(pyPath, 'stub', 'utf8');
    return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
  };

  // Case 1: Wrapper failure -> native exe fallback
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools1'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][wrapper-failed] BingTranslator missing\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
          ch.exitCode = 0;
          ch.emit('close', 0);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools1', exeName);
      const pyPath = path.join(tmpRoot, 'tools1', pyName);
      const pdfFile = path.join(tmpRoot, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].cmd, pyPath);
      assert.equal(spawnCalls[1].cmd, exePath);
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.wrapperFallback, true);
      assert.ok(res.output && res.output.dual);
      assert.ok(res.job.log.some((l) => l.includes('已回退原生 pdf2zh 执行')));
    }
  );

  // Case 2: Bing auth failure -> -s google fallback
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools2'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][bing-auth-failed] Bing auth parse failed\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          const sIdx = args.indexOf('-s');
          if (sIdx >= 0 && args[sIdx + 1] === 'google') {
            fs.writeFileSync(path.join(spawnOpts.cwd, 'paper2-dual.pdf'), '%PDF-1.4\n', 'utf8');
            ch.exitCode = 0;
            ch.emit('close', 0);
            return;
          }
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools2', exeName);
      const pdfFile = path.join(tmpRoot, 'paper2.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[1].cmd, exePath);
      const sIdx = spawnCalls[1].args.indexOf('-s');
      assert.equal(spawnCalls[1].args[sIdx + 1], 'google');
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.fallbackService, 'google');
      assert.ok(res.output && res.output.dual);
    }
  );

  // Case 3: Both Bing and Google fallback fail -> structured actionable error + cancel stops retries
  let activeChild = null;
  let phase = 'fail-both';
  await withIsolatedPdfTranslator(
    {
      preConfig: mkToolsConfig('tools3'),
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English sample paper content']), ''),
      onSpawn: (_cmd, args, _spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        activeChild = ch;
        if (phase === 'fail-both') {
          process.nextTick(() => {
            ch.stderr.write(args.includes('-c') ? '[FolioPrism][bing-auth-failed] 403\n' : 'google blocked\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
          });
        }
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const pdfFile = path.join(tmpRoot, 'paper3.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);
      assert.equal(res.job.status, 'error');
      assert.ok(res.job.error.includes('Google'));
      assert.ok(res.job.error.includes('OpenAI'));
      assert.ok(res.job.error.includes('不受影响'));

      // Verify other features/functions remain isolated & working
      assert.equal(iso.currentPdfJob(pdfFile).job, null, 'activePdfJob must be cleared after failure');
      const langCheck = iso.validatePdfLanguages('auto', 'en', 'zh-CN');
      assert.equal(langCheck.ok, true);
      const det = await iso.detectLanguage('This is an English paragraph for testing.', { localOnly: true });
      assert.equal(det.lang, 'en');

      // Verify cancel prevents fallback spawn
      phase = 'cancel-test';
      const callsBefore = spawnCalls.length;
      const started2 = await iso.startPdfTranslate(pdfFile, { force: true });
      iso.cancelPdfJob(started2.job.id);
      activeChild.stderr.write('[FolioPrism][bing-auth-failed] terminated\n');
      activeChild.exitCode = 1;
      activeChild.emit('close', 1);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(spawnCalls.length - callsBefore, 1, 'cancelled job must not trigger fallback spawn');
    }
  );
});

test('R2.2a: wrapper failure on path containing 403 falls back to bing-native first, not -s google', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'tools-403');
        fs.mkdirSync(customDir, { recursive: true });
        const exePath = path.join(customDir, exeName);
        const pyPath = path.join(customDir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return { service: 'bing', pdf: { pdf2zhPath: exePath, service: 'bing' } };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][wrapper-failed] import error\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          const sIdx = args.indexOf('-s');
          if (sIdx >= 0 && args[sIdx + 1] === 'bing') {
            fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
            ch.exitCode = 0;
            ch.emit('close', 0);
            return;
          }
          ch.exitCode = 1;
          ch.emit('close', 1);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools-403', exeName);
      const pyPath = path.join(tmpRoot, 'tools-403', pyName);
      const subDir = path.join(tmpRoot, 'report 403');
      fs.mkdirSync(subDir, { recursive: true });
      const pdfFile = path.join(subDir, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[0].cmd, pyPath);
      assert.equal(spawnCalls[1].cmd, exePath);
      const sIdx = spawnCalls[1].args.indexOf('-s');
      assert.equal(spawnCalls[1].args[sIdx + 1], 'bing', 'must fall back to bing-native before google');
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.wrapperFallback, true);
      assert.equal(res.job.meta.fallbackService, undefined);
      assert.ok(res.output && res.output.dual);
    }
  );
});

test('R2.2a: buildGoogleFallbackArgs strips duplicate -s/--service flags from extraArgs and appends -s google', async () => {
  const exeName = process.platform === 'win32' ? 'pdf2zh.exe' : 'pdf2zh';
  const pyName = process.platform === 'win32' ? 'python.exe' : 'python';

  await withIsolatedPdfTranslator(
    {
      preConfig: (tmpRoot) => {
        const customDir = path.join(tmpRoot, 'tools-extra');
        fs.mkdirSync(customDir, { recursive: true });
        const exePath = path.join(customDir, exeName);
        const pyPath = path.join(customDir, pyName);
        fs.writeFileSync(exePath, 'stub', 'utf8');
        fs.writeFileSync(pyPath, 'stub', 'utf8');
        return {
          service: 'bing',
          pdf: { pdf2zhPath: exePath, service: 'bing', extraArgs: '-s bing -t 2 --service=openai -s' },
        };
      },
      onExecFile: (_f, _a, _o, cb) => cb(null, JSON.stringify(['English paper content']), ''),
      onSpawn: (_cmd, args, spawnOpts, ctx) => {
        const ch = ctx.makePdfFakeChild();
        process.nextTick(() => {
          if (args.includes('-c')) {
            ch.stderr.write('[FolioPrism][bing-auth-failed] Bing auth parse failed\n');
            ch.exitCode = 1;
            ch.emit('close', 1);
            return;
          }
          fs.writeFileSync(path.join(spawnOpts.cwd, 'paper-dual.pdf'), '%PDF-1.4\n', 'utf8');
          ch.exitCode = 0;
          ch.emit('close', 0);
        });
        return ch;
      },
    },
    async ({ translator: iso, tmpRoot, spawnCalls }) => {
      const exePath = path.join(tmpRoot, 'tools-extra', exeName);
      const pdfFile = path.join(tmpRoot, 'paper.pdf');
      fs.writeFileSync(pdfFile, '%PDF-1.4\n', 'utf8');

      const started = await iso.startPdfTranslate(pdfFile, { force: true });
      const res = await pollPdfTranslateDone(iso, started.job.id);

      assert.equal(spawnCalls.length, 2);
      assert.equal(spawnCalls[1].cmd, exePath);
      const fbArgs = spawnCalls[1].args;
      assert.equal(res.job.status, 'done');
      assert.equal(res.job.meta.fallbackService, 'google');
      assert.equal(fbArgs.filter((t) => t === '-s' || t === '--service' || t.startsWith('-s=') || t.startsWith('--service=')).length, 1);
      assert.deepStrictEqual(fbArgs.slice(-2), ['-s', 'google']);
      assert.ok(fbArgs.includes('-t') && fbArgs[fbArgs.indexOf('-t') + 1] === '2', 'unrelated extraArgs (-t 2) must be preserved');
    }
  );
});

test('R1-C3a: loadPdfJs resets cached promise on transient import failure or empty module and retries cleanly', () => {
  const driver = `
    'use strict';
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const rootDir = ${JSON.stringify(ROOT_DIR)};
    const formatsCode = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'formats.js'), 'utf8');
    const layoutCode = fs.readFileSync(path.join(rootDir, 'src', 'shared', 'pdf_layout.js'), 'utf8');
    const appCode = fs.readFileSync(path.join(rootDir, 'src', 'renderer', 'app.js'), 'utf8');

    class MockEl {
      constructor(tag, id) {
        this.tagName = String(tag || 'DIV').toUpperCase();
        this.id = id || '';
        this.parentNode = null;
        this.childNodes = [];
        this._text = '';
        this._classSet = new Set();
        this.style = {};
        this.dataset = {};
        this.listeners = {};
        this.hidden = false;
        this.value = '';
        this.title = '';
        this.disabled = false;
        this.options = [];
        this.attributes = {};
        this.src = '';
        this.nodeType = 1;
        this.classList = {
          add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
          remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
          contains: (c) => this._classSet.has(c),
          toggle: (c, f) => {
            if (f === undefined) {
              if (this._classSet.has(c)) this._classSet.delete(c);
              else this._classSet.add(c);
            } else if (f) this._classSet.add(c);
            else this._classSet.delete(c);
          },
        };
      }
      get className() { return Array.from(this._classSet).join(' '); }
      set className(v) { this._classSet = new Set(String(v || '').split(/\\s+/).filter(Boolean)); }
      get children() { return this.childNodes; }
      get parentElement() { return this.parentNode; }
      get textContent() { return this.childNodes.length ? this.childNodes.map((c) => c.textContent).join('') : this._text; }
      set textContent(v) { this.childNodes = []; this._text = String(v == null ? '' : v); }
      get innerHTML() { return this._text; }
      set innerHTML(html) {
        this.childNodes = [];
        this._text = String(html || '');
        const stack = [this];
        const re = /<\\/?([A-Za-z][A-Za-z0-9]*)\\b([^>]*)>|([^<]+)/g;
        let m;
        while ((m = re.exec(this._text)) !== null) {
          const top = stack[stack.length - 1];
          if (m[3] != null) { if (!top.childNodes.length) top._text += m[3]; continue; }
          const full = m[0], tag = m[1], raw = m[2] || '';
          if (full.startsWith('</')) {
            for (let i = stack.length - 1; i >= 1; i--) if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
            continue;
          }
          const el = new MockEl(tag);
          const are = /([A-Za-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\\s>]+)))?/g;
          let am;
          while ((am = are.exec(raw)) !== null) el.setAttribute(am[1], am[2] != null ? am[2] : am[3] != null ? am[3] : am[4] != null ? am[4] : '');
          top.appendChild(el);
          if (!/\\/\\s*>$/.test(full) && !/^(br|hr|img|input)$/i.test(tag)) stack.push(el);
        }
      }
      appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = this; this.childNodes.push(c); return c; }
      remove() { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) this.parentNode.childNodes.splice(i, 1); this.parentNode = null; }
      addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
      click() { (this.listeners.click || []).forEach((fn) => fn({ type: 'click', preventDefault() {}, stopPropagation() {} })); }
      setAttribute(k, v) {
        const val = String(v);
        this.attributes[k] = val;
        if (k === 'id') this.id = val;
        else if (k === 'class') this.className = val;
        else if (k === 'src') this.src = val;
        else if (k === 'hidden') this.hidden = true;
      }
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
      closest() { return null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (root) => {
          for (const ch of root.childNodes) {
            if (sel.startsWith('#') && ch.id === sel.slice(1)) out.push(ch);
            else if (sel.startsWith('.') && ch._classSet.has(sel.slice(1))) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    }

    const rootDoc = new MockEl('HTML');
    const body = new MockEl('BODY');
    rootDoc.appendChild(body);
    const ids = {};
    for (const [tag, id] of [['ARTICLE','content'],['NAV','toc'],['SPAN','crumb'],['DIV','toast'],['DIV','progress'],['DIV','continue'],['BUTTON','btn-bilingual'],['DIV','trans-modal'],['DIV','lightbox']]) {
      ids[id] = new MockEl(tag, id);
      body.appendChild(ids[id]);
    }
    ids.lightbox.hidden = true;
    ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
      const ch = new MockEl('DIV');
      ch.className = cls;
      ids.lightbox.appendChild(ch);
    });
    ids.lightbox.appendChild(new MockEl('IMG', 'lb-img'));
    ids.progress.appendChild(new MockEl('I'));
    const fallback = new Map();
    const pdfPagesCalls = [];
    const sandbox = {
      console, setTimeout, clearTimeout, URL, Uint8Array, AbortController,
      performance: { now: () => Date.now() },
      localStorage: { _m: new Map(), getItem(k){return this._m.get(k)||null;}, setItem(k,v){this._m.set(k,String(v));}, removeItem(k){this._m.delete(k);} },
      location: { origin: 'http://127.0.0.1:7788', reload() {} },
      document: {
        readyState: 'complete',
        body,
        documentElement: { scrollHeight: 1000, clientHeight: 800, style: { setProperty() {} } },
        querySelector: (s) => rootDoc.querySelector(s) || (fallback.has(s) ? fallback.get(s) : fallback.set(s, new MockEl('DIV')).get(s)),
        querySelectorAll: (s) => rootDoc.querySelectorAll(s),
        getElementById: (id) => ids[id] || null,
        createElement: (t) => new MockEl(t),
        createTreeWalker: () => ({ nextNode: () => null }),
        addEventListener: () => {},
      },
      fetch: async (url) => {
        const u = new URL(String(url));
        const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
        if (u.pathname === '/api/config') return okJson({ defaultRoot: rootDir, defaultFile: '' });
        if (u.pathname === '/api/translate/status') return okJson({ engine: { available: false, tts: { available: false } }, config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} } });
        if (u.pathname === '/api/pdf-translate/current') return okJson({ job: null, output: null });
        if (u.pathname === '/api/raw') return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([0x25,0x50,0x44,0x46]).buffer };
        if (u.pathname === '/api/pdf-pages') {
          pdfPagesCalls.push(u.searchParams.get('path'));
          return okJson({ path: u.searchParams.get('path'), pageCount: 1, pages: [{ page: 1, blocks: [{ id: 'b0', kind: 'paragraph', text: 'Backend fallback page' }] }], lang: 'en', mtime: 1 });
        }
        return okJson({});
      },
      NodeFilter: { SHOW_TEXT: 4 },
      getSelection: () => null,
      matchMedia: () => ({ matches: false, addEventListener() {} }),
    };
    sandbox.window = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.scrollTo = () => {};
    sandbox.DOMPurify = { sanitize: (h) => h };
    sandbox.pdfjsLib = { malformed: true };

    const ctx = vm.createContext(sandbox);
    vm.runInContext(formatsCode, ctx, { filename: 'src/shared/formats.js' });
    vm.runInContext(layoutCode, ctx, { filename: 'src/shared/pdf_layout.js' });

    let importAttempts = 0;
    const workerCfg = { workerSrc: '' };
    vm.runInContext(appCode, ctx, {
      filename: 'src/renderer/app.js',
      importModuleDynamically: async (spec) => {
        assert.equal(spec, '/vendor/pdf.min.mjs');
        importAttempts++;
        if (importAttempts === 1) throw new Error('transient network/import glitch');
        if (importAttempts === 2) {
          const emptyMod = new vm.SyntheticModule([], function () {}, { context: ctx });
          await emptyMod.link(() => {});
          await emptyMod.evaluate();
          return emptyMod;
        }
        if (importAttempts === 3) {
          const badDefaultMod = new vm.SyntheticModule(['default'], function () {
            this.setExport('default', {});
          }, { context: ctx });
          await badDefaultMod.link(() => {});
          await badDefaultMod.evaluate();
          return badDefaultMod;
        }
        const okMod = new vm.SyntheticModule(['GlobalWorkerOptions', 'getDocument'], function () {
          this.setExport('GlobalWorkerOptions', workerCfg);
          this.setExport('getDocument', () => ({
            promise: Promise.resolve({
              numPages: 1,
              getPage: async () => ({
                getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] }),
                getTextContent: async () => ({
                  items: [{ str: 'Recovered local PDF text.', width: 160, height: 12, transform: [12, 0, 0, 12, 60, 700], fontName: 'f1' }],
                }),
                cleanup() {},
              }),
              async cleanup() {},
            }),
            async destroy() {},
          }));
        }, { context: ctx });
        await okMod.link(() => {});
        await okMod.evaluate();
        return okMod;
      },
    });

    (async () => {
      await new Promise((r) => setTimeout(r, 20));

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry1.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 1);
      assert.equal(pdfPagesCalls.length, 1);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry2.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 2);
      assert.equal(pdfPagesCalls.length, 2);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry3.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(importAttempts, 3);
      assert.equal(pdfPagesCalls.length, 3);

      await sandbox.__reader.openFile('D:\\\\papers\\\\retry4.pdf');
      ids.content.querySelector('#pdf-flow-toggle').click();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(importAttempts, 4, 'loadPdfJs must retry after previous failed/empty/invalid-shape attempts');
      assert.equal(pdfPagesCalls.length, 3, 'recovered local pdf.js must not call /api/pdf-pages');
      assert.ok(workerCfg.workerSrc.endsWith('/vendor/pdf.worker.min.mjs'));
      assert.ok(ids.content.textContent.includes('Recovered local PDF text.'));
    })().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  `;

  const res = cp.spawnSync(process.execPath, ['--experimental-vm-modules', '-e', driver], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
});
