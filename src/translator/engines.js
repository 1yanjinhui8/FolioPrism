'use strict';

/**
 * 文本翻译引擎（Bing / Google / OpenAI 兼容）、文本缓存、有道查词与语言检测
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const { requestRetry, requestFull, mapLimit } = require('./http');

const BING_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

function splitLong(text, max) {
  const limit = max || 1800;
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = -1;
    const window = rest.slice(0, limit);
    const m = /[.!?。！？؟۔।॥]\s|[.!?。！？؟۔।॥]$/g;
    let last = null;
    let mm;
    while ((mm = m.exec(window)) !== null) last = mm;
    if (last) cut = last.index + 1;
    else cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

function googleEndpoints(text, target) {
  const q = encodeURIComponent(text);
  const tl = encodeURIComponent(target);
  return [
    {
      url: 'https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=' + tl + '&dt=t&q=' + q,
      kind: 'single',
    },
    {
      url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + tl + '&dt=t&q=' + q,
      kind: 'single',
    },
    {
      url: 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=' + tl + '&q=' + q,
      kind: 'flat',
    },
  ];
}

function parseGoogleBody(body, kind) {
  const data = JSON.parse(body);
  if (kind === 'flat') {
    // clients5: ["译文"]、[["大家早上好","en"]] 或 [["句子1","句子2"]]
    if (Array.isArray(data)) {
      if (data.every((x) => typeof x === 'string')) return data.join('');
      const LANG_CODE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
      if (data.length === 1 && Array.isArray(data[0]) && data[0].every((x) => typeof x === 'string')) {
        const seg = data[0];
        if (seg.length === 2 && LANG_CODE.test(seg[1])) return seg[0];
        return seg.join('');
      }
      if (Array.isArray(data[0])) {
        let s = '';
        for (const row of data) {
          if (!Array.isArray(row)) continue;
          if (row.every((x) => typeof x === 'string')) {
            if (row.length === 2 && LANG_CODE.test(row[1])) s += row[0];
            else s += row.join('');
          } else if (typeof row[0] === 'string') {
            s += row[0];
          }
        }
        return s;
      }
    }
    return '';
  }
  let s = '';
  if (Array.isArray(data) && Array.isArray(data[0])) {
    for (const seg of data[0]) {
      if (seg && typeof seg[0] === 'string') s += seg[0];
    }
  }
  return s;
}

function parseJsonArray(content) {
  let s = String(content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  const arr = JSON.parse(s);
  if (!Array.isArray(arr)) throw new Error('模型没有返回数组');
  return arr.map((x) => (typeof x === 'string' ? x : String(x == null ? '' : x)));
}

const STOPWORDS = {
  en: ['the', 'and', 'of', 'to', 'is', 'in', 'that', 'for', 'with', 'as', 'on', 'this', 'are', 'be'],
  fr: ['le', 'la', 'les', 'des', 'et', 'une', 'un', 'du', 'est', 'que', 'pour', 'dans', 'avec', 'sur'],
  de: ['der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'mit', 'für', 'auf', 'den', 'dem', 'des', 'nicht'],
  es: ['el', 'la', 'los', 'las', 'y', 'una', 'un', 'es', 'que', 'para', 'con', 'en', 'por', 'del'],
  pt: ['o', 'a', 'os', 'as', 'e', 'uma', 'um', 'é', 'que', 'para', 'com', 'em', 'por', 'do', 'da'],
  it: ['il', 'la', 'i', 'le', 'e', 'una', 'un', 'è', 'che', 'per', 'con', 'in', 'di', 'del'],
  nl: ['de', 'het', 'een', 'en', 'is', 'van', 'dat', 'voor', 'met', 'op', 'niet', 'zijn'],
  pl: ['i', 'w', 'na', 'z', 'do', 'jest', 'nie', 'że', 'się', 'oraz', 'dla', 'od'],
  tr: ['ve', 'bir', 'bu', 'için', 'ile', 'da', 'de', 'olan', 'gibi', 'çok', 'daha'],
  vi: ['và', 'của', 'là', 'không', 'có', 'được', 'trong', 'cho', 'với', 'một', 'những'],
  id: ['dan', 'yang', 'untuk', 'dengan', 'adalah', 'ini', 'itu', 'dari', 'pada', 'tidak'],
};

function heuristicLang(text) {
  const s = String(text || '').toLowerCase();
  if (/[ăâđêôơư]/i.test(s)) return 'vi';
  if (/[ğışçöü]/i.test(s)) return 'tr';
  if (/[ąćęłńóśźż]/i.test(s)) return 'pl';
  if (/[äöüß]/.test(s)) return 'de';
  if (/[ãõ]/i.test(s)) return 'pt';
  if (/[ñ¿¡]/i.test(s)) return 'es';
  if (/œ/.test(s)) return 'fr';

  const words = s.match(/[a-zà-ÿ']+/g) || [];
  if (!words.length) return '';
  let best = '';
  let bestCount = 0;
  for (const lang of Object.keys(STOPWORDS)) {
    const set = new Set(STOPWORDS[lang]);
    let n = 0;
    for (const w of words) if (set.has(w)) n++;
    if (n > bestCount) {
      bestCount = n;
      best = lang;
    }
  }
  return bestCount >= 2 ? best : 'en';
}

function createEngines({ configStore }) {
  const { LANGS, baseLang, langInfo, detectScriptLang, ensureDir, APP_DIR, TEXT_CACHE_FILE } = configStore;

  /* ------------------------------------------------------------------ */
  /* 文本缓存                                                             */
  /* ------------------------------------------------------------------ */

  const textCache = new Map();
  let cacheDirty = false;
  let cacheTimer = null;

  (function loadTextCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(TEXT_CACHE_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const k of Object.keys(raw)) {
          if (typeof raw[k] === 'string') textCache.set(k, raw[k]);
        }
      }
    } catch (_) {
      /* 首次运行没有缓存 */
    }
  })();

  function cacheKey(service, target, text) {
    return crypto
      .createHash('sha1')
      .update(service + '\u0000' + target + '\u0000' + text)
      .digest('hex');
  }

  function scheduleCacheSave() {
    cacheDirty = true;
    if (cacheTimer) return;
    cacheTimer = setTimeout(() => {
      cacheTimer = null;
      if (!cacheDirty) return;
      cacheDirty = false;
      try {
        ensureDir(APP_DIR);
        const obj = {};
        let n = 0;
        // 只保留最近 4000 条，避免缓存文件无限膨胀
        const keys = Array.from(textCache.keys());
        for (const k of keys.slice(Math.max(0, keys.length - 4000))) obj[k] = textCache.get(k);
        fs.writeFileSync(TEXT_CACHE_FILE, JSON.stringify(obj), 'utf8');
        n = keys.length;
        if (n > 4000) {
          textCache.clear();
          for (const k of Object.keys(obj)) textCache.set(k, obj[k]);
        }
      } catch (_) {
        /* ignore */
      }
    }, 1500);
    if (cacheTimer.unref) cacheTimer.unref();
  }

  /* ------------------------------- Google ------------------------------- */

  // 同一套 Google 免费接口有好几个域名，任何一个被限流时换下一个。
  // translate.googleapis.com 最容易 429，translate.google.com 和 clients5 通常还能用。
  let googleHostIdx = 0;

  async function googleTranslate(text, target) {
    const chunks = splitLong(text, 1800);
    const out = [];
    for (const chunk of chunks) {
      const eps = googleEndpoints(chunk, target);
      let translated = '';
      let lastErr = null;
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[(googleHostIdx + i) % eps.length];
        try {
          const body = await requestRetry(ep.url, { timeout: 30000 }, 2);
          const s = parseGoogleBody(body, ep.kind);
          if (!s) throw new Error('Google 返回空译文');
          translated = s;
          googleHostIdx = (googleHostIdx + i + 1) % eps.length;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!translated) {
        throw lastErr || new Error('Google 翻译不可用');
      }
      out.push(translated);
    }
    return out.join('');
  }

  /* -------------------------------- Bing -------------------------------- */

  // Bing 网页翻译：先抓 translator 页面拿 IG / IID / token，再 POST ttranslatev3。
  // 不需要 Key，国内网络可用，是默认服务。
  const bing = {
    cookie: '',
    ig: '',
    iid: '',
    key: '',
    token: '',
    expires: 0,
    host: 'https://www.bing.com',
    pending: null,
  };

  async function bingAuth(force) {
    const now = Date.now();
    if (!force && bing.token && now < bing.expires) return bing;
    if (bing.pending) return bing.pending;
    bing.pending = (async () => {
      const r = await requestFull('https://www.bing.com/translator', {
        headers: {
          'User-Agent': BING_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (r.status !== 200) throw new Error('Bing 翻译页面打开失败（HTTP ' + r.status + '）');
      const cookies = (r.cookies && r.cookies.length
        ? r.cookies
        : (r.headers['set-cookie'] || []).map((c) => String(c).split(';')[0])
      ).join('; ');
      const ig =
        (r.body.match(/"ig":"(.*?)"/) || [])[1] ||
        (r.body.match(/IG:"(.*?)"/) || [])[1] ||
        '';
      const iids = r.body.match(/data-iid="translator\.[0-9]+"/g) || [];
      const iid = iids.length ? iids[iids.length - 1].slice('data-iid="'.length, -1) : '';
      const m = r.body.match(/params_AbusePreventionHelper\s*=\s*\[(.*?),"(.*?)",/);
      if (!ig || !iid || !m) throw new Error('Bing 翻译鉴权参数解析失败');
      bing.cookie = cookies;
      bing.ig = ig;
      bing.iid = iid;
      bing.key = m[1];
      bing.token = m[2];
      // 可能被重定向到 cn.bing.com；后续 POST 必须打到同一个域名
      try {
        bing.host = new URL(r.url).origin;
      } catch (_) {
        bing.host = 'https://www.bing.com';
      }
      bing.expires = now + 10 * 60 * 1000;
      return bing;
    })();
    try {
      return await bing.pending;
    } finally {
      bing.pending = null;
    }
  }

  function bingLang(target) {
    const info = langInfo(target);
    if (info) return info.bing;
    const t = String(target || 'zh-CN');
    if (/^zh/i.test(t)) return /TW|Hant/i.test(t) ? 'zh-Hant' : 'zh-Hans';
    return baseLang(t) || 'en';
  }

  function bingPostHeaders(a, form) {
    const origin = (a && a.host) || 'https://www.bing.com';
    const h = {
      'User-Agent': BING_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: origin + '/translator',
      Origin: origin,
      'Content-Length': Buffer.byteLength(form),
    };
    if (a && a.cookie) h.Cookie = a.cookie;
    return h;
  }

  async function bingTranslateOnce(text, target) {
    const a = await bingAuth(false);
    const form = new URLSearchParams({
      fromLang: 'auto-detect',
      to: bingLang(target),
      text: text,
      token: a.token,
      key: a.key,
    }).toString();
    const r = await requestFull(
      ((a && a.host) || 'https://www.bing.com') +
        '/ttranslatev3?isVertical=1&IG=' +
        encodeURIComponent(a.ig) +
        '&IID=' +
        encodeURIComponent(a.iid),
      {
        method: 'POST',
        headers: bingPostHeaders(a, form),
        body: form,
        timeout: 30000,
      }
    );
    if (r.status !== 200) throw new Error('Bing 翻译请求失败（HTTP ' + r.status + '）');
    let data;
    try {
      data = JSON.parse(r.body);
    } catch (_) {
      throw new Error('Bing 翻译返回了无法解析的内容');
    }
    const tr =
      Array.isArray(data) && data[0] && data[0].translations && data[0].translations[0]
        ? data[0].translations[0].text
        : '';
    if (!tr) throw new Error('Bing 翻译没有返回译文（可能需要刷新会话）');
    return tr;
  }

  async function bingTranslate(text, target) {
    const chunks = splitLong(text, 900);
    const out = [];
    for (const chunk of chunks) {
      let tr = '';
      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (attempt > 0) await bingAuth(true);
          tr = await bingTranslateOnce(chunk, target);
          break;
        } catch (e) {
          lastErr = e;
          bing.expires = 0;
        }
      }
      if (!tr) throw lastErr || new Error('Bing 翻译不可用');
      out.push(tr);
    }
    return out.join('');
  }

  /* ------------------------------- OpenAI ------------------------------- */

  /** 目标语言的中文名（用于提示词），未支持的语言直接用代码 */
  function targetLanguageName(target) {
    const info = langInfo(target);
    if (info) return info.name;
    const b = baseLang(target);
    return (LANGS[b] && LANGS[b].name) || b || '目标语言';
  }

  async function openaiTranslateBatch(texts, target) {
    const o = configStore.getConfig().openai;
    const keyMeta = configStore.getKeyMeta();
    if (!o.apiKey) {
      if (keyMeta.storage === 'locked') {
        throw new Error('当前 API Key 由桌面端系统加密保存，纯浏览器模式无法解密；请改用桌面端或在「翻译设置」中重新填写');
      }
      if (keyMeta.storage === 'unreadable') {
        throw new Error('已保存的加密 API Key 无法解密（可能更换了系统用户或设备），请在「翻译设置」里重新填写');
      }
      throw new Error('还没有填写 API Key，请在「翻译设置」里配置');
    }
    const base = String(o.baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
    const tname = targetLanguageName(target);
    // 以前这里写死了「简体中文」，目标语言选日语/英语时结果仍是中文
    const sys =
      '你是专业的学术论文翻译助手。把用户给出的 JSON 字符串数组逐条翻译成' + tname + '。' +
      '要求：1) 只输出 JSON 字符串数组，长度、顺序与输入完全一致；2) 不要输出任何解释或 Markdown 代码块；' +
      '3) 保留公式、变量名、代码、参考文献编号、专有名词的原文，必要时在括号里补充' + tname + '释义；' +
      '4) 译文要通顺、准确，适合学习和理解论文。';
    const body = JSON.stringify({
      model: o.model || 'deepseek-chat',
      temperature: 0.2,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: JSON.stringify(texts) },
      ],
    });
    const raw = await requestRetry(
      base + '/chat/completions',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + o.apiKey,
        },
        body,
        timeout: 120000,
      },
      2
    );
    let data;
    try {
      data = JSON.parse(raw);
    } catch (_) {
      throw new Error('翻译接口返回了无法解析的内容');
    }
    if (data && data.error) throw new Error(data.error.message || '翻译接口报错');
    const content = data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
    const arr = parseJsonArray(content);
    if (arr.length !== texts.length) {
      throw new Error('模型返回的条数不对（' + arr.length + '/' + texts.length + '）');
    }
    return arr;
  }

  /**
   * 翻译一组文本，保持顺序。
   * @param {string[]} texts
   * @param {{service?:string,target?:string}} [opts]
   * @returns {Promise<string[]>}
   */
  async function translateTexts(texts, opts) {
    const cfg = configStore.getConfig();
    const list = Array.isArray(texts) ? texts.map((t) => String(t == null ? '' : t)) : [];
    const o = opts || {};
    const wanted = o.service || cfg.service;
    const service = wanted === 'openai' || wanted === 'google' || wanted === 'bing' ? wanted : 'bing';
    const target = o.target || cfg.targetLang || 'zh-CN';
    const out = new Array(list.length);
    const pending = [];

    list.forEach((t, i) => {
      const text = t.trim();
      if (!text || !/\p{L}/u.test(text)) {
        out[i] = t;
        return;
      }
      const k = cacheKey(service, target, text);
      if (textCache.has(k)) out[i] = textCache.get(k);
      else pending.push({ i, text, k });
    });

    if (pending.length) {
      if (service === 'openai') {
        // 按字符数分组，避免一次塞太多
        const groups = [];
        let cur = [];
        let size = 0;
        for (const p of pending) {
          // 批次小一点，减少长文被 max_tokens 截断导致整批 JSON 解析失败
          if (cur.length && (cur.length >= 8 || size + p.text.length > 4000)) {
            groups.push(cur);
            cur = [];
            size = 0;
          }
          cur.push(p);
          size += p.text.length;
        }
        if (cur.length) groups.push(cur);
        for (const g of groups) {
          let arr;
          try {
            arr = await openaiTranslateBatch(g.map((p) => p.text), target);
          } catch (e) {
            if (g.length === 1) throw e;
            // 整批失败时退化成逐条，尽量不让整页翻译挂掉
            arr = [];
            for (const p of g) {
              try {
                const one = await openaiTranslateBatch([p.text], target);
                arr.push(one[0]);
              } catch (e2) {
                arr.push('');
              }
            }
          }
          g.forEach((p, j) => {
            const tr = arr[j] || '';
            out[p.i] = tr || p.text;
            if (tr) {
              textCache.set(p.k, tr);
            }
          });
        }
      } else {
        const primary = service === 'bing' ? bingTranslate : googleTranslate;
        const secondary = service === 'bing' ? googleTranslate : bingTranslate;
        let failed = 0;
        const res = await mapLimit(pending, 3, async (p) => {
          try {
            return await primary(p.text, target);
          } catch (e) {
            try {
              // 主服务被限流时自动换另一家免费接口
              return await secondary(p.text, target);
            } catch (e2) {
              return { error: e2, primary: e };
            }
          }
        });
        res.forEach((tr, j) => {
          const p = pending[j];
          if (tr && typeof tr === 'object' && tr.error) {
            // 单条失败保留原文，整体不报错（第一页就能看到内容）
            out[p.i] = p.text;
            failed++;
            return;
          }
          out[p.i] = tr || p.text;
          if (tr) textCache.set(p.k, tr);
        });
        if (failed && failed === pending.length) {
          const sample = res.find((r) => r && typeof r === 'object' && r.error);
          const pMsg = sample && sample.primary ? sample.primary.message : '';
          const sMsg = sample && sample.error ? sample.error.message : '';
          const detail = [pMsg && 'Bing: ' + pMsg, sMsg && 'Google: ' + sMsg]
            .filter(Boolean)
            .join(' / ');
          throw new Error(
            '翻译服务暂时不可用' + (detail ? '（' + detail + '）' : '（Bing / Google 都被限流了）') +
            '，请稍后重试或改用 API Key'
          );
        }
      }
      scheduleCacheSave();
    }

    return out;
  }

  /* ------------------------------------------------------------------ */
  /* 单词查询（悬停 / 选中翻译）                                           */
  /* ------------------------------------------------------------------ */

  async function youdaoLookup(word) {
    const url = 'https://dict.youdao.com/jsonapi?q=' + encodeURIComponent(word);
    const body = await requestRetry(
      url,
      {
        timeout: 8000,
        headers: { 'User-Agent': BING_UA, Accept: 'application/json,text/plain,*/*' },
      },
      2
    );
    const data = JSON.parse(body);
    const ec = data && data.ec;
    const w = ec && Array.isArray(ec.word) ? ec.word[0] : null;
    if (!w) return null;
    const phonetic = w.usphone || w.ukphone || '';
    const meanings = [];
    for (const tr of w.trs || []) {
      for (const t of tr.tr || []) {
        const items = (t.l && t.l.i) || [];
        for (const it of items) {
          if (typeof it === 'string' && it.trim()) meanings.push(it.trim());
        }
      }
    }
    if (!meanings.length) return null;
    return { phonetic: phonetic, meanings: meanings };
  }

  /**
   * 查一个单词或短语：优先有道词典（带音标和词性），失败再走翻译接口。
   * @param {string} text
   */
  async function dictLookup(text) {
    const cfg = configStore.getConfig();
    const q = String(text || '').replace(/\s+/g, ' ').trim();
    if (!q) {
      throw Object.assign(new Error('缺少查询参数 word（没有要查询的内容）'), { code: 'bad-request' });
    }
    if (q.length > 80) {
      throw Object.assign(new Error('参数 word 一次最多查询 80 个字符'), { code: 'bad-request' });
    }

    const key = 'dict|' + cfg.targetLang + '|' + q.toLowerCase();
    if (textCache.has(key)) {
      try {
        return JSON.parse(textCache.get(key));
      } catch (_) {
        /* 缓存坏了就重新查 */
      }
    }

    let result = null;
    // 有道是英汉词典：只有译文是中文时才用它，其他目标语言走翻译接口
    if (/^zh/i.test(cfg.targetLang) && /^[A-Za-z][A-Za-z'’\- ]{0,60}$/.test(q)) {
      try {
        const y = await youdaoLookup(q);
        if (y) {
          result = { word: q, phonetic: y.phonetic, meanings: y.meanings, source: 'youdao' };
        }
      } catch (_) {
        /* 词典不可用时退回翻译 */
      }
    }

    if (!result) {
      const tr = await translateTexts([q]);
      result = {
        word: q,
        phonetic: '',
        meanings: [tr[0] || q],
        source: 'translate',
      };
    }

    textCache.set(key, JSON.stringify(result));
    scheduleCacheSave();
    return result;
  }

  /* ------------------------------------------------------------------ */
  /* 语言检测                                                             */
  /* ------------------------------------------------------------------ */

  async function googleDetect(text, opts) {
    const o = opts || {};
    const q = encodeURIComponent(String(text || '').slice(0, 1200));
    const url =
      'https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=' + q;
    const timeout = Number.isFinite(o.timeout) ? o.timeout : 10000;
    const retries = Number.isFinite(o.retries) ? o.retries : 1;
    const body = await requestRetry(url, { timeout }, retries);
    const data = JSON.parse(body);
    const code = Array.isArray(data) ? data[2] : '';
    return typeof code === 'string' ? code : '';
  }

  /**
   * 判断一段文字的语言，返回 BCP-47 风格代码（zh / ja / fr …）。
   * 先看文字脚本，再用 Google 检测，最后用常见词兜底。
   */
  async function detectLanguage(text, opts) {
    const o = opts || {};
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return { lang: '', source: 'none' };

    const script = detectScriptLang(s);
    if (script) return { lang: script, source: 'script' };

    if (!o.localOnly) {
      try {
        const g = await googleDetect(s, o);
        const full = String(g || '').replace('_', '-');
        // 以前只认 LANGS 里的精确代码，Google 返回 zh-CN 时会掉到启发式并被误判成 en。
        // 现在按「精确代码 → 基础代码 → 原样保留」的顺序映射，未收录的语言也不会冒充英语。
        if (/^[a-z]{2,3}(-[A-Za-z]{2,8})?$/i.test(full)) {
          const b = baseLang(full);
          const lang = LANGS[full] ? full : LANGS[b] ? b : full;
          return { lang: lang, source: 'google' };
        }
      } catch (_) {
        /* 网络不可用时走本地判断 */
      }
    }

    return { lang: heuristicLang(s) || 'en', source: 'heuristic' };
  }

  return {
    translateTexts,
    dictLookup,
    detectLanguage,
    parseGoogleBody,
  };
}

module.exports = {
  createEngines,
  parseGoogleBody,
};
