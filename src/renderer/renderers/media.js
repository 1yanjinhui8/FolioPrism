/* ==========================================================================
   FolioPrism（棱阅）—— 图片 / 视频 / 音频 / 不支持与错误卡片渲染器及视频续播
   ========================================================================== */

import { $, escapeHtml, escapeAttr, baseName, extOf, toast } from '../core/dom.js';
import { state, LS, actions } from '../core/state.js';
import { rawUrl } from '../core/api.js';
import { bindZoom, clearToc } from './prose.js';

/* ---------------------------------------------------- 视频续播 */

const videoSavedAt = new WeakMap();

function readVideoMap() {
  try {
    const m = JSON.parse(localStorage.getItem(LS.video) || '{}');
    return m && typeof m === 'object' ? m : {};
  } catch (_) {
    return {};
  }
}

function videoKey(el) {
  const raw = String(el.currentSrc || el.src || '');
  // 端口每次启动可能不同，用 pathname+query（含 path=...）作为稳定键
  try {
    const u = new URL(raw);
    return u.pathname + u.search;
  } catch (_) {
    return raw;
  }
}

function saveVideoTime(video) {
  const key = videoKey(video);
  const t = video.currentTime;
  if (!key || !Number.isFinite(t) || t < 1) return;
  const map = readVideoMap();
  map[key] = { t: Math.round(t), at: Date.now() };
  const keys = Object.keys(map);
  if (keys.length > 300) {
    keys
      .sort((a, b) => (map[a].at || 0) - (map[b].at || 0))
      .slice(0, keys.length - 300)
      .forEach((k) => { delete map[k]; });
  }
  try { localStorage.setItem(LS.video, JSON.stringify(map)); } catch (_) { /* ignore */ }
}

/**
 * 视频是 innerHTML 动态生成的，逐个挂事件很麻烦；这里用捕获阶段统一处理。
 * error 不冒泡但能被捕获，正好用来替代“黑屏没提示”。
 */
export function initVideoProgress() {
  document.addEventListener('loadedmetadata', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    const rec = readVideoMap()[videoKey(v)];
    if (
      rec && typeof rec.t === 'number' && rec.t > 2 &&
      Number.isFinite(v.duration) && rec.t < v.duration - 3
    ) {
      try { v.currentTime = rec.t; } catch (_) { /* ignore */ }
    }
  }, true);

  document.addEventListener('timeupdate', (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    const now = Date.now();
    if (now - (videoSavedAt.get(v) || 0) < 5000) return;
    videoSavedAt.set(v, now);
    saveVideoTime(v);
  }, true);

  const flush = (e) => {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    saveVideoTime(v);
  };
  document.addEventListener('pause', flush, true);
  document.addEventListener('ended', flush, true);

  document.addEventListener('error', (e) => {
    const v = e.target;
    if (!v) return;
    if (v.tagName === 'VIDEO') {
      const frame = v.closest('.video-frame');
      if (!frame || frame.querySelector('.media-error')) return;
      const box = document.createElement('div');
      box.className = 'media-error';
      box.textContent = '视频无法播放：文件可能损坏，或编码不受支持（可尝试转码为 H.264 MP4）。';
      frame.appendChild(box);
    } else if (v.tagName === 'AUDIO') {
      const frame = v.closest('.audio-frame');
      if (!frame || frame.querySelector('.media-error')) return;
      const box = document.createElement('div');
      box.className = 'media-error';
      box.textContent = '音频无法播放：文件可能损坏，或编码不受当前浏览器支持。';
      frame.appendChild(box);
    }
  }, true);
}

/* ---------------------------------------------------- 图片 / 视频 / 音频 / 不支持 */

export function renderImageFile(filePath, customUrl, displayMeta) {
  const c = $('#content');
  const url = customUrl || rawUrl(filePath);
  c.innerHTML = '<div class="doc-meta">' + escapeHtml(displayMeta || filePath) + '</div>';
  const fig = document.createElement('figure');
  fig.className = 'md-figure';
  const img = document.createElement('img');
  img.src = url;
  img.alt = baseName(filePath);
  img.loading = 'eager';
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
  img.addEventListener('error', () => {
    const box = document.createElement('div');
    box.className = 'img-error';
    box.textContent = '图片加载失败：' + filePath;
    if (fig.parentNode) fig.replaceWith(box);
  }, { once: true });
  fig.appendChild(img);
  c.appendChild(fig);
  state.lightboxItems = [{ src: url, caption: baseName(filePath) }];
  bindZoom(img, 0);
  clearToc();
}

