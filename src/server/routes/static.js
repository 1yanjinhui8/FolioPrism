'use strict';

/**
 * 静态资源与基础状态路由：首页、/assets、/shared、/vendor、/api/config、/api/health、/api/logs、/api/ticket
 */

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, readJsonBody } = require('../http_utils');
const { ACCESS_COOKIE, CSP, TICKET_TTL, getCookie, sendUnauthorized } = require('../auth');
const { INLINE_RAW_EXT, safeJoin, sendFile } = require('../files');

function createStaticRoutes({
  publicDir,
  sharedDir,
  vendorDir,
  auth,
  logger,
  version,
  getPort,
  getRoot,
  getDefaultFile,
}) {
  return async function handleStatic(req, res, parsed, pathname) {
    /* --- 静态：首页 --- */
    if (pathname === '/' || pathname === '/index.html') {
      if (!auth.isAuthorized(req, parsed)) {
        sendUnauthorized(res);
        return true;
      }

      const cookie = auth.buildAuthCookie();
      // 首次加载的 URL 带 ?token=…：先写 Cookie，再 302 到不带令牌的地址，
      // 否则令牌会长期留在地址栏和浏览器历史里。
      const q = parsed.searchParams.get('token');
      if (q && auth.tokenMatches(q) && getCookie(req, ACCESS_COOKIE) !== auth.getToken()) {
        res.writeHead(302, { Location: '/', 'Set-Cookie': cookie, 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }

      res.setHeader('Set-Cookie', cookie);
      res.setHeader('Content-Security-Policy', CSP);
      const indexFile = path.join(publicDir, 'index.html');
      if (!fs.existsSync(indexFile)) {
        sendJson(res, 404, { error: 'src/renderer/index.html not found' });
        return true;
      }
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, indexFile);
      return true;
    }

    /* --- 静态：/assets/<path> --- */
    if (pathname.startsWith('/assets/')) {
      const rel = pathname.slice('/assets/'.length);
      const target = safeJoin(publicDir, rel);
      if (!target) {
        sendJson(res, 403, { error: 'forbidden' });
        return true;
      }
      // 这些前端源码是本地开发时改得最勤的，禁用缓存免得改了看不到
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, target);
      return true;
    }

    /* --- 静态：/shared/<path>（UMD 共享模块：formats.js / pdf_layout.js） --- */
    if (pathname.startsWith('/shared/')) {
      const rel = pathname.slice('/shared/'.length);
      const target = safeJoin(sharedDir, rel);
      if (!target) {
        sendJson(res, 403, { error: 'forbidden' });
        return true;
      }
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, target);
      return true;
    }

    /* --- 静态：/vendor/<path> --- */
    if (pathname.startsWith('/vendor/')) {
      const rel = pathname.slice('/vendor/'.length);
      const target = safeJoin(vendorDir, rel);
      if (!target) {
        sendJson(res, 403, { error: 'forbidden' });
        return true;
      }
      await sendFile(req, res, target);
      return true;
    }

    /* --- /api/config --- */
    if (pathname === '/api/config') {
      sendJson(res, 200, {
        defaultRoot: getRoot(),
        defaultFile: getDefaultFile(),
        port: getPort(),
        version,
      });
      return true;
    }

    /* --- /api/health --- */
    if (pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        port: getPort(),
      });
      return true;
    }

    /* --- /api/logs：只在排查问题时开放，避免错误栈里的本机路径被页面读到 --- */
    if (pathname === '/api/logs') {
      if (process.env.READER_DEBUG !== '1') {
        sendJson(res, 404, { error: 'not enabled' });
        return true;
      }
      sendJson(res, 200, { logs: logger.getRecentLogs() });
      return true;
    }

    /* --- /api/ticket：给系统浏览器换取一次性文件访问票据 --- */
    if (pathname === '/api/ticket' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return true;
      }
      const p = String(body.path || '');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      if (!INLINE_RAW_EXT.has(path.extname(p).slice(1).toLowerCase())) {
        sendJson(res, 403, { error: '该类型不允许通过外部浏览器打开' });
        return true;
      }
      const t = auth.createTicket(p);
      sendJson(res, 200, {
        url: 'http://127.0.0.1:' + getPort() + '/api/raw?ticket=' + encodeURIComponent(t),
        expiresIn: Math.round(TICKET_TTL / 1000),
      });
      return true;
    }

    return false;
  };
}

module.exports = {
  createStaticRoutes,
};
