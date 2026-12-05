'use strict';

/**
 * 服务端安全与鉴权中间件：本机访问令牌、HttpOnly Cookie、一次性票据、DNS 重绑定与 CSRF 防护
 */

const crypto = require('node:crypto');
const { sendJson, sendPlain } = require('./http_utils');

const ACCESS_COOKIE = 'mr_token';
const TICKET_TTL = 60 * 1000;

const CSP =
  "default-src 'self'; " +
  // 只为本地 src/renderer/vendor 里的库放行，不再允许 CDN 脚本
  "script-src 'self'; " +
  "worker-src 'self'; " +
  // 进度条宽度、取词浮层定位、字号变量都用 element.style 动态设置，
  // 去掉 unsafe-inline 会让这些交互全部失效；文档侧的 style 属性已在
  // Markdown/DOCX/HTML/XLSX 四条渲染路径里统一剥离。
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https: http:; " +
  "media-src 'self' blob: https: http:; " +
  "font-src 'self' data:; " +
  "connect-src 'self'; " +
  "frame-src 'self' blob: https://player.bilibili.com https://www.youtube.com; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function getCookie(req, name) {
  const raw = String((req && req.headers && req.headers.cookie) || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/**
 * 只接受本机回环 Host，并拒绝明显的跨站请求。
 *
 * 服务虽然只监听 127.0.0.1，但 DNS rebinding 可以让任意网站用 attacker.com
 * 指向本机端口；带 Origin 的跨站 fetch 也能直接调用这些文件 API。
 */
function isLocalHostHeader(req) {
  const host = String((req && req.headers && req.headers.host) || '').toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
}

function isCrossSiteRequest(req) {
  const headers = (req && req.headers) || {};
  const site = String(headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') return true;

  const origin = String(headers.origin || '');
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return !/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname);
  } catch (_) {
    return true;
  }
}

function sendUnauthorized(res) {
  return sendPlain(
    res,
    401,
    '需要访问令牌。\n\n' +
      '请从「FolioPrism 棱阅」快捷方式启动，或在 `npm run web` 的启动输出里\n' +
      '打开带 ?token=… 的地址；令牌只用于阻止本机其他程序读取你的文件。\n'
  );
}

/**
 * 日志脱敏：
 *   token —— 访问凭据不能落盘
 *   text/word —— 朗读原文和查词内容也算阅读隐私
 */
function redactUrl(u) {
  return String(u || '')
    .replace(/([?&]token=)[^&]*/g, '$1***')
    .replace(/([?&](?:text|word)=)[^&]*/g, '$1***');
}

function createAuth(initialToken) {
  let accessToken = initialToken || crypto.randomBytes(16).toString('hex');

  /**
   * 一次性打开票据：
   * 「新窗口打开」会把 URL 交给系统浏览器，而系统浏览器没有本应用的 Cookie。
   * 直接把 access token 拼进 URL 会把它留在浏览器历史和日志里，所以改用
   * 60 秒有效、绑定单个文件、用后即焚的随机票据。
   */
  const tickets = new Map();

  function getToken() {
    return accessToken;
  }

  function setToken(t) {
    accessToken = String(t || '');
  }

  function tokenMatches(value) {
    const a = Buffer.from(String(value || ''), 'utf8');
    const b = Buffer.from(accessToken, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** 令牌可以放 query（首次加载 / 自动化）、请求头或 Cookie（页面子资源） */
  function isAuthorized(req, parsed) {
    const q = parsed && parsed.searchParams ? parsed.searchParams.get('token') : null;
    if (q && tokenMatches(q)) return true;
    if (tokenMatches(req && req.headers && req.headers['x-reader-token'])) return true;
    return tokenMatches(getCookie(req, ACCESS_COOKIE));
  }

  function buildAuthCookie() {
    return ACCESS_COOKIE + '=' + accessToken + '; Path=/; HttpOnly; SameSite=Strict';
  }

  function createTicket(filePath) {
    const t = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    tickets.set(t, { path: filePath, exp: now + TICKET_TTL });
    if (tickets.size > 100) {
      for (const [k, v] of tickets) {
        if (v.exp < now) tickets.delete(k);
      }
    }
    return t;
  }

  function consumeTicket(t) {
    const rec = tickets.get(t);
    tickets.delete(t);
    if (!rec || rec.exp < Date.now()) return '';
    return rec.path;
  }

  /**
   * 统一入口鉴权校验：返回 true 表示放行，false 表示已写入 403/401 响应。
   */
  function checkRequestAccess(req, res, parsed, pathname) {
    // 防 DNS rebinding / 跨站请求：Host 必须是本机回环，跨站 Origin 直接拒绝
    if (!isLocalHostHeader(req) || isCrossSiteRequest(req)) {
      sendJson(res, 403, { error: 'forbidden host or origin' });
      return false;
    }

    // /api/health 保持开放，方便启动探测；/api/raw 仅在无 path 参数且携带一次性票据时
    // 免令牌放行（避免同时拼 ?path=...&ticket=fake 绕过鉴权）；其余 /api/* 一律要令牌。
    const isTicketOnlyRaw =
      pathname === '/api/raw' &&
      !!parsed.searchParams.get('ticket') &&
      !parsed.searchParams.get('path');
    if (
      pathname.startsWith('/api/') &&
      pathname !== '/api/health' &&
      !isTicketOnlyRaw &&
      !isAuthorized(req, parsed)
    ) {
      sendJson(res, 401, { error: 'unauthorized' });
      return false;
    }

    return true;
  }

  return {
    ACCESS_COOKIE,
    CSP,
    TICKET_TTL,
    getToken,
    setToken,
    tokenMatches,
    isAuthorized,
    buildAuthCookie,
    createTicket,
    consumeTicket,
    checkRequestAccess,
  };
}

module.exports = {
  ACCESS_COOKIE,
  CSP,
  TICKET_TTL,
  getCookie,
  isLocalHostHeader,
  isCrossSiteRequest,
  sendUnauthorized,
  redactUrl,
  createAuth,
};