export function renderVideoFile(filePath, customUrl, displayMeta) {
  const c = $('#content');
  const url = customUrl || rawUrl(filePath);
  c.innerHTML = '<div class="doc-meta">' + escapeHtml(displayMeta || filePath) + '</div>';
  const fig = document.createElement('figure');
  fig.className = 'video-embed';
  fig.innerHTML = '<div class="video-frame"><video controls preload="metadata" src="' +
    escapeAttr(url) + '"></video></div>';
  c.appendChild(fig);
  clearToc();
}

export function renderAudioFile(filePath, customUrl, displayMeta) {
  const c = $('#content');
  const url = customUrl || rawUrl(filePath);
  const name = baseName(filePath);
  const ext = (extOf(filePath) || 'audio').toUpperCase();
  c.innerHTML = '<div class="doc-meta">' + escapeHtml(displayMeta || filePath) + '</div>';
  const fig = document.createElement('figure');
  fig.className = 'audio-embed';
  fig.innerHTML =
    '<div class="audio-card">' +
    '<div class="audio-head">' +
    '<span class="audio-ico" aria-hidden="true">🎵</span>' +
    '<div class="audio-meta">' +
    '<div class="audio-title">' + escapeHtml(name) + '</div>' +
    '<div class="audio-sub">' + escapeHtml(ext) + ' 音频文件</div>' +
    '</div></div>' +
    '<div class="audio-frame"><audio controls preload="metadata" src="' + escapeAttr(url) + '"></audio></div>' +
    '</div>';
  c.appendChild(fig);
  clearToc();
}

export function renderUnsupported(filePath, title, desc, isLocalPreview) {
  const c = $('#content');
  const actionsHtml = isLocalPreview
    ? '<button class="btn" id="btn-copy-path">复制文件名</button>'
    : '<a class="btn btn-primary" href="' + escapeAttr(rawUrl(filePath)) + '" download>下载文件</a>' +
      '<button class="btn" id="btn-copy-path">复制文件路径</button>';
  c.innerHTML =
    '<div class="card">' +
    '<h3>' + escapeHtml(title) + '</h3>' +
    '<p class="muted">' + escapeHtml(desc) + '</p>' +
    '<p class="muted path-mono">' + escapeHtml(filePath) + '</p>' +
    '<div class="actions">' + actionsHtml + '</div></div>';
  clearToc();
  const cp = $('#btn-copy-path');
  if (cp) {
    cp.addEventListener('click', () => {
      try {
        navigator.clipboard.writeText(filePath);
        toast('路径已复制');
      } catch (_) { toast('复制失败', 'err'); }
    });
  }
}

export function renderTooLarge(filePath, err, isLocalPreview) {
  const msg = (err && err.data && err.data.error) || (err && err.message) || '文件超过 32 MB 内联预览上限';
  renderUnsupported(
    filePath,
    '文件过大，暂不支持内联预览',
    msg + '。为避免大文件阻塞页面渲染，超过 32 MB 的文本文件请下载或复制路径后用本地编辑器打开。',
    isLocalPreview
  );
}

export function renderError(err, filePath, onRetry) {
  const c = $('#content');
  const lines = [];
  lines.push('文件：' + filePath);
  if (err && err.requestUrl) lines.push('请求：' + err.requestUrl);
  if (err && err.message) lines.push('原因：' + err.message);
  c.innerHTML =
    '<div class="card err-card">' +
    '<h3>载入失败</h3>' +
    '<pre>' + escapeHtml(lines.join('\n')) + '</pre>' +
    '<div class="actions"><button class="btn" id="btn-retry">重试</button></div>' +
    '</div>';
  clearToc();
  const rb = $('#btn-retry');
  if (rb) {
    rb.addEventListener('click', () => {
      if (onRetry) onRetry();
      else if (typeof actions.openFile === 'function') actions.openFile(filePath);
    });
  }
  toast('载入失败：' + (err && err.message ? err.message : '未知错误'), 'err');
}
