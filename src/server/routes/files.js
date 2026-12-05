'use strict';

/**
 * 本地文件系统路由：/api/browse、/api/read、/api/raw、/api/asset
 */

const fs = require('node:fs');
const path = require('node:path');
const formats = require('../../shared/formats');
const { sendJson, mapLimit } = require('../http_utils');
const {
  BINARY_READ_EXT,
  ASSET_EXT,
  READ_MAX_BYTES,
  kindFor,
  applyRawPolicy,
  sendFile,
  findByNameRecursive,
  readTextSmart,
} = require('../files');

/** /api/browse 的虚拟路径：列出本机所有磁盘根，让用户能从「此电脑」开始浏览 */
const DRIVES_PATH = '__DRIVES__';

function createFileRoutes({ auth, getRoot, fallbackImageRoots }) {
  return async function handleFileRoutes(req, res, parsed, pathname) {
    /* --- /api/browse --- */
    if (pathname === '/api/browse') {
      const p = parsed.searchParams.get('path') || getRoot();
      const showHidden = parsed.searchParams.get('hidden') === '1';
      const showDeps = parsed.searchParams.get('deps') === '1';

      /* 虚拟目录「此电脑」：列出本机所有可用的磁盘根 */
      if (p === DRIVES_PATH) {
        // 断开的网络盘 stat 可能卡好几秒，别用同步调用把整个服务堵住
        const letters = [];
        for (let c = 65; c <= 90; c++) letters.push(String.fromCharCode(c));
        const drives = (
          await mapLimit(letters, 8, async (letter) => {
            const root = letter + ':\\';
            try {
              const st = await fs.promises.stat(root);
              if (!st.isDirectory()) return null;
            } catch (_) {
              return null;
            }
            return { name: letter + ':', isDir: true, path: root, size: 0, ext: '', mtime: 0 };
          })
        ).filter(Boolean);
        sendJson(res, 200, {
          path: DRIVES_PATH,
          parent: null,
          entries: drives,
          hiddenCount: 0,
          depsHiddenCount: 0,
        });
        return true;
      }

      let stat;
      try {
        stat = await fs.promises.stat(p);
      } catch (_) {
        sendJson(res, 404, { error: '目录不存在: ' + p });
        return true;
      }
      if (!stat.isDirectory()) {
        sendJson(res, 404, { error: '不是目录: ' + p });
        return true;
      }

      let dirents;
      try {
        dirents = await fs.promises.readdir(p, { withFileTypes: true });
      } catch (_) {
        sendJson(res, 404, { error: '无法读取目录: ' + p });
        return true;
      }

      // 统计并按开关过滤隐藏项（点文件/目录）与依赖目录（node_modules）
      let hiddenCount = 0;
      let depsHiddenCount = 0;
      const visible = [];
      for (const d of dirents) {
        const isDep = d.name === 'node_modules';
        const isDot = !isDep && d.name.startsWith('.');
        if (isDep) {
          depsHiddenCount++;
          if (!showDeps) continue;
        } else if (isDot) {
          hiddenCount++;
          if (!showHidden) continue;
        }
        visible.push(d);
      }

      // stat 失败不再静默丢弃：保留为 unreadable 占位项，前端灰显并展示原因
      const entries = (
        await mapLimit(visible, 32, async (d) => {
          const full = path.join(p, d.name);
          let st;
          try {
            st = await fs.promises.stat(full);
          } catch (err) {
            let isDir = false;
            try {
              isDir = Boolean(d.isDirectory && d.isDirectory());
            } catch (_) {
              isDir = false;
            }
            return {
              name: d.name,
              path: full,
              isDir,
              size: 0,
              ext: isDir ? '' : formats.extOf(d.name),
              mtime: 0,
              unreadable: true,
              error: (err && (err.code || err.message)) || '不可访问',
            };
          }
          const isDir = st.isDirectory();
          return {
            name: d.name,
            path: full,
            isDir,
            size: isDir ? 0 : st.size,
            ext: isDir ? '' : formats.extOf(d.name),
            mtime: Math.round(st.mtimeMs),
          };
        })
      ).filter(Boolean);

      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      const parentDir = path.dirname(p);
      sendJson(res, 200, {
        path: p,
        parent: parentDir === p ? null : parentDir,
        entries,
        hiddenCount,
        depsHiddenCount,
      });
      return true;
    }

    /* --- /api/read --- */
    if (pathname === '/api/read') {
      const p = parsed.searchParams.get('path');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }

      const ext = formats.extOf(p);
      if (BINARY_READ_EXT.has(ext)) {
        sendJson(res, 415, {
          error: '不支持通过 /api/read 读取二进制文件（.' + ext + '），请改用 /api/raw',
          code: 'binary-file',
          ext,
          hint: '/api/raw',
        });
        return true;
      }

      let info;
      try {
        info = await readTextSmart(p);
      } catch (e) {
        if (e.code === 'not-file') {
          sendJson(res, 404, { error: '不是文件: ' + p });
          return true;
        }
        if (e.code === 'binary-file') {
          sendJson(res, 415, {
            error: e.message,
            code: 'binary-file',
            ext,
            hint: '/api/raw',
          });
          return true;
        }
        if (e.code === 'too-large') {
          sendJson(res, 413, {
            error: e.message,
            code: 'too-large',
            path: p,
            maxBytes: READ_MAX_BYTES,
          });
          return true;
        }
        if (e.code === 'ENOENT') {
          sendJson(res, 404, { error: '文件不存在: ' + p });
          return true;
        }
        sendJson(res, 500, { error: '读取失败: ' + e.message });
        return true;
      }

      sendJson(res, 200, {
        path: p,
        dir: formats.dirOf(p) || path.dirname(p),
        name: path.basename(p),
        ext,
        kind: kindFor(p),
        size: info.size,
        encoding: info.encoding,
        text: info.text,
      });
      return true;
    }

    /* --- /api/raw --- */
    if (pathname === '/api/raw') {
      const authorized = auth.isAuthorized(req, parsed);
      const ticket = parsed.searchParams.get('ticket');
      let p = authorized ? parsed.searchParams.get('path') : '';
      if (!p && ticket) {
        p = auth.consumeTicket(ticket);
        if (!p) {
          sendJson(res, 403, { error: 'ticket expired or invalid' });
          return true;
        }
      }
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      applyRawPolicy(res, p);
      // sendFile 自己会 stat 并返回 404，这里不再单独 existsSync
      await sendFile(req, res, p);
      return true;
    }

    /* --- /api/asset --- */
    if (pathname === '/api/asset') {
      const file = parsed.searchParams.get('file');
      const rawRef = parsed.searchParams.get('ref');
      if (!file || rawRef === null) {
        sendJson(res, 400, { error: 'missing file or ref' });
        return true;
      }

      // 1) 远程地址直接跳转
      if (/^https?:\/\//i.test(rawRef)) {
        try {
          res.writeHead(302, { Location: rawRef });
          res.end();
        } catch (_) {
          /* ignore */
        }
        return true;
      }

      // 2) 相对路径 -> 磁盘绝对路径
      // searchParams.get 已经做过一次解码，这里不能再 decodeSafe，否则 %2520 之类会被解两次
      const ref = rawRef;
      if (!ref || ref.indexOf('\0') >= 0 || /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(ref)) {
        sendJson(res, 403, { error: 'absolute ref is not allowed' });
        return true;
      }

      let resolved = null;
      try {
        resolved = path.resolve(path.dirname(file), ref);
      } catch (_) {
        resolved = null;
      }
      if (!resolved) {
        sendJson(res, 404, { error: 'asset not found' });
        return true;
      }

      // 只允许文档能引用的资源类型；文本/脚本/任意文件不再从 asset 通道返回
      const refExt = path.extname(resolved).slice(1).toLowerCase();
      if (!ASSET_EXT.has(refExt)) {
        sendJson(res, 403, { error: 'asset type not allowed', ext: refExt });
        return true;
      }

      // realpath 会解开符号链接/短路径，避免通过链接跳到资源目录之外
      let real = '';
      try {
        real = await fs.promises.realpath(resolved);
      } catch (_) {
        real = '';
      }
      if (real) {
        try {
          const st = await fs.promises.stat(real);
          if (st.isFile()) {
            await sendFile(req, res, real);
            return true;
          }
        } catch (_) {
          /* fallthrough */
        }
      }

      // 3) 兜底：在图片目录按文件名递归查找
      if (resolved) {
        const base = path.basename(resolved);
        let found = null;
        for (const root of fallbackImageRoots) {
          found = await findByNameRecursive(root, base, 6, 20000);
          if (found) break;
        }
        if (found) {
          await sendFile(req, res, found);
          return true;
        }
      }

      // 4) 找不到
      sendJson(res, 404, {
        error: 'asset not found',
        file,
        ref: rawRef,
        resolved: resolved || null,
      });
      return true;
    }

    return false;
  };
}

module.exports = {
  DRIVES_PATH,
  createFileRoutes,
};
