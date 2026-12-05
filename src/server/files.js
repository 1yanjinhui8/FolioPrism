'use strict';

/**
 * 服务端文件安全边界与传输层：safeJoin 路径校验、MIME 策略、Range 传输、编码探测与递归找图
 */

const fs = require('node:fs');
const path = require('node:path');
const formats = require('../shared/formats');
const { sendJson } = require('./http_utils');

/* ------------------------------------------------------------------ */
/* MIME 映射（文本类必须带 charset，否则中文乱码）                        */
/* ------------------------------------------------------------------ */

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  avif: 'image/avif',
  webm: 'video/webm',
  ogg: 'audio/ogg',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  zip: 'application/zip',
  wasm: 'application/wasm',
  bcmap: 'application/octet-stream',
};

function contentTypeFor(p) {
  const ext = path.extname(p).slice(1).toLowerCase() || formats.extOf(p);
  // 未知类型以前一律当 text/plain，配合 nosniff 会把二进制文件当乱码显示；
  // 用 octet-stream 让浏览器按“下载”处理
  return MIME[ext] || 'application/octet-stream';
}

/**
 * /api/raw 的可信类型边界（统一来自 src/shared/formats.js）。
 *
 * 这些类型可以内联返回：PDF 需要给 iframe 用，图片/音视频要直接渲染，
 * Office 文件由前端 fetch 后解析。其余类型（HTML/SVG/JS/CSS/JSON/纯文本）
 * 一旦被直接导航，就等价于一个同源页面，能调用本服务的全部文件 API，
 * 因此统一改成附件下载并加 sandbox CSP。
 */
const INLINE_RAW_EXT = formats.INLINE_RAW_EXT;

/**
 * /api/read 仅用于文本/代码/Markdown/HTML 读取；二进制类型直接回 415 并提示走 /api/raw，
 * 避免把 docx/xlsx/pdf/图片/音视频/压缩包等当成乱码文本返回 200。
 */
const BINARY_READ_EXT = new Set([
  ...INLINE_RAW_EXT,
  'bin', 'exe', 'dll', 'so', 'dylib', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz',
  'wasm', 'pyc', 'class', 'o', 'obj', 'lib', 'a', 'iso', 'dmg', 'msi', 'apk', 'deb', 'rpm',
  'db', 'sqlite', 'sqlite3', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'doc', 'ppt', 'epub', 'bcmap',
]);

/**
 * 文档里相对引用的资源只允许媒体类型：这个接口只给正文的 <img>/<video>/<audio> 用，
 * 不需要 Office/PDF，收窄后 /api/asset 更不可能被当作任意文件读取通道。
 */
const ASSET_EXT = formats.ASSET_EXT;

function applyRawPolicy(res, filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if (ext === 'svg') {
    // SVG 放在 <img> 里执行不了脚本；但用户直接打开该 URL 时必须禁脚本
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    return;
  }
  if (!INLINE_RAW_EXT.has(ext)) {
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  }
}

function kindFor(filePathOrExt) {
  return formats.serverKindFor(filePathOrExt);
}

function safeJoin(base, rel) {
  const target = path.resolve(base, rel);
  const b = base.toLowerCase();
  const t = target.toLowerCase();
  if (t !== b && !t.startsWith(b + path.sep)) return null;
  return target;
}

/**
 * 通用文件响应，支持 Range / HEAD。
 *
 * 以前用 statSync：网络盘或大目录被访问时，一个请求就能把整个事件循环卡住。
 * Range 解析失败也不再悄悄退化成 200——视频播放器会因此认为服务器不支持拖动。
 */
