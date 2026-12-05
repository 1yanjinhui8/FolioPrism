/* ==========================================================================
   FolioPrism（棱阅）—— PDF 原版预览、缩放同步、pdf2zh 任务轮询与本地 Blob 预览
   ========================================================================== */

import { $, $$, escapeHtml, escapeAttr, baseName, toast } from '../core/dom.js';
import { state, actions } from '../core/state.js';
import { api, apiPost, rawUrl } from '../core/api.js';
import { clearToc } from './prose.js';
import { attachPdfFlowController } from './pdf-flow.js';

export function effectivePdfZoom() {
  const base = Number(state.pdfZoom) || 100;
  const sys = Number(state.systemTextScale) || 1;
  return Math.max(50, Math.min(300, Math.round(base * sys)));
}

export function buildPdfFrameUrl(baseUrl, zoomPct, bustToken) {
  const raw = String(baseUrl || '');
  if (!raw) return '';
  const z = Math.max(50, Math.min(300, Math.round(Number(zoomPct) || 100)));
  if (raw.startsWith('blob:')) {
    return raw.replace(/#.*$/, '') + '#zoom=' + z;
  }
  try {
    const u = new URL(raw, location.origin);
    u.searchParams.set('_z', String(z));
    if (bustToken) u.searchParams.set('_t', String(bustToken));
    else u.searchParams.delete('_t');
    u.hash = 'zoom=' + z;
    return u.toString();
  } catch (_) {
    return raw.replace(/#.*$/, '') + '#zoom=' + z;
  }
}

export function renderPdf(filePath) {
  document.body.classList.add('pdf-view');
  const c = $('#content');
  const url = rawUrl(filePath);
  const initZoom = effectivePdfZoom();
  const wrap = document.createElement('div');
  wrap.className = 'pdf-wrap';
  wrap.innerHTML =
    '<div class="pdf-bar">' +
    '<span class="pdf-name">' + escapeHtml(baseName(filePath)) + '</span>' +
    '<div class="pdf-actions">' +
    '<span class="pdf-zoom-group" title="缩放 PDF（或使用 视图 → 增大/减小字号）">' +
    '<button type="button" class="btn btn-mini" id="pdf-zoom-dec" aria-label="缩小 PDF">A-</button>' +
    '<span class="pdf-zoom-val" id="pdf-zoom-val">' + initZoom + '%</span>' +
    '<button type="button" class="btn btn-mini" id="pdf-zoom-inc" aria-label="放大 PDF">A+</button>' +
    '</span>' +
    '<button class="btn btn-mini" id="pdf-read">🔊 朗读</button>' +
    '<button class="btn btn-mini" id="pdf-flow-toggle" title="切换为可逐页翻译、逐段翻译与逐段朗读的流式阅读视图">流式阅读</button>' +
    '<button class="btn btn-mini btn-primary" id="pdf-translate">双语翻译</button>' +
    '<span class="pdf-modes" id="pdf-modes" hidden>' +
    '<button type="button" data-mode="src">原文</button>' +
    '<button type="button" data-mode="dual" class="active">双语</button>' +
    '<button type="button" data-mode="mono">译文</button>' +
    '</span>' +
    '<button type="button" class="btn btn-mini" id="pdf-new-window">新窗口打开</button>' +
    '</div></div>' +
    '<div class="pdf-progress" id="pdf-progress" hidden>' +
    '<div class="pdf-progress-bar"><i id="pdf-progress-fill"></i></div>' +
    '<span class="pdf-progress-text" id="pdf-progress-text">准备中…</span>' +
    '<button type="button" class="btn btn-mini" id="pdf-cancel" hidden>取消</button>' +
    '<button type="button" class="btn btn-mini" id="pdf-log-toggle">日志</button>' +
    '</div>' +
    '<pre class="pdf-log" id="pdf-log" hidden></pre>' +
    '<div class="pdf-frames" id="pdf-frames">' +
    '<iframe class="pdf-frame active" data-frame="src" data-zoom="' + initZoom + '" data-version="0" src="' + escapeAttr(buildPdfFrameUrl(url, initZoom)) + '"></iframe>' +
    '</div>' +
    '<div class="pdf-flow" id="pdf-flow" hidden></div>';
  c.innerHTML = '';
  c.appendChild(wrap);
  clearToc();

  const frames = $('#pdf-frames');
  const flowRoot = $('#pdf-flow');
  const flowToggleBtn = $('#pdf-flow-toggle');
  if (flowRoot && flowRoot.style && typeof flowRoot.style.setProperty === 'function') {
    flowRoot.style.setProperty('--pdf-flow-scale', String(initZoom / 100));
  }
  const btn = $('#pdf-translate');
  const readBtn = $('#pdf-read');
  if (readBtn) readBtn.addEventListener('click', () => actions.startArticle && actions.startArticle());
  const zoomDecBtn = $('#pdf-zoom-dec');
  const zoomIncBtn = $('#pdf-zoom-inc');
  const zoomValEl = $('#pdf-zoom-val');
  if (zoomDecBtn) zoomDecBtn.addEventListener('click', () => actions.stepPdfZoom && actions.stepPdfZoom(-1));
  if (zoomIncBtn) zoomIncBtn.addEventListener('click', () => actions.stepPdfZoom && actions.stepPdfZoom(1));
  const modes = $('#pdf-modes');
  const progress = $('#pdf-progress');
  const fill = $('#pdf-progress-fill');
  const ptext = $('#pdf-progress-text');
  const log = $('#pdf-log');
  const cancelBtn = $('#pdf-cancel');
  const newWinBtn = $('#pdf-new-window');
  let current = { src: url, dual: '', mono: '' };
  let currentMode = 'src';
  let hasTranslated = false;
  let renderVersion = 0;
  let cancelled = false;
  let currentJobId = '';

  /** 用户可能已经切去别的文件，回调里别再动这份 PDF 的界面 */
  const alive = () => state.currentFile === filePath;

  /**
   * 各模式各用一个 iframe：以前切换模式会给同一个 iframe 换 src，
   * 每切一次就重新加载并跳回第一页，读到一半切回原文非常难受。
   */
  function frameFor(name) {
    const z = effectivePdfZoom();
    const targetUrl = buildPdfFrameUrl(current[name] || url, z, name === 'src' ? '' : renderVersion);
    let f = null;
    $$('.pdf-frame', frames).forEach((x) => { if (x.dataset.frame === name) f = x; });
    if (!f) {
      f = document.createElement('iframe');
      f.className = 'pdf-frame';
      f.dataset.frame = name;
      f.dataset.zoom = String(z);
      f.dataset.version = String(renderVersion);
      f.src = targetUrl;
      frames.appendChild(f);
    } else if (
      f.dataset.zoom !== String(z) ||
      (name !== 'src' && f.dataset.version !== String(renderVersion)) ||
      !(f.src || (typeof f.getAttribute === 'function' && f.getAttribute('src')))
    ) {
      f.dataset.zoom = String(z);
      f.dataset.version = String(renderVersion);
      f.src = targetUrl;
    }
    return f;
  }

  function setMode(name) {
    if (name !== 'src' && !current[name]) name = 'src';
    currentMode = name;
    const active = frameFor(name);
    $$('.pdf-frame', frames).forEach((x) => x.classList.toggle('active', x === active));
    $$('button', modes).forEach((b) => b.classList.toggle('active', b.dataset.mode === name));
  }

  const { clearFlowTranslations } = attachPdfFlowController({
    filePath,
    frames,
    flowRoot,
    flowToggleBtn,
    alive
  });

  state.onPdfZoomChanged = (z) => {
    if (!alive()) return;
    if (zoomValEl) zoomValEl.textContent = z + '%';
    if (flowRoot && flowRoot.style && typeof flowRoot.style.setProperty === 'function') {
      flowRoot.style.setProperty('--pdf-flow-scale', String(z / 100));
    }
    setMode(currentMode);
  };

  $$('button', modes).forEach((b) => {
    b.addEventListener('click', () => setMode(b.dataset.mode));
  });

  $('#pdf-log-toggle').addEventListener('click', () => {
    log.hidden = !log.hidden;
  });

  function paintJob(job) {
    const pct = job.status === 'done' ? 100 : job.progress || 0;
    fill.style.width = pct + '%';
    if (job.status === 'done') ptext.textContent = '翻译完成';
    else if (job.status === 'error') ptext.textContent = '翻译失败';
    else if (pct > 0) ptext.textContent = '翻译中 ' + pct + '%';
    else ptext.textContent = '解析 PDF…（首次会下载字体，请稍候）';
    log.textContent = (job.log || []).join('\n');
    log.scrollTop = log.scrollHeight;
  }

  function finish(output, forced) {
    progress.hidden = true;
    cancelBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = '重新翻译';
    hasTranslated = true;
    if (forced) renderVersion++;
    if (output) {
      current.dual = output.dual || current.dual;
      current.mono = output.mono || current.mono;
    }
    if (current.dual || current.mono) {
      modes.hidden = false;
      setMode(current.dual ? 'dual' : 'mono');
      toast('双语 PDF 已生成，可在上方切换 原文 / 双语 / 译文');
    } else {
      toast('没有拿到译文文件', 'err');
    }
  }

  async function poll(jobId, forced) {
    currentJobId = jobId || '';
    let errors = 0;
    const tick = async () => {
      if (cancelled || !alive()) return;
      try {
        const r = await api('/api/pdf-translate/status', { id: jobId });
        if (cancelled || !alive()) return;
        paintJob(r.job);
        if (r.output) {
          current.dual = r.output.dual || current.dual;
          current.mono = r.output.mono || current.mono;
        }
        if (r.job.status === 'running') {
          setTimeout(tick, 1500);
          return;
        }
        if (r.job.status === 'done') {
          finish(r.output, forced);
          return;
        }
        btn.disabled = false;
        btn.textContent = hasTranslated ? '重新翻译' : '重试翻译';
        ptext.textContent = '翻译失败';
        cancelBtn.hidden = true;
        log.hidden = false;
        toast('翻译失败：' + String(r.job.error || '未知错误').split('\n')[0], 'err');
        return;
      } catch (e) {
        if (cancelled || !alive()) return;
        errors++;
        if (errors > 3) {
          progress.hidden = true;
          cancelBtn.hidden = true;
          btn.disabled = false;
          btn.textContent = hasTranslated ? '重新翻译' : '重试翻译';
          toast('翻译状态获取失败：' + e.message, 'err');
          return;
        }
        setTimeout(tick, 2000);
      }
    };
    tick();
  }

  async function startTranslate() {
    const force = hasTranslated;
    cancelled = false;
    btn.disabled = true;
    btn.textContent = '翻译中…';
    progress.hidden = false;
    cancelBtn.hidden = false;
    cancelBtn.disabled = false;
    fill.style.width = '0%';
    ptext.textContent = '准备中…';
    log.textContent = '';
    try {
      const r = await apiPost('/api/pdf-translate', { path: filePath, force: force });
      if (!alive()) return;
      if (r.job && r.job.id) currentJobId = r.job.id;
      if (r.output) {
        current.dual = r.output.dual || '';
        current.mono = r.output.mono || '';
      }
      if (r.cached && !force) {
        paintJob(r.job);
        finish(r.output, false);
        return;
      }
      poll(r.job.id, force);
    } catch (e) {
      if (!alive()) return;
      const data = e.data || {};
      cancelBtn.hidden = true;
      if (data.code === 'engine-missing') {
        progress.hidden = true;
        btn.disabled = false;
        btn.textContent = hasTranslated ? '重新翻译' : '双语翻译';
        toast('还没安装 PDF 翻译引擎，正在打开设置…', 'warn');
        if (typeof actions.openTranslateSettings === 'function') actions.openTranslateSettings(true);
        return;
      }
      if (data.code === 'lang-mismatch') {
        progress.hidden = true;
        btn.disabled = false;
        btn.textContent = hasTranslated ? '重新翻译' : '双语翻译';
        toast(e.message, 'warn');
        if (typeof actions.openTranslateSettings === 'function') actions.openTranslateSettings(false);
        return;
      }
      if (data.code === 'busy') {
        progress.hidden = true;
        btn.disabled = false;
        btn.textContent = hasTranslated ? '重新翻译' : '双语翻译';
        toast('已有另一个 PDF 正在翻译，请等它完成后再试', 'warn');
        return;
      }
      progress.hidden = true;
      btn.disabled = false;
      btn.textContent = hasTranslated ? '重新翻译' : '重试翻译';
      toast('翻译启动失败：' + e.message, 'err');
    }
  }

  btn.addEventListener('click', startTranslate);

  // 系统浏览器没有本应用的 HttpOnly Cookie，直接打开 /api/raw 必然 401。
  // 先换一张 60 秒、单文件、用后即焚的票据再交给浏览器。
  if (newWinBtn) {
    newWinBtn.addEventListener('click', async () => {
      try {
        const r = await apiPost('/api/ticket', { path: filePath });
        if (!r || !r.url) throw new Error('没有拿到打开票据');
        if (window.readerNative && window.readerNative.openExternal) {
          window.readerNative.openExternal(r.url);
        } else {
          window.open(r.url, '_blank', 'noopener');
        }
      } catch (e) {
        toast('打开新窗口失败：' + e.message, 'err');
      }
    });
  }

  cancelBtn.addEventListener('click', async () => {
    cancelled = true;
    cancelBtn.disabled = true;
    try {
      const r = await apiPost('/api/pdf-translate/cancel', { id: currentJobId });
      // 服务端只取消 id 匹配的任务；若返回的仍是 running，说明这是别的窗口的任务
      if (r && r.job && r.job.status === 'running') {
        cancelled = false;
        cancelBtn.disabled = false;
        toast('当前翻译任务仍在进行，没有取消其他窗口的任务', 'warn');
        return;
      }
    } catch (_) {
      /* 任务可能刚好结束，忽略 */
    }
    if (!alive()) return;
    progress.hidden = true;
    cancelBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = hasTranslated ? '重新翻译' : '双语翻译';
    ptext.textContent = '已取消';
    toast('已取消翻译');
  });

  function refreshPdfState() {
    current.dual = '';
    current.mono = '';
    hasTranslated = false;
    renderVersion++;
    $$('.pdf-frame', frames).forEach((x) => {
      if (x.dataset.frame !== 'src') x.remove();
    });
    modes.hidden = true;
    progress.hidden = true;
    cancelBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = '双语翻译';
    setMode('src');

    // 重新打开同一份 PDF 或修改语言/服务设置后恢复现场：已完成直接给切换按钮，
    // 还在跑就接着显示进度
    api('/api/pdf-translate/current', { path: filePath })
      .then((r) => {
        if (!alive() || !r) return;
        if (r.output && (r.output.dual || r.output.mono)) {
          current.dual = r.output.dual || '';
          current.mono = r.output.mono || '';
          hasTranslated = true;
          modes.hidden = false;
          btn.textContent = '重新翻译';
          setMode(current.dual ? 'dual' : 'mono');
        }
        if (r.job && r.job.status === 'running') {
          if (r.job.id) currentJobId = r.job.id;
          btn.disabled = true;
          btn.textContent = '翻译中…';
          progress.hidden = false;
          cancelBtn.hidden = false;
          paintJob(r.job);
          poll(r.job.id, false);
        }
      })
      .catch(() => { /* 查不到状态不影响阅读 */ });
  }

  state.onPdfConfigChanged = () => {
    refreshPdfState();
    clearFlowTranslations();
  };
  refreshPdfState();
}

export function renderLocalPdfBlob(fileName, blobUrl) {
  document.body.classList.add('pdf-view');
  const c = $('#content');
  const initZoom = effectivePdfZoom();
  const wrap = document.createElement('div');
  wrap.className = 'pdf-wrap';
  wrap.innerHTML =
    '<div class="pdf-bar">' +
    '<span class="pdf-name">' + escapeHtml(fileName) + '（浏览器本地预览）</span>' +
    '<div class="pdf-actions">' +
    '<span class="pdf-zoom-group" title="缩放 PDF（或使用 视图 → 增大/减小字号）">' +
    '<button type="button" class="btn btn-mini" id="pdf-zoom-dec" aria-label="缩小 PDF">A-</button>' +
    '<span class="pdf-zoom-val" id="pdf-zoom-val">' + initZoom + '%</span>' +
    '<button type="button" class="btn btn-mini" id="pdf-zoom-inc" aria-label="放大 PDF">A+</button>' +
    '</span>' +
    '<span class="muted">本地预览模式（如需服务端双语翻译，请使用桌面版打开该文件）</span>' +
    '</div></div>' +
    '<div class="pdf-frames" id="pdf-frames">' +
    '<iframe class="pdf-frame active" data-frame="src" data-zoom="' + initZoom + '" src="' + escapeAttr(buildPdfFrameUrl(blobUrl, initZoom)) + '"></iframe>' +
    '</div>';
  c.innerHTML = '';
  c.appendChild(wrap);
  clearToc();

  const frames = $('#pdf-frames');
  const zoomDecBtn = $('#pdf-zoom-dec');
  const zoomIncBtn = $('#pdf-zoom-inc');
  const zoomValEl = $('#pdf-zoom-val');
  if (zoomDecBtn) zoomDecBtn.addEventListener('click', () => actions.stepPdfZoom && actions.stepPdfZoom(-1));
  if (zoomIncBtn) zoomIncBtn.addEventListener('click', () => actions.stepPdfZoom && actions.stepPdfZoom(1));

  state.onPdfZoomChanged = (z) => {
    if (state.currentFile !== fileName) return;
    if (zoomValEl) zoomValEl.textContent = z + '%';
    const nf = document.createElement('iframe');
    nf.className = 'pdf-frame active';
    nf.dataset.frame = 'src';
    nf.dataset.zoom = String(z);
    nf.src = buildPdfFrameUrl(blobUrl, z);
    frames.innerHTML = '';
    frames.appendChild(nf);
  };
}
