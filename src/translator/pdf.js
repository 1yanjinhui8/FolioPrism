'use strict';

/**
 * PDF 文本/结构化抽取与 PDF 翻译（pdf2zh 调度、缓存键与三段自动回退）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const PDF_PAGES_EXTRACT_SCRIPT = fs
  .readFileSync(path.join(__dirname, 'python', 'pdf_pages_extract.py'), 'utf8')
  .replace(/\r\n/g, '\n');

const PDF2ZH_WRAPPER_SCRIPT = fs
  .readFileSync(path.join(__dirname, 'python', 'pdf2zh_wrapper.py'), 'utf8')
  .replace(/\r\n/g, '\n');

/**
 * 按命令行规则切分 pdf.extraArgs：支持单/双引号、反斜杠转义。
 * 以前用 split(/\s+/) 会把 “D:\My Papers\font.ttf” 断成三个参数。
 */
function splitArgs(raw) {
  const out = [];
  let cur = '';
  let quote = '';
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // Windows 路径里的反斜杠是普通字符，只有 \" 和 \\ 才是转义
    if (ch === '\\') {
      const next = s[i + 1];
      if (quote === '"' && (next === '"' || next === '\\')) {
        cur += next;
        i++;
        continue;
      }
      if (!quote && (next === '"' || next === "'")) {
        cur += next;
        i++;
        continue;
      }
      cur += '\\';
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function isBingPdfFailureText(text) {
  const s = String(text || '');
  return (
    s.includes('[FolioPrism][bing-auth-failed]') ||
    s.includes('[FolioPrism][bing-translate-failed]') ||
    s.includes('Bing auth parse failed') ||
    s.includes('Bing translation failed') ||
    s.includes('find_sid') ||
    /\bHTTP(?:\/\d+(?:\.\d+)?)?\s+(?:401|403|429)\b/i.test(s) ||
    /\bstatus(?:\s*[:=]|\s+)(?:401|403|429)\b/i.test(s) ||
    /HTTPError.*(?:401|403|429)/i.test(s) ||
    /\bToo Many Requests\b/i.test(s) ||
    /\b403\s+Forbidden\b/i.test(s) ||
    /\b401\s+Unauthorized\b/i.test(s) ||
    /\b429\s+Too Many Requests\b/i.test(s)
  );
}

function hasExplicitBingTag(text) {
  const s = String(text || '');
  return (
    s.includes('[FolioPrism][bing-auth-failed]') ||
    s.includes('[FolioPrism][bing-translate-failed]')
  );
}

function isWrapperFailureText(text, code, spawnErr) {
  if (spawnErr) return true;
  const s = String(text || '');
  if (hasExplicitBingTag(s)) return false;
  if (s.includes('[FolioPrism][wrapper-failed]')) return true;
  if (s.includes('[FolioPrism][wrapper-patch-skipped]') && code !== 0 && !isBingPdfFailureText(s)) {
    return true;
  }
  if (
    code !== 0 &&
    !isBingPdfFailureText(s) &&
    /(?:ImportError|ModuleNotFoundError|AttributeError|SyntaxError|NameError)/.test(s)
  ) {
    return true;
  }
  return false;
}

function buildGoogleFallbackArgs(baseArgs) {
  const src = Array.isArray(baseArgs) ? baseArgs : [];
  const nextArgs = [];
  for (let i = 0; i < src.length; i++) {
    const tok = String(src[i] || '');
    if (tok === '-s' || tok === '--service') {
      if (i + 1 < src.length) i++;
      continue;
    }
    if (tok.startsWith('-s=') || tok.startsWith('--service=')) {
      continue;
    }
    nextArgs.push(src[i]);
  }
  nextArgs.push('-s', 'google');
  return nextArgs;
}

function createPdf({ configStore, runtime, detectLanguage }) {
  const { PDF_CACHE_DIR, ensureDir, pdfLangCode, langInfo } = configStore;
  const {
    findPdf2zh,
    findPdf2zhPython,
    toolPythonPath,
    createJob,
    pushLog,
    publicJob,
    trackChild,
    killChild,
  } = runtime;

  let activePdfJob = null;

  /* ------------------------------------------------------------------ */
  /* PDF 文本与结构化页抽取                                                */
  /* ------------------------------------------------------------------ */

  /** 用 pdf2zh 自带的 PyMuPDF 抽出 PDF 每页文字，供朗读使用 */
  function extractPdfText(file) {
    return new Promise((resolve, reject) => {
      const py = findPdf2zhPython() || toolPythonPath();
      if (!py || !fs.existsSync(py)) {
        reject(Object.assign(new Error('需要先安装 PDF 引擎'), { code: 'engine-missing' }));
        return;
      }
      const script =
        'import fitz,json,sys;d=fitz.open(sys.argv[1]);' +
        'print(json.dumps([p.get_text() for p in d],ensure_ascii=False))';
      cp.execFile(
        py,
        ['-c', script, file],
        {
          encoding: 'utf8',
          maxBuffer: 40 * 1024 * 1024,
          timeout: 60000,
          windowsHide: true,
          env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
        },
        (err, stdout) => {
          if (err) {
            reject(new Error('PDF 文本读取失败：' + err.message));
            return;
          }
          try {
            const s = String(stdout || '');
            const a = s.indexOf('[');
            const b = s.lastIndexOf(']');
            if (a < 0 || b <= a) throw new Error('empty');
            resolve(JSON.parse(s.slice(a, b + 1)));
          } catch (_) {
            reject(new Error('PDF 文本解析失败'));
          }
        }
      );
    });
  }

  /** 用 pdf2zh 自带的 PyMuPDF 按页与段落抽取结构化 PDF 文本，供流式阅读逐页/逐段翻译使用 */
  function extractPdfPages(file) {
    return new Promise((resolve, reject) => {
      const py = findPdf2zhPython() || toolPythonPath();
      if (!py || !fs.existsSync(py)) {
        reject(Object.assign(new Error('需要先安装 PDF 引擎'), { code: 'engine-missing' }));
        return;
      }
      cp.execFile(
        py,
        ['-c', PDF_PAGES_EXTRACT_SCRIPT, file],
        {
          encoding: 'utf8',
          maxBuffer: 40 * 1024 * 1024,
          timeout: 60000,
          windowsHide: true,
          env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
        },
        (err, stdout) => {
          if (err) {
            reject(new Error('PDF 结构化读取失败：' + err.message));
            return;
          }
          try {
            const s = String(stdout || '');
            const a = s.indexOf('[');
            const b = s.lastIndexOf(']');
            if (a < 0 || b <= a) throw new Error('empty');
            resolve(JSON.parse(s.slice(a, b + 1)));
          } catch (_) {
            reject(new Error('PDF 结构化解析失败'));
          }
        }
      );
    });
  }

  async function detectPdfLanguage(file) {
    try {
      const pages = await extractPdfText(file);
      const text = pages.slice(0, 3).join(' ').slice(0, 4000);
      const d = await detectLanguage(text, { localOnly: true });
      return d.lang || 'en';
    } catch (_) {
      return 'en';
    }
  }

  /* ------------------------------------------------------------------ */
  /* PDF 翻译（pdf2zh）                                                   */
  /* ------------------------------------------------------------------ */

  function fileKey(file, service) {
    const cfg = configStore.getConfig();
    let st;
    try {
      st = fs.statSync(file);
    } catch (_) {
      return '';
    }
    return crypto
      .createHash('sha1')
      .update(
        [
          path.resolve(file),
          st.size,
          Math.round(st.mtimeMs),
          service,
          cfg.sourceLang,
          cfg.targetLang,
          'v2',
        ].join('|')
      )
      .digest('hex')
      .slice(0, 20);
  }

  function findOutputs(key) {
    const dir = path.join(PDF_CACHE_DIR, key);
    const out = { dual: '', mono: '', dir };
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return out;
    }
    const all = [];
    for (const f of files) {
      const full = path.join(dir, f.name);
      if (f.isFile() && /\.pdf$/i.test(f.name)) all.push(full);
      else if (f.isDirectory()) {
        try {
          for (const g of fs.readdirSync(full)) {
            if (/\.pdf$/i.test(g)) all.push(path.join(full, g));
          }
        } catch (_) {
          /* ignore */
        }
      }
    }
    for (const p of all) {
      const base = path.basename(p).toLowerCase();
      if (/-dual\.pdf$/.test(base)) out.dual = p;
      else if (/-mono\.pdf$/.test(base)) out.mono = p;
    }
    return out;
  }

  function outputUrls(key) {
    const o = findOutputs(key);
    return {
      key,
      dual: o.dual ? '/api/pdf-result?key=' + encodeURIComponent(key) + '&kind=dual' : '',
      mono: o.mono ? '/api/pdf-result?key=' + encodeURIComponent(key) + '&kind=mono' : '',
    };
  }

  function getPdfFile(key, kind) {
    const k = String(key || '');
    if (!/^[a-f0-9]{8,40}$/i.test(k)) return '';
    const o = findOutputs(k);
    return kind === 'mono' ? o.mono : o.dual;
  }

  function pdfService() {
    const cfg = configStore.getConfig();
    const s = cfg.pdf.service || cfg.service;
    if (s === 'openai') return 'openai';
    if (s === 'google') return 'google';
    return 'bing';
  }

  function cachedPdf(file) {
    const service = pdfService();
    const key = fileKey(file, service);
    if (!key) return null;
    const urls = outputUrls(key);
    if (!urls.dual && !urls.mono) return null;
    return urls;
  }

  /**
   * 某个 PDF 当前的翻译状态：正在跑的任务或已有缓存。
   * 页面刷新后用它把轮询接回来，而不是只知道“有任务在忙”。
   */
  function currentPdfJob(file) {
    const key = fileKey(String(file || ''), pdfService());
    if (!key) return { job: null, output: null };
    if (activePdfJob && activePdfJob.status === 'running' && activePdfJob.meta.key === key) {
      return { job: publicJob(activePdfJob), output: outputUrls(key) };
    }
    const output = outputUrls(key);
    if (output.dual || output.mono) return { job: null, output: output };
    return { job: null, output: null };
  }

  function cancelPdfJob(id) {
    const job = activePdfJob;
    if (!job || job.status !== 'running') return publicJob(job);
    // 带 id 时只允许取消该任务：以前任意窗口点「取消」都会杀掉全局唯一任务，
    // 同时开两个 PDF 时会出现「取消 A 结果 B 停了」。
    if (id && String(id) !== String(job.id)) return publicJob(job);
    job.cancelled = true;
    job.status = 'error';
    job.error = '已取消翻译';
    job.log.push('用户取消了翻译，正在终止 pdf2zh');
    job.endedAt = Date.now();
    if (job.child) killChild(job.child);
    activePdfJob = null;
    return publicJob(job);
  }

  function abortActivePdfJob() {
    if (activePdfJob && activePdfJob.status === 'running') {
      activePdfJob.cancelled = true;
    }
  }

  function validatePdfLanguages(configSource, detectedLang, targetLang) {
    const detectedCode = pdfLangCode(detectedLang || 'en');
    const targetCode = pdfLangCode(targetLang || 'zh-CN');
    const explicitSrc = Boolean(configSource && configSource !== 'auto');
    const sourceCode = explicitSrc ? pdfLangCode(configSource) : detectedCode;
    if (sourceCode === targetCode) {
      return {
        ok: false,
        sourceCode,
        targetCode,
        detectedCode,
        error:
          '原文语言与译文语言相同（均为 ' +
          targetCode +
          '），请在「翻译设置」中调整原文或译文语言。',
      };
    }
    if (explicitSrc && detectedCode === targetCode && detectedCode !== sourceCode) {
      const dInfo = langInfo(detectedLang) || langInfo(detectedCode);
      const sInfo = langInfo(configSource);
      const tInfo = langInfo(targetLang);
      const dName = (dInfo && dInfo.name) || detectedCode;
      const sName = (sInfo && sInfo.name) || sourceCode;
      const tName = (tInfo && tInfo.name) || targetCode;
      return {
        ok: false,
        sourceCode,
        targetCode,
        detectedCode,
        error:
          '检测到 PDF 原文为「' +
          dName +
          '」，与当前译文语言相同（当前设置为 ' +
          sName +
          ' → ' +
          tName +
          '）。请在「翻译设置」中将原文语言改为「自动检测」并调整译文语言。',
      };
    }
    return { ok: true, sourceCode, targetCode, detectedCode };
  }

  async function startPdfTranslate(file, opts) {
    const cfg = configStore.getConfig();
    const keyMeta = configStore.getKeyMeta();
    const o = opts || {};
    const force = Boolean(o.force);
    const p = String(file || '');
    if (!p) throw Object.assign(new Error('缺少文件路径'), { code: 'bad-request' });
    let st;
    try {
      st = fs.statSync(p);
    } catch (_) {
      throw Object.assign(new Error('文件不存在：' + p), { code: 'bad-request' });
    }
    if (!st.isFile() || !/\.pdf$/i.test(p)) {
      throw Object.assign(new Error('只能翻译 PDF 文件'), { code: 'bad-request' });
    }

    const exe = findPdf2zh();
    if (!exe) {
      throw Object.assign(new Error('PDF 翻译引擎尚未安装'), { code: 'engine-missing' });
    }

    const service = pdfService();
    if (service === 'openai' && !cfg.openai.apiKey) {
      if (keyMeta.storage === 'locked') {
        throw Object.assign(
          new Error('当前 API Key 由桌面端系统加密保存，纯浏览器模式无法解密；请改用桌面端或在「翻译设置」中重新填写'),
          { code: 'bad-request' }
        );
      }
      if (keyMeta.storage === 'unreadable') {
        throw Object.assign(
          new Error('已保存的加密 API Key 无法解密（可能更换了系统用户或设备），请在「翻译设置」里重新填写'),
          { code: 'bad-request' }
        );
      }
    }
    const key = fileKey(p, service);
    const cached = outputUrls(key);
    if (!force && (cached.dual || cached.mono)) {
      const job = createJob('pdf', { file: p, key, service, cached: true });
      job.status = 'done';
      job.progress = 100;
      job.endedAt = Date.now();
      job.log.push('使用已有缓存');
      return { job: publicJob(job), output: cached, cached: true };
    }

    if (activePdfJob && activePdfJob.status === 'running') {
      if (activePdfJob.meta.key === key) {
        return { job: publicJob(activePdfJob), output: outputUrls(key) };
      }
      throw Object.assign(new Error('已有 PDF 正在翻译，请等它完成'), {
        code: 'busy',
        job: publicJob(activePdfJob),
      });
    }

    const outDir = path.join(PDF_CACHE_DIR, key);
    ensureDir(outDir);

    // 先占位再 await：语言检测可能耗时几秒，两个并发请求以前都能通过
    // busy 检查，各自 spawn 一个 pdf2zh 往同一个缓存目录里写
    const job = createJob('pdf', { file: p, key, service });
    activePdfJob = job;
    job.log.push('引擎：' + exe);

    const detected = await detectPdfLanguage(p);
    const curCfg = configStore.getConfig();
    const langCheck = validatePdfLanguages(curCfg.sourceLang, detected, curCfg.targetLang);
    if (!langCheck.ok) {
      job.status = 'error';
      job.error = langCheck.error;
      job.endedAt = Date.now();
      activePdfJob = null;
      throw Object.assign(new Error(langCheck.error), { code: 'lang-mismatch' });
    }

    const sourceCode = langCheck.sourceCode;
    const targetCode = langCheck.targetCode;
    job.meta.source = sourceCode;
    job.meta.target = targetCode;
    job.log.push('语言：' + sourceCode + ' → ' + targetCode);
    job.log.push(
      '服务：' +
        (service === 'google'
          ? 'Google 免费翻译'
          : service === 'bing'
            ? 'Bing 免费翻译（长段自动分块）'
            : 'OpenAI 兼容接口')
    );
    // 检测期间可能已被取消/应用退出
    if (job.status !== 'running') {
      return { job: publicJob(job), output: outputUrls(key) };
    }

    if (force) {
      const oldOut = findOutputs(key);
      for (const oldFile of [oldOut.dual, oldOut.mono]) {
        if (oldFile) {
          try { fs.unlinkSync(oldFile); } catch (_) { /* ignore */ }
        }
      }
    }

    const args = [
      p,
      '-o',
      outDir,
      '-li',
      sourceCode,
      '-lo',
      targetCode,
      '-s',
      service,
    ];
    if (force) args.push('--ignore-cache');
    if (curCfg.pdf.extraArgs) {
      for (const a of splitArgs(curCfg.pdf.extraArgs)) {
        if (a) args.push(a);
      }
    }

    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      HF_ENDPOINT: curCfg.hfEndpoint || 'https://hf-mirror.com',
    });
    if (service === 'openai') {
      env.OPENAI_BASE_URL = curCfg.openai.baseUrl || 'https://api.deepseek.com/v1';
      env.OPENAI_API_KEY = curCfg.openai.apiKey || '';
      env.OPENAI_MODEL = curCfg.openai.model || 'deepseek-chat';
    }

    const timer = setTimeout(() => {
      if (job.status !== 'running') return;
      job.cancelled = true;
      job.log.push('翻译超时（45 分钟），已终止');
      killChild(job.child);
    }, 45 * 60 * 1000);
    if (timer.unref) timer.unref();

    let usedNativeFallback = false;
    let usedGoogleFallback = false;

    function finishPdfJobError(msg) {
      clearTimeout(timer);
      job.status = 'error';
      job.error = msg;
      job.child = null;
      job.endedAt = Date.now();
      if (activePdfJob === job) activePdfJob = null;
    }

    function spawnPdfChild(cmd, cArgs, phase) {
      if (job.cancelled || job.status !== 'running') return;
      let child;
      try {
        child = cp.spawn(cmd, cArgs, { cwd: outDir, env, windowsHide: true });
      } catch (e) {
        if (phase === 'bing-wrapper' && !usedNativeFallback && exe) {
          usedNativeFallback = true;
          job.meta.wrapperFallback = true;
          job.log.push('[FolioPrism] Bing 包装注入不兼容，已回退原生 pdf2zh 执行');
          spawnPdfChild(exe, args, 'bing-native');
          return;
        }
        finishPdfJobError('启动 pdf2zh 失败：' + e.message);
        return;
      }
      job.child = trackChild(child);

      let phaseSettled = false;
      const phaseLog = [];
      const onData = (d) => {
        const s = d.toString();
        pushLog(job, s);
        for (const line of s.split(/\r\n|\n|\r/)) {
          if (line.trim()) phaseLog.push(line.slice(0, 500));
        }
        if (phaseLog.length > 200) phaseLog.splice(0, phaseLog.length - 200);
      };
      if (child.stdout) child.stdout.on('data', onData);
      if (child.stderr) child.stderr.on('data', onData);

      const onPhaseDone = (code, spawnErr) => {
        if (phaseSettled) return;
        phaseSettled = true;
        if (job.cancelled || job.status !== 'running') {
          clearTimeout(timer);
          job.child = null;
          if (activePdfJob === job) activePdfJob = null;
          return;
        }

        const urls = outputUrls(key);
        if (urls.dual || urls.mono) {
          clearTimeout(timer);
          job.status = 'done';
          job.progress = 100;
          job.log.push('翻译完成');
          job.child = null;
          job.endedAt = Date.now();
          if (activePdfJob === job) activePdfJob = null;
          return;
        }

        const phaseText = phaseLog.join('\n') + (spawnErr ? '\n' + spawnErr.message : '');

        if (
          phase === 'bing-wrapper' &&
          !usedNativeFallback &&
          exe &&
          isWrapperFailureText(phaseText, code, spawnErr)
        ) {
          usedNativeFallback = true;
          job.meta.wrapperFallback = true;
          job.log.push('[FolioPrism] Bing 包装注入不兼容，已回退原生 pdf2zh 执行');
          spawnPdfChild(exe, args, 'bing-native');
          return;
        }

        if (
          service === 'bing' &&
          (phase === 'bing-wrapper' || phase === 'bing-native') &&
          !usedGoogleFallback &&
          isBingPdfFailureText(phaseText)
        ) {
          usedGoogleFallback = true;
          job.meta.fallbackService = 'google';
          job.log.push('[FolioPrism] Bing 网页翻译鉴权或请求失败，已自动切换 Google 免费翻译重试');
          spawnPdfChild(exe, buildGoogleFallbackArgs(args), 'google-fallback');
          return;
        }

        const tail = job.log.slice(-8).join('\n');
        if (spawnErr) {
          finishPdfJobError('启动 pdf2zh 失败：' + spawnErr.message + (tail ? '\n' + tail : ''));
          return;
        }
        if (service === 'bing' && (usedGoogleFallback || isBingPdfFailureText(phaseText))) {
          const reasonLine = usedGoogleFallback
            ? 'Bing 网页翻译鉴权或请求失败，自动切换 Google 免费翻译重试后仍未生成输出 PDF。'
            : 'Bing 网页翻译鉴权或请求失败，PDF 翻译未能生成输出文件。';
          finishPdfJobError(
            reasonLine +
              '\n建议：请打开右上角「翻译设置」将服务切换为 Google 或 OpenAI 兼容接口后重试。' +
              '\n说明：此失败已隔离，正文双语翻译、TTS 朗读与其它文档阅读功能不受影响。' +
              (tail ? '\n' + tail : '')
          );
          return;
        }
        finishPdfJobError(
          code === 0
            ? 'pdf2zh 结束了，但没有找到输出 PDF。\n' + tail
            : 'pdf2zh 退出码 ' + code + '\n' + tail
        );
      };

      child.on('error', (e) => onPhaseDone(null, e));
      child.on('close', (code) => onPhaseDone(code, null));
    }

    const py = service === 'bing' ? findPdf2zhPython() : '';
    if (service === 'bing' && py) {
      spawnPdfChild(py, ['-u', '-c', PDF2ZH_WRAPPER_SCRIPT, ...args], 'bing-wrapper');
    } else {
      spawnPdfChild(exe, args, service === 'bing' ? 'bing-native' : 'direct');
    }

    return { job: publicJob(job), output: outputUrls(key) };
  }

  return {
    extractPdfText,
    extractPdfPages,
    detectPdfLanguage,
    startPdfTranslate,
    cachedPdf,
    currentPdfJob,
    cancelPdfJob,
    outputUrls,
    getPdfFile,
    validatePdfLanguages,
    getActivePdfJob: () => activePdfJob,
    abortActivePdfJob,
  };
}

module.exports = {
  createPdf,
  PDF2ZH_WRAPPER_SCRIPT,
  PDF_PAGES_EXTRACT_SCRIPT,
};
