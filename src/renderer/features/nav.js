/* ==========================================================================
   FolioPrism（棱阅）—— 偏好设置、继续阅读、目录同步、拖拽与 Web 顶栏导航
   ========================================================================== */

import { $, baseName, dirOf, toast } from '../core/dom.js';
import { state, LS, FONT_STEPS, PDF_ZOOM_STEPS, actions } from '../core/state.js';
import { effectivePdfZoom } from '../renderers/pdf.js';

/* ---------------------------------------------------------------- 目录状态同步 */

export function syncRootState(dir) {
  if (!dir) return;
  state.root = dir;
  try { localStorage.setItem(LS.lastRoot, dir); } catch (_) { /* ignore */ }
  if (window.readerNative && typeof window.readerNative.setCurrentRoot === 'function') {
    try { window.readerNative.setCurrentRoot(dir); } catch (_) { /* ignore */ }
  }
}

export function setRoot(dir) {
  syncRootState(dir);
  return Promise.resolve();
}

/* ---------------------------------------------------- 继续阅读（最近文件 + 进度） */

const CONTINUE_MAX = 8;

function readContinue() {
  try {
    const list = JSON.parse(localStorage.getItem(LS.continueFiles) || '[]');
    return Array.isArray(list) ? list.filter((x) => x && x.path) : [];
  } catch (_) {
    return [];
  }
}

function writeContinue(list) {
  try { localStorage.setItem(LS.continueFiles, JSON.stringify(list)); } catch (_) { /* ignore */ }
}

/** 打开或更新一个文件在“继续阅读”里的记录；ratio 是 0~1 的滚动比例 */
export function touchContinue(filePath, ratio) {
  if (!filePath) return;
  const list = readContinue();
  const i = list.findIndex((x) => x.path === filePath);
  const rec = i >= 0 ? list.splice(i, 1)[0] : { path: filePath, at: 0, ratio: 0 };
  if (typeof ratio === 'number' && Number.isFinite(ratio)) rec.ratio = ratio;
  rec.at = Date.now();
  list.unshift(rec);
  writeContinue(list.slice(0, CONTINUE_MAX));
  renderContinue();
}

export function renderContinue() {
  const box = $('#continue');
  if (!box) return;
  box.innerHTML = '';
  const list = readContinue().slice(0, 4);
  if (!list.length) return;

  const label = document.createElement('div');
  label.className = 'side-title side-title-pad';
  label.textContent = '继续阅读';
  box.appendChild(label);

  list.forEach((rec) => {
    const b = document.createElement('button');
    b.className = 'continue-item';
    b.title = rec.path;

    const name = document.createElement('span');
    name.className = 'continue-name';
    name.textContent = baseName(rec.path);

    const pct = document.createElement('span');
    pct.className = 'continue-pct';
    pct.textContent = rec.ratio > 0.005 ? Math.round(rec.ratio * 100) + '%' : '未读';

    b.appendChild(name);
    b.appendChild(pct);
    b.addEventListener('click', () => openContinuePath(rec.path));
    box.appendChild(b);
  });
}

async function openContinuePath(p) {
  syncRootState(dirOf(p));
  if (typeof actions.openFile === 'function') return actions.openFile(p);
  return false;
}

/* ---------------------------------------------------------------- 偏好设置 */

export function applyTheme(theme) {
  document.body.dataset.theme = theme;
  const l = $('#hljs-light'), d = $('#hljs-dark');
  if (l) l.disabled = theme === 'dark';
  if (d) d.disabled = theme !== 'dark';
  localStorage.setItem(LS.theme, theme);
}

export function applyFont(size) {
  document.documentElement.style.setProperty('--font-size-base', size + 'px');
  const label = $('#font-label');
  if (label) label.textContent = String(size);
  localStorage.setItem(LS.font, String(size));
}

export function applySystemTextScale(scale) {
  const n = Number(scale);
  const clamped = Number.isFinite(n) && n > 0 ? Math.max(0.8, Math.min(2.25, n)) : 1;
  state.systemTextScale = clamped;
  document.documentElement.style.setProperty('--text-scale', String(clamped));
  if (typeof state.onPdfZoomChanged === 'function') {
    state.onPdfZoomChanged(effectivePdfZoom());
  }
  return clamped;
}

export function applyPdfZoom(pct, silent) {
  const n = parseInt(pct, 10);
  const val = PDF_ZOOM_STEPS.indexOf(n) >= 0 ? n : 100;
  state.pdfZoom = val;
  try { localStorage.setItem(LS.pdfZoom, String(val)); } catch (_) { /* ignore */ }
  if (typeof state.onPdfZoomChanged === 'function') {
    state.onPdfZoomChanged(effectivePdfZoom());
  }
  if (!silent) {
    toast('PDF 缩放：' + effectivePdfZoom() + '%');
  }
  return val;
}

