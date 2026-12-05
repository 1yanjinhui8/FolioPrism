'use strict';

/**
 * 翻译模块底层 HTTP 与并发工具（无状态，仅依赖 Node 内置模块）
 */

const https = require('node:https');
const http = require('node:http');

function request(urlStr, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: o.method || 'GET',
        headers: Object.assign(
          {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            Accept: 'application/json,text/plain,*/*',
          },
          o.headers || {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            const err = new Error('HTTP ' + res.statusCode + ' ' + text.slice(0, 200));
            err.status = res.statusCode;
            reject(err);
          } else {
            resolve(text);
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(o.timeout || 30000, () => req.destroy(new Error('请求超时')));
    if (o.body) req.write(o.body);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function requestRetry(urlStr, opts, times) {
  const n = times || 3;
  let lastErr = null;
  for (let i = 0; i < n; i++) {
    try {
      return await request(urlStr, opts);
    } catch (e) {
      lastErr = e;
      if (e.status === 400 || e.status === 401 || e.status === 403) break;
      await sleep(500 * (i + 1));
    }
  }
  throw lastErr;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 发起请求并跟随重定向（Bing 在部分地区会把 www.bing.com 302 到 cn.bing.com）。
 * 返回时带上最终 URL 和累计 Cookie，Bing 后续的 ttranslatev3 必须用最终域名。
 */
function requestFull(urlStr, opts) {
  const o = opts || {};
  const initial = [];
  const origCookie = (o.headers && (o.headers.Cookie || o.headers.cookie)) || '';
  if (origCookie) initial.push(origCookie);
  return requestFullRec(urlStr, o, 0, initial);
}

function requestFullRec(urlStr, o, depth, jar) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = u.protocol === 'http:' ? http : https;
    const headers = Object.assign({}, o.headers || {});
    if (jar.length) headers.Cookie = jar.join('; ');

    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: o.method || 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const status = res.statusCode || 0;
          const setCookies = (res.headers['set-cookie'] || [])
            .map((c) => String(c).split(';')[0])
            .filter(Boolean);
          const nextJar = setCookies.length ? jar.concat(setCookies) : jar;
          const loc = res.headers.location;

          if (depth < 5 && loc && [301, 302, 303, 307, 308].indexOf(status) >= 0) {
            let nextUrl = '';
            try {
              nextUrl = new URL(loc, urlStr).toString();
            } catch (_) {
              nextUrl = '';
            }
            if (nextUrl) {
              const method = String(o.method || 'GET').toUpperCase();
              const nextOpts = {
                headers: Object.assign({}, headers),
                timeout: o.timeout,
                method: o.method,
                body: o.body,
              };
              // 301/302/303 的 POST 按浏览器行为改成 GET；307/308 保留原方法
              if (status === 303 || ((status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD')) {
                nextOpts.method = 'GET';
                nextOpts.body = '';
                delete nextOpts.headers['Content-Length'];
                delete nextOpts.headers['content-length'];
                delete nextOpts.headers['Content-Type'];
                delete nextOpts.headers['content-type'];
              }
              requestFullRec(nextUrl, nextOpts, depth + 1, nextJar).then(resolve, reject);
              return;
            }
          }

          resolve({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            url: urlStr,
            cookies: nextJar,
          });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(o.timeout || 30000, () => req.destroy(new Error('请求超时')));
    if (o.body) req.write(o.body);
    req.end();
  });
}

module.exports = {
  request,
  sleep,
  requestRetry,
  mapLimit,
  requestFull,
};