async function sendFile(req, res, filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (_) {
    return sendJson(res, 404, { error: 'file not found' });
  }
  if (!stat.isFile()) {
    return sendJson(res, 404, { error: 'not a file' });
  }

  const total = stat.size;
  const type = contentTypeFor(filePath);
  const isHead = req.method === 'HEAD';
  const rangeHeader = req.headers['range'];

  if (rangeHeader) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    if (!m) {
      // 语法合法的 Range 头但内容无法解析：按规范回 416，不要回整文件
      res.writeHead(416, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Range': 'bytes */' + total,
      });
      res.end(JSON.stringify({ error: 'range not satisfiable' }));
      return;
    }

    let start = m[1] === '' ? null : parseInt(m[1], 10);
    let end = m[2] === '' ? null : parseInt(m[2], 10);

    if (start === null && end === null) {
      start = 0;
      end = total - 1;
    } else if (start === null) {
      // 后缀范围 bytes=-N
      start = Math.max(0, total - end);
      end = total - 1;
    } else if (end === null || end >= total) {
      end = total - 1;
    }

    if (start > end || start >= total) {
      res.writeHead(416, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Range': 'bytes */' + total,
      });
      res.end(JSON.stringify({ error: 'range not satisfiable' }));
      return;
    }

    const headers = {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
    };
    try {
      res.writeHead(206, headers);
      if (isHead) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => { try { res.end(); } catch (_) {} });
      stream.pipe(res);
    } catch (_) {
      try { res.end(); } catch (_) {}
    }
    return;
  }

  try {
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
    });
    if (isHead) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { try { res.end(); } catch (_) {} });
    stream.pipe(res);
  } catch (_) {
    try { res.end(); } catch (_) {}
  }
}

/* ------------------------------------------------------------------ */
/* 图片兜底递归搜索                                                      */
/* ------------------------------------------------------------------ */

async function findByNameRecursive(root, baseName, maxDepth, maxEntries) {
  if (!root) return null;
  const needle = String(baseName).toLowerCase();
  let scanned = 0;
  const queue = [{ dir: root, depth: 0 }];

  while (queue.length) {
    const cur = queue.shift();
    if (cur.depth > maxDepth) continue;

    let items;
    try {
      items = await fs.promises.readdir(cur.dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }

    for (const it of items) {
      scanned++;
      if (scanned > maxEntries) return null;

      const full = path.join(cur.dir, it.name);
      if (it.isDirectory()) {
        if (it.name === 'node_modules' || it.name.startsWith('.')) continue;
        queue.push({ dir: full, depth: cur.depth + 1 });
      } else if (it.isFile() && it.name.toLowerCase() === needle) {
        return full;
      }
    }
  }
  return null;
}

const READ_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 读文本文件并处理编码。
 * Windows 上大量中文 txt/csv/html 是 GBK，以前一律按 UTF-8 读会全是乱码。
 */
async function readTextSmart(filePath) {
  const st = await fs.promises.stat(filePath);
  if (!st.isFile()) throw Object.assign(new Error('不是文件'), { code: 'not-file' });
  if (st.size > READ_MAX_BYTES) {
    throw Object.assign(new Error('文件过大，暂不支持内联预览（上限 32 MB）'), { code: 'too-large' });
  }
  const buf = await fs.promises.readFile(filePath);

  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom', size: st.size };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', size: st.size };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', size: st.size };
  }
  // 未知扩展名的二进制文件：采样前 8 KB 含 NUL 字节即按二进制拒绝
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) {
      throw Object.assign(
        new Error('不支持通过 /api/read 读取二进制文件，请改用 /api/raw'),
        { code: 'binary-file' }
      );
    }
  }
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(buf),
      encoding: 'utf-8',
      size: st.size,
    };
  } catch (_) {
    try {
      return { text: new TextDecoder('gbk').decode(buf), encoding: 'gbk', size: st.size };
    } catch (_) {
      return { text: buf.toString('latin1'), encoding: 'latin1', size: st.size };
    }
  }
}

module.exports = {
  MIME,
  INLINE_RAW_EXT,
  BINARY_READ_EXT,
  ASSET_EXT,
  READ_MAX_BYTES,
  contentTypeFor,
  kindFor,
  applyRawPolicy,
  safeJoin,
  sendFile,
  findByNameRecursive,
  readTextSmart,
};
