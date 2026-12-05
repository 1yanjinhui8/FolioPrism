/* ==========================================================================
   FolioPrism（棱阅）—— 本地 PDF.js 按需加载与结构化分页文本抽取
   ========================================================================== */

import { actions } from '../core/state.js';
import { rawUrl } from '../core/api.js';
import { lib, grabLib } from '../core/libs.js';

let pdfjsLoadPromise = null;

/** 按需加载本地 vendor/pdf.min.mjs，并配置本地 worker 路径 */
export async function loadPdfJs() {
  if (lib.pdfjs) return lib.pdfjs;
  const preloaded = grabLib('pdfjs');
  if (preloaded) {
    lib.pdfjs = preloaded;
  } else {
    if (!pdfjsLoadPromise) {
      pdfjsLoadPromise = (async () => {
        try {
          const mod = await import('/vendor/pdf.min.mjs');
          const cand = mod && (mod.getDocument ? mod : mod.default || null);
          const resolved = cand && typeof cand.getDocument === 'function' ? cand : null;
          if (!resolved) pdfjsLoadPromise = null;
          return resolved;
        } catch (_) {
          pdfjsLoadPromise = null;
          return null;
        }
      })();
    }
    lib.pdfjs = await pdfjsLoadPromise;
  }
  if (
    lib.pdfjs &&
    lib.pdfjs.GlobalWorkerOptions &&
    !lib.pdfjs.GlobalWorkerOptions.workerSrc
  ) {
    lib.pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      '/vendor/pdf.worker.min.mjs',
      location.origin
    ).toString();
  }
  return lib.pdfjs;
}

/** 使用本地 PDF.js 与 FolioPdfLayout 抽取结构化分页，解耦后端 pdf2zh/fitz */
export async function extractPdfPagesLocal(filePath) {
  const layout = window.FolioPdfLayout;
  if (!layout || typeof layout.extractPageBlocks !== 'function') return null;
  const pdfjs = await loadPdfJs();
  if (!pdfjs || typeof pdfjs.getDocument !== 'function') return null;

  const res = await fetch(rawUrl(filePath));
  if (!res.ok) {
    throw Object.assign(new Error('HTTP ' + res.status), { status: res.status, requestUrl: rawUrl(filePath) });
  }
  const buf = await res.arrayBuffer();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf),
    cMapUrl: new URL('/vendor/pdfjs-cmaps/', location.origin).toString(),
    cMapPacked: true,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  });
  const pdfDoc = await task.promise;
  const pages = [];
  try {
    const total = Number(pdfDoc.numPages) || 0;
    for (let p = 1; p <= total; p++) {
      const page = await pdfDoc.getPage(p);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        pages.push(layout.extractPageBlocks(tc && tc.items ? tc.items : [], viewport, p));
      } finally {
        if (page && typeof page.cleanup === 'function') {
          try { page.cleanup(); } catch (_) {}
        }
      }
    }
  } finally {
    try {
      if (pdfDoc && typeof pdfDoc.cleanup === 'function') await pdfDoc.cleanup();
    } catch (_) {}
    try {
      if (pdfDoc && typeof pdfDoc.destroy === 'function') await pdfDoc.destroy();
      else if (task && typeof task.destroy === 'function') await task.destroy();
    } catch (_) {}
  }

  const sample = pages
    .slice(0, 2)
    .map((pg) => (pg.blocks || []).map((b) => b.text).join(' '))
    .join(' ')
    .slice(0, 4000);
  const lang = typeof actions.guessDocLang === 'function' ? actions.guessDocLang(sample) : '';

  return {
    path: filePath,
    pageCount: pages.length,
    pages,
    lang,
    sample,
    source: 'pdfjs',
  };
}