export function stepPdfZoom(delta) {
  const cur = parseInt(state.pdfZoom || 100, 10);
  const curIdx = PDF_ZOOM_STEPS.indexOf(cur);
  const baseIdx = curIdx >= 0 ? curIdx : PDF_ZOOM_STEPS.indexOf(100);
  const nextIdx = Math.max(0, Math.min(PDF_ZOOM_STEPS.length - 1, baseIdx + delta));
  const next = PDF_ZOOM_STEPS[nextIdx];
  applyPdfZoom(next, true);
  if (nextIdx === baseIdx) {
    toast((delta > 0 ? '已是最大缩放（' : '已是最小缩放（') + effectivePdfZoom() + '%）');
  } else {
    toast('PDF 缩放：' + effectivePdfZoom() + '%');
  }
  return next;
}

export function stepFont(delta) {
  if (document.body.classList.contains('pdf-view')) {
    return stepPdfZoom(delta);
  }
  const cur = parseInt(localStorage.getItem(LS.font) || '18', 10);
  const curIdx = FONT_STEPS.indexOf(cur);
  const baseIdx = curIdx >= 0 ? curIdx : FONT_STEPS.indexOf(18);
  const nextIdx = Math.max(0, Math.min(FONT_STEPS.length - 1, baseIdx + delta));
  const next = FONT_STEPS[nextIdx];
  applyFont(next);
  if (nextIdx === baseIdx) {
    toast((delta > 0 ? '已是最大字号（' : '已是最小字号（') + next + 'px）');
  } else {
    toast('字号：' + next + 'px');
  }
  return next;
}

export function applyWide(wide) {
  document.body.classList.toggle('wide', !!wide);
  localStorage.setItem(LS.wide, wide ? '1' : '0');
}

export function toggleWide() {
  applyWide(!document.body.classList.contains('wide'));
  toast(document.body.classList.contains('wide') ? '已切换为全宽' : '已切换为阅读宽度');
}

export function applyTocOff(off) {
  const isOff = !!off;
  document.body.classList.toggle('toc-off', isOff);
  localStorage.setItem(LS.tocOff, isOff ? '1' : '0');
  const btnToc = $('#btn-toc');
  if (btnToc && typeof btnToc.setAttribute === 'function') {
    btnToc.setAttribute('aria-expanded', isOff ? 'false' : 'true');
  }
  const btnExpand = $('#btn-toc-expand');
  if (btnExpand && typeof btnExpand.setAttribute === 'function') {
    btnExpand.setAttribute('aria-expanded', isOff ? 'false' : 'true');
  }
}

export function initPrefs() {
  const theme = localStorage.getItem(LS.theme) || 'light';
  applyTheme(theme);

  let size = parseInt(localStorage.getItem(LS.font) || '18', 10);
  if (FONT_STEPS.indexOf(size) < 0) size = 18;
  applyFont(size);

  let zoom = parseInt(localStorage.getItem(LS.pdfZoom) || '100', 10);
  if (PDF_ZOOM_STEPS.indexOf(zoom) < 0) zoom = 100;
  state.pdfZoom = zoom;

  const native = window.readerNative;
  if (native && typeof native.systemTextScale === 'function') {
    Promise.resolve(native.systemTextScale())
      .then((s) => applySystemTextScale(s))
      .catch(() => {});
  }

  applyWide(localStorage.getItem(LS.wide) === '1');
  applyTocOff(localStorage.getItem(LS.tocOff) === '1');

  const btnTheme = $('#btn-theme');
  if (btnTheme) {
    btnTheme.addEventListener('click', () => {
      applyTheme(document.body.dataset.theme === 'dark' ? 'light' : 'dark');
    });
  }

  const isNarrowViewport = () => typeof window.innerWidth === 'number' && window.innerWidth <= 780;
  const btnToc = $('#btn-toc');
  if (btnToc) {
    btnToc.addEventListener('click', () => {
      if (isNarrowViewport()) document.body.classList.remove('sidebar-open');
      else applyTocOff(true);
    });
  }
  const btnTocExpand = $('#btn-toc-expand');
  if (btnTocExpand) {
    btnTocExpand.addEventListener('click', () => {
      if (isNarrowViewport()) document.body.classList.toggle('sidebar-open');
      else applyTocOff(false);
    });
  }
}

/* ---------------------------------------------------------------- 文件打开 / 视图菜单 */

