'use strict';

/**
 * FolioPrism（棱阅）—— 服务端入口
 * 只用 Node 内置模块，零第三方依赖。
 *
 * 分层结构（严格单向依赖，零循环引用）：
 *   - 底座层：http_utils.js（响应与批量日志）、auth.js（令牌/票据/DNS重绑定/CSRF）、files.js（safeJoin/MIME/Range/编码探测）
 *   - 路由层：routes/static.js（静态与基础状态）、routes/files.js（browse/read/raw/asset）、routes/translate.js（翻译/TTS/PDF/安装）
 *   - 入口层：index.js（CLI 参数、HTTP 服务生命周期与总装配）
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const os = require('node:os');
const translator = require('../translator');
const { sendJson, decodeSafe, createLogger } = require('./http_utils');
const { createAuth, redactUrl } = require('./auth');
const { createStaticRoutes } = require('./routes/static');
const { createFileRoutes } = require('./routes/files');
const { createTranslateRoutes } = require('./routes/translate');

const __dir = __dirname;
/** 仓库根目录（开发时是工作区根，打包后是 app.asar 根） */
const APP_ROOT = path.join(__dir, '..', '..');
const PUBLIC_DIR = path.join(__dir, '..', 'renderer');
const SHARED_DIR = path.join(__dir, '..', 'shared');
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');
/** 打包成 asar 后 __dirname 是只读的，日志只能落到系统临时目录 */
const LOG_FILE = __dir.includes('app.asar')
  ? path.join(os.tmpdir(), 'folioprism.log')
  : path.join(APP_ROOT, 'runtime.log');
/**
 * 图片兜底目录：新名字优先，旧名字保留兼容——
 * 改名之前用户放在 media-reader-images 里的图片不该突然找不到。
 */
const FALLBACK_IMAGE_ROOTS = [
  path.join(os.homedir(), 'Pictures', 'FolioPrism-images'),
  path.join(os.homedir(), 'Pictures', 'media-reader-images'),
];

/** 默认文档根目录：启动时可用 --root= 覆盖 */
const DEFAULT_ROOT = path.join(os.homedir(), 'Documents');

/* ------------------------------------------------------------------ */
/* 启动参数                                                             */
/* ------------------------------------------------------------------ */

let PORT = 7788;
let ROOT = DEFAULT_ROOT;
let NO_OPEN = false;
let INITIAL_TOKEN = '';

for (const a of process.argv.slice(2)) {
  if (a.startsWith('--port=')) {
    const p = parseInt(a.slice('--port='.length), 10);
    if (Number.isFinite(p) && p > 0) PORT = p;
  } else if (a.startsWith('--root=')) {
    const r = a.slice('--root='.length);
    if (r) ROOT = r;
  } else if (a === '--no-open') {
    NO_OPEN = true;
  } else if (a.startsWith('--token=')) {
    // 自动化脚本（verify.js）用固定令牌，方便直接构造带鉴权的请求
    const t = a.slice('--token='.length).trim();
    if (/^[A-Za-z0-9_-]{8,128}$/.test(t)) INITIAL_TOKEN = t;
  }
}

function firstMarkdownIn(dir) {
  try {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    const mds = items
      .filter((d) => d.isFile() && /\.(md|markdown)$/i.test(d.name))
      .map((d) => d.name)
      .sort();
    return mds.length ? path.join(dir, mds[0]) : null;
  } catch (_) {
    return null;
  }
}

/** 在某个目录下挑一个"默认要打开的文件"：该目录第一个 Markdown */
function pickDefaultFile(root) {
  return firstMarkdownIn(root);
}

let DEFAULT_FILE = pickDefaultFile(ROOT);

let VERSION = '1.0.0';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  if (pkg && pkg.version) VERSION = pkg.version;
} catch (_) {}

let ACTUAL_PORT = PORT;

/* ------------------------------------------------------------------ */
/* 装配中间件与路由                                                      */
/* ------------------------------------------------------------------ */

const logger = createLogger(LOG_FILE);
const auth = createAuth(INITIAL_TOKEN);

const handleStatic = createStaticRoutes({
  publicDir: PUBLIC_DIR,
  sharedDir: SHARED_DIR,
  vendorDir: VENDOR_DIR,
  auth,
  logger,
  version: VERSION,
  getPort: () => ACTUAL_PORT,
  getRoot: () => ROOT,
  getDefaultFile: () => DEFAULT_FILE,
});

const handleFileRoutes = createFileRoutes({
  auth,
  getRoot: () => ROOT,
  fallbackImageRoots: FALLBACK_IMAGE_ROOTS,
});

const handleTranslateRoutes = createTranslateRoutes({ translator });

async function handleRequest(req, res) {
  const parsed = new URL(req.url, 'http://localhost');
  const pathname = decodeSafe(parsed.pathname);

  if (!auth.checkRequestAccess(req, res, parsed, pathname)) return;
  if (await handleStatic(req, res, parsed, pathname)) return;
  if (await handleFileRoutes(req, res, parsed, pathname)) return;
  if (await handleTranslateRoutes(req, res, parsed, pathname)) return;

  return sendJson(res, 404, { error: 'not found', url: req.url });
}

