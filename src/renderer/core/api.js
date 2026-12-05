/* ==========================================================================
   FolioPrism（棱阅）—— 本地 HTTP 服务请求与 URL 构造
   ========================================================================== */

export function buildUrl(pathname, params) {
  const u = new URL(pathname, location.origin);
  if (params) {
    Object.keys(params).forEach((k) => {
      if (params[k] !== undefined && params[k] !== null) u.searchParams.set(k, params[k]);
    });
  }
  return u;
}

export async function api(pathname, params) {
  const u = buildUrl(pathname, params);
  let res;
  try {
    res = await fetch(u.toString());
  } catch (e) {
    const err = new Error('网络请求失败：' + e.message);
    err.requestUrl = u.toString();
    throw err;
  }
  if (!res.ok) {
    let data = null;
    let detail = '';
    try {
      data = await res.json();
      detail = JSON.stringify(data);
    } catch (_) { /* ignore */ }
    const err = new Error(
      (data && data.error) ? data.error : ('HTTP ' + res.status + (detail ? ' ' + detail : ''))
    );
    err.status = res.status;
    err.code = (data && data.code) || '';
    err.data = data;
    err.requestUrl = u.toString();
    throw err;
  }
  return res.json();
}

export async function apiPost(pathname, body) {
  const u = buildUrl(pathname);
  let res;
  try {
    res = await fetch(u.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    });
  } catch (e) {
    const err = new Error('网络请求失败：' + e.message);
    err.requestUrl = u.toString();
    throw err;
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!res.ok) {
    const err = new Error((data && data.error) || 'HTTP ' + res.status);
    err.status = res.status;
    err.data = data;
    err.requestUrl = u.toString();
    throw err;
  }
  return data;
}

export function rawUrl(filePath) {
  return buildUrl('/api/raw', { path: filePath }).toString();
}

/** 图片/视频解析：把 Markdown 里的相对路径交给服务端翻译成磁盘绝对路径 */
export function assetUrl(filePath, ref) {
  const u = buildUrl('/api/asset', { file: filePath, ref: ref });
  return u.pathname + u.search;
}