export function initNav() {
  const native = window.readerNative;

  // 菜单「打开文件…」、第二个实例、双击关联文件：主进程把路径推过来
  if (native && native.onOpenFile) {
    native.onOpenFile((p) => { if (p && typeof actions.openPath === 'function') actions.openPath(p); });
  }

  // 菜单「视图」里的阅读控制动作（字号、宽度、翻译设置）
  if (native && native.onViewAction) {
    native.onViewAction((action) => {
      if (action === 'font-inc') stepFont(1);
      else if (action === 'font-dec') stepFont(-1);
      else if (action === 'toggle-width') toggleWide();
      else if (action === 'translate-settings' && typeof actions.openTranslateSettings === 'function') {
        actions.openTranslateSettings(false);
      }
    });
  }

  // 从资源管理器直接把文件拖进窗口
  window.addEventListener('dragover', (e) => {
    if (!e.dataTransfer) return;
    // 不 preventDefault 的话 Electron 会尝试把文件当页面导航，窗口会白屏
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('drop', (e) => {
    const dt = e.dataTransfer;
    if (!dt || !dt.files || !dt.files.length) return;
    e.preventDefault();
    const file = dt.files[0];
    let p = '';
    try {
      p = native && native.pathForFile ? native.pathForFile(file) : '';
    } catch (_) {
      p = '';
    }
    if (p && typeof actions.openPath === 'function') {
      actions.openPath(p);
      return;
    }
    // 纯浏览器模式无法读取真实路径，直接走本地 File API 预览
    if (file && typeof actions.openWebLocalFile === 'function') {
      actions.openWebLocalFile(file);
      return;
    }
    toast('无法读取拖入文件的路径，请改用「文件 → 打开文件…」', 'err');
  });

  // Electron 下「打开文件」与「视图」设置统一在原生导航栏菜单中；
  // 纯浏览器模式没有原生菜单栏，顶栏展示简洁的「打开文件」与「视图 ▾」下拉作为替代。
  const isElectron = Boolean(native && native.isElectron);
  const btnWebOpenFile = $('#btn-web-open-file');
  const webViewMenu = $('#web-view-menu');
  const btnWebViewMenu = $('#btn-web-view-menu');
  const webViewDropdown = $('#web-view-dropdown');
  const btnWebFontInc = $('#btn-web-font-inc');
  const btnWebFontDec = $('#btn-web-font-dec');
  const btnWebWidth = $('#btn-web-width');
  const btnWebTranslateSettings = $('#btn-web-translate-settings');
  const webFileInput = $('#web-file-input');

  const closeWebViewMenu = () => {
    if (webViewDropdown) webViewDropdown.hidden = true;
    if (btnWebViewMenu && typeof btnWebViewMenu.setAttribute === 'function') {
      btnWebViewMenu.setAttribute('aria-expanded', 'false');
    }
  };

  if (btnWebOpenFile) btnWebOpenFile.hidden = isElectron;
  if (webViewMenu) webViewMenu.hidden = isElectron;

  if (!isElectron) {
    if (btnWebOpenFile) {
      btnWebOpenFile.addEventListener('click', () => {
        closeWebViewMenu();
        if (webFileInput) {
          webFileInput.value = '';
          webFileInput.click();
        }
      });
    }
    if (webViewMenu && btnWebViewMenu && webViewDropdown) {
      btnWebViewMenu.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextOpen = Boolean(webViewDropdown.hidden);
        webViewDropdown.hidden = !nextOpen;
        if (typeof btnWebViewMenu.setAttribute === 'function') {
          btnWebViewMenu.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
        }
      });
      if (btnWebFontInc) {
        btnWebFontInc.addEventListener('click', () => { closeWebViewMenu(); stepFont(1); });
      }
      if (btnWebFontDec) {
        btnWebFontDec.addEventListener('click', () => { closeWebViewMenu(); stepFont(-1); });
      }
      if (btnWebWidth) {
        btnWebWidth.addEventListener('click', () => { closeWebViewMenu(); toggleWide(); });
      }
      if (btnWebTranslateSettings) {
        btnWebTranslateSettings.addEventListener('click', () => {
          closeWebViewMenu();
          if (typeof actions.openTranslateSettings === 'function') actions.openTranslateSettings(false);
        });
      }
      document.addEventListener('click', (e) => {
        if (webViewDropdown.hidden) return;
        if (typeof webViewMenu.contains === 'function' && webViewMenu.contains(e.target)) return;
        closeWebViewMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !webViewDropdown.hidden) closeWebViewMenu();
      });
    }
  }
  if (webFileInput) {
    webFileInput.addEventListener('change', () => {
      const f = webFileInput.files && webFileInput.files[0];
      if (f && typeof actions.openWebLocalFile === 'function') actions.openWebLocalFile(f);
    });
  }
}