/* ------------------------------------------------------------------ */
/* HTTP 服务与生命周期                                                   */
/* ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  const t0 = Date.now();

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  res.on('finish', () => {
    logger.logEntry({
      time: new Date().toISOString(),
      method: req.method,
      url: redactUrl(req.url),
      status: res.statusCode,
      ms: Date.now() - t0,
    });
  });

  Promise.resolve()
    .then(() => handleRequest(req, res))
    .catch((e) => {
      logger.logEntry({
        time: new Date().toISOString(),
        method: req.method,
        url: redactUrl(req.url),
        status: 500,
        ms: Date.now() - t0,
        error: (e && e.stack) || String(e),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal error', message: String((e && e.message) || e) });
      } else {
        try { res.end(); } catch (_) {}
      }
    });
});

process.on('uncaughtException', (e) => {
  try {
    logger.logEntry({
      time: new Date().toISOString(),
      method: 'UNCAUGHT',
      url: '',
      status: 0,
      ms: 0,
      error: (e && e.stack) || String(e),
    });
  } catch (_) {
    /* ignore */
  }
  console.error('[uncaughtException]', (e && e.stack) || e);
  // 未捕获异常意味着进程状态已经不可信，继续运行只会把问题藏起来、
  // 让后续请求在坏状态上继续处理。退出前 process.on('exit') 会把日志落盘。
  process.exit(1);
});

process.on('unhandledRejection', (e) => {
  try {
    logger.logEntry({
      time: new Date().toISOString(),
      method: 'UNHANDLED_REJECTION',
      url: '',
      status: 0,
      ms: 0,
      error: (e && e.stack) || String(e),
    });
  } catch (_) {
    /* ignore */
  }
});

function onReady(port, openBrowser) {
  ACTUAL_PORT = port;
  const localUrl = 'http://localhost:' + port + '/?token=' + auth.getToken();
  console.log('阅读器已启动: ' + localUrl);
  console.log('默认目录:', ROOT);
  console.log('默认文件:', DEFAULT_FILE || '(无)');

  if (openBrowser) {
    try {
      // 令牌在 URL 里，浏览器打开后服务端会写 Cookie 并 302 到不带令牌的地址。
      // 用 execFile + 参数数组，避免拼接字符串时被路径里的引号干扰。
      if (process.platform === 'win32') {
        cp.execFile('cmd', ['/c', 'start', '', localUrl], { windowsHide: true }, () => {});
      } else {
        const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
        cp.execFile(opener, [localUrl], () => {});
      }
    } catch (e) {
      console.error('打开浏览器失败:', e.message);
    }
  }
}

function tryListen(idx, candidates, onOk, onFail) {
  if (idx >= candidates.length) {
    onFail(new Error('端口 ' + PORT + '~' + Math.max(PORT, 7795) + ' 均被占用，无法启动'));
    return;
  }
  const p = candidates[idx];

  const onError = (err) => {
    server.removeListener('error', onError);
    if (err && err.code === 'EADDRINUSE') {
      tryListen(idx + 1, candidates, onOk, onFail);
    } else {
      onFail(err);
    }
  };

  server.on('error', onError);
  // 只监听本机回环地址：阅读器会暴露本机文件和翻译 API Key，
  // 不应该让同一局域网里的其他设备访问到。
  server.listen(p, '127.0.0.1', () => {
    server.removeListener('error', onError);
    server.on('error', (e) => console.error('server error:', (e && e.stack) || e));
    const addr = server.address();
    const boundPort = addr && typeof addr.port === 'number' && addr.port > 0 ? addr.port : p;
    onOk(boundPort);
  });
}

/**
 * 启动 HTTP 服务。Electron 主进程通过它拿端口，再把窗口指到 localhost。
 *
 * @param {object} [opts]
 * @param {number} [opts.port]          起始端口（占用时自动往后试；传 0 则由系统分配临时端口）
 * @param {string} [opts.root]          默认打开的目录
 * @param {boolean} [opts.openBrowser]  是否用系统浏览器打开（Electron 下必须为 false）
 * @returns {Promise<number>} 实际监听的端口
 */
function start(opts) {
  const o = opts || {};
  if (
    Object.prototype.hasOwnProperty.call(o, 'secretStore') &&
    typeof translator.configureSecretStore === 'function'
  ) {
    translator.configureSecretStore(o.secretStore);
  }
  const useEphemeral = o.port === 0;
  if (Number.isFinite(o.port) && o.port > 0) PORT = o.port;
  if (o.root) {
    ROOT = o.root;
    DEFAULT_FILE = pickDefaultFile(ROOT);
  }
  // 命令行传了 --no-open 就不再开浏览器；Electron 传 openBrowser:false 覆盖
  const openBrowser = o.openBrowser === undefined ? !NO_OPEN : !!o.openBrowser;

  const candidates = [];
  if (useEphemeral) {
    candidates.push(0);
  } else {
    for (let p = PORT; p <= Math.max(PORT, 7795); p++) candidates.push(p);
    if (!candidates.length) candidates.push(PORT);
  }

  return new Promise((resolve, reject) => {
    tryListen(
      0,
      candidates,
      (port) => {
        onReady(port, openBrowser);
        translator.warmTtsWorker();
        resolve(port);
      },
      reject
    );
  });
}

module.exports = {
  start,
  getPort: () => ACTUAL_PORT,
  getToken: () => auth.getToken(),
  /** 退出前调用：关闭服务并结束仍在跑的 pdf2zh / tts / 安装子进程，避免残留孤儿进程 */
  shutdown: () => {
    try { server.close(); } catch (_) {}
    translator.killAllChildren();
  },
};

/* 通过 `npm run web`（或 `node src/server/index.js`）直接运行时，行为与以前完全一致 */
if (require.main === module) {
  start().catch((e) => {
    console.error('启动失败:', (e && e.stack) || e);
    process.exit(1);
  });
}
