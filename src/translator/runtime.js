'use strict';

/**
 * 翻译模块运行底座：外部工具探测缓存、子进程生命周期管理、后台任务进度表与过期缓存清理
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');

const TOOL_CACHE_TTL_EMPTY = 10000;

const CACHE_LIMITS = {
  ttsDays: 30,
  ttsBytes: 500 * 1024 * 1024,
  pdfDays: 90,
  pdfBytes: 2 * 1024 * 1024 * 1024,
};

const EXIT_HOOK_SYM = Symbol.for('folioprism.translator.exitHook');
const EXIT_REG_SYM = Symbol.for('folioprism.translator.exitRegistered');

function createRuntime({ configStore, getActivePdfJob }) {
  /* ------------------------------------------------------------------ */
  /* 可执行文件探测                                                        */
  /* ------------------------------------------------------------------ */

  const toolCache = {
    uv: null,
    pdf2zh: null,
    edgeTts: null,
    edgeTtsPython: null,
  };

  function invalidateToolCache() {
    toolCache.uv = null;
    toolCache.pdf2zh = null;
    toolCache.edgeTts = null;
    toolCache.edgeTtsPython = null;
  }

  function getCachedTool(key, probeFn) {
    const entry = toolCache[key];
    if (entry) {
      if (entry.value) {
        if (fs.existsSync(entry.value)) return entry.value;
      } else if (Date.now() - entry.at < TOOL_CACHE_TTL_EMPTY) {
        return '';
      }
    }
    const value = probeFn() || '';
    toolCache[key] = { value, at: Date.now() };
    return value;
  }

  function which(name) {
    try {
      const out = cp.execFileSync('where.exe', [name], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      const first = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
      if (first && fs.existsSync(first)) return first;
    } catch (_) {
      /* 不在 PATH 里 */
    }
    return '';
  }

  function firstExisting(list) {
    for (const item of list) {
      const p = typeof item === 'function' ? item() : item;
      if (p && fs.existsSync(p)) return p;
    }
    return '';
  }

  function findUv() {
    const cfg = configStore.getConfig();
    if (cfg.install.uvPath && fs.existsSync(cfg.install.uvPath)) return cfg.install.uvPath;
    return getCachedTool('uv', () => {
      const home = os.homedir();
      return firstExisting([
        path.join(home, '.local', 'bin', 'uv.exe'),
        path.join(home, '.cargo', 'bin', 'uv.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'uv', 'uv.exe'),
        () => which('uv'),
      ]);
    });
  }

  function findPdf2zh() {
    const cfg = configStore.getConfig();
    if (cfg.pdf.pdf2zhPath && fs.existsSync(cfg.pdf.pdf2zhPath)) return cfg.pdf.pdf2zhPath;
    return getCachedTool('pdf2zh', () => {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      const home = os.homedir();
      return firstExisting([
        path.join(appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'pdf2zh.exe'),
        path.join(home, '.local', 'bin', 'pdf2zh.exe'),
        path.join(home, '.local', 'bin', 'pdf2zh'),
        () => which('pdf2zh'),
      ]);
    });
  }

  function findEdgeTts() {
    const cfg = configStore.getConfig();
    if (cfg.tts.edgeTtsPath && fs.existsSync(cfg.tts.edgeTtsPath)) return cfg.tts.edgeTtsPath;
    return getCachedTool('edgeTts', () => {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      const home = os.homedir();
      // 优先用 uv 工具目录里的新版：PATH 上可能有别的项目装的旧版（协议会失效）
      return firstExisting([
        path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe'),
        path.join(home, '.local', 'bin', 'edge-tts.exe'),
        () => which('edge-tts'),
      ]);
    });
  }

  function findEdgeTtsPython() {
    const exe = findEdgeTts();
    if (!exe) return '';
    const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
    const sibling = path.join(path.dirname(exe), pyName);
    if (fs.existsSync(sibling)) return sibling;
    return getCachedTool('edgeTtsPython', () => {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      const uvPy = path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', pyName);
      return fs.existsSync(uvPy) ? uvPy : '';
    });
  }

  function toolPythonPath() {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'python.exe');
  }

  function findPdf2zhPython() {
    const exe = findPdf2zh();
    if (!exe) return '';
    const pyName = process.platform === 'win32' ? 'python.exe' : 'python';
    const sibling = path.join(path.dirname(exe), pyName);
    if (fs.existsSync(sibling)) return sibling;
    const uvPy = toolPythonPath();
    return fs.existsSync(uvPy) ? uvPy : '';
  }

  function engineInfo() {
    const exe = findPdf2zh();
    const ttsExe = findEdgeTts();
    const py = findPdf2zhPython();
    return {
      available: !!exe,
      path: exe,
      uv: findUv(),
      toolPython: py || '',
      tts: { available: !!ttsExe, path: ttsExe },
      hint: exe ? '' : '首次使用请点「安装 / 修复 PDF 引擎」，会通过 uv 安装 PDFMathTranslate（pdf2zh）。',
    };
  }

  function status() {
    return {
      engine: engineInfo(),
      config: configStore.publicConfig(),
      cacheDir: configStore.PDF_CACHE_DIR,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 任务管理与子进程生命周期                                              */
  /* ------------------------------------------------------------------ */

  const jobs = new Map();
  let jobSeq = 0;

  /** 所有由阅读器拉起的子进程（pdf2zh / uv / edge-tts），退出时统一清理 */
  const activeChildren = new Set();

  function trackChild(child) {
    if (!child) return child;
    activeChildren.add(child);
    const drop = () => activeChildren.delete(child);
    child.on('close', drop);
    child.on('error', drop);
    return child;
  }

  /** Windows 下 pdf2zh 可能再拉起子进程，用 taskkill /T 杀整棵进程树 */
  function killChild(child) {
    if (!child || child.exitCode !== null) return;
    try {
      if (process.platform === 'win32' && child.pid) {
        const tk = cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          detached: false,
        });
        if (tk && tk.unref) tk.unref();
        return;
      }
    } catch (_) {
      /* 落到 child.kill */
    }
    try {
      child.kill();
    } catch (_) {
      /* ignore */
    }
  }

  function killTrackedChildren() {
    for (const c of Array.from(activeChildren)) killChild(c);
    activeChildren.clear();
  }

  // 单槽位退出钩子：反复重载 translator 模块（如单元测试）不会累积 MaxListeners
  process[EXIT_HOOK_SYM] = () => {
    for (const c of activeChildren) {
      try {
        c.kill();
      } catch (_) {
        /* ignore */
      }
    }
  };
  if (!process[EXIT_REG_SYM]) {
    process[EXIT_REG_SYM] = true;
    process.on('exit', () => {
      const fn = process[EXIT_HOOK_SYM];
      if (typeof fn === 'function') fn();
    });
  }

  function createJob(kind, meta) {
    const id = Date.now().toString(36) + '-' + (++jobSeq).toString(36);
    const job = {
      id,
      kind,
      status: 'running',
      progress: 0,
      log: [],
      error: '',
      meta: meta || {},
      startedAt: Date.now(),
      endedAt: 0,
      child: null,
    };
    jobs.set(id, job);
    // 只保留最近 20 个任务，避免内存增长
    if (jobs.size > 20) {
      const old = Array.from(jobs.values()).sort((a, b) => a.startedAt - b.startedAt);
      for (const j of old.slice(0, jobs.size - 20)) {
        if (j.status !== 'running') jobs.delete(j.id);
      }
    }
    return job;
  }

  function pushLog(job, chunk) {
    const text = String(chunk || '');
    for (const line of text.split(/\r\n|\n|\r/)) {
      if (!line.trim()) continue;
      job.log.push(line.slice(0, 500));
    }
    if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
    const ms = text.match(/(\d{1,3})%/g);
    if (ms && ms.length) {
      const p = parseInt(ms[ms.length - 1], 10);
      if (Number.isFinite(p)) job.progress = Math.max(job.progress, Math.min(99, p));
    }
  }

  function publicJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      progress: job.progress,
      error: job.error,
      log: job.log.slice(-120),
      meta: job.meta ? JSON.parse(JSON.stringify(job.meta)) : {},
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      elapsed: Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000),
    };
  }

  function getJob(id) {
    return publicJob(jobs.get(String(id || '')));
  }

  /* ------------------------------------------------------------------ */
  /* 缓存清理                                                             */
  /* ------------------------------------------------------------------ */

  async function removePath(full) {
    try {
      await fs.promises.rm(full, { recursive: true, force: true });
    } catch (_) {
      /* 文件被占用时下次启动再清 */
    }
  }

  async function entrySize(full, isDir) {
    if (!isDir) {
      try {
        return (await fs.promises.stat(full)).size;
      } catch (_) {
        return 0;
      }
    }
    let total = 0;
    let items = [];
    try {
      items = await fs.promises.readdir(full, { withFileTypes: true });
    } catch (_) {
      return 0;
    }
    for (const it of items) {
      total += await entrySize(path.join(full, it.name), it.isDirectory());
    }
    return total;
  }

  /** 按「过期时间 + 总容量」清理一个缓存目录；超容量时从最旧的开始删 */
  async function pruneCacheDir(dir, opts) {
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    const now = Date.now();
    const ageMs = opts.days * 24 * 60 * 60 * 1000;
    const items = [];
    const activePdfJob = typeof getActivePdfJob === 'function' ? getActivePdfJob() : null;

    for (const d of entries) {
      if (opts.dirsOnly && !d.isDirectory()) continue;
      if (!opts.dirsOnly && !d.isFile()) continue;
      // 正在写入的翻译任务目录不能清
      if (activePdfJob && activePdfJob.status === 'running' && activePdfJob.meta.key === d.name) continue;
      const full = path.join(dir, d.name);
      let st;
      try {
        st = await fs.promises.stat(full);
      } catch (_) {
        continue;
      }
      if (now - st.mtimeMs > ageMs) {
        await removePath(full);
        continue;
      }
      items.push({ full, mtime: st.mtimeMs, size: opts.dirsOnly ? await entrySize(full, true) : st.size });
    }

    let total = items.reduce((n, it) => n + it.size, 0);
    if (total <= opts.bytes) return;
    items.sort((a, b) => a.mtime - b.mtime);
    for (const it of items) {
      if (total <= opts.bytes) break;
      await removePath(it.full);
      total -= it.size;
    }
  }

  /** 启动后延迟执行，避免和首屏抢 I/O */
  function scheduleCachePrune() {
    const timer = setTimeout(() => {
      pruneCacheDir(configStore.TTS_CACHE_DIR, {
        days: CACHE_LIMITS.ttsDays,
        bytes: CACHE_LIMITS.ttsBytes,
        dirsOnly: false,
      });
      pruneCacheDir(configStore.PDF_CACHE_DIR, {
        days: CACHE_LIMITS.pdfDays,
        bytes: CACHE_LIMITS.pdfBytes,
        dirsOnly: true,
      });
    }, 4000);
    if (timer.unref) timer.unref();
  }

  return {
    invalidateToolCache,
    findUv,
    findPdf2zh,
    findPdf2zhPython,
    findEdgeTts,
    findEdgeTtsPython,
    toolPythonPath,
    engineInfo,
    status,
    trackChild,
    killChild,
    killTrackedChildren,
    createJob,
    pushLog,
    publicJob,
    getJob,
    pruneCacheDir,
    scheduleCachePrune,
  };
}

module.exports = {
  createRuntime,
  CACHE_LIMITS,
};
