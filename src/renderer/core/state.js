/* ==========================================================================
   FolioPrism（棱阅）—— 全局状态、常量、跨层动作桥接与媒体/滚动生命周期
   ========================================================================== */

import { $$ } from './dom.js';

export const state = {
  config: null,
  root: null,
  currentFile: null,
  tocLinks: [],
  lightboxItems: [],
  lightboxIndex: 0,
  scale: 1,
  tx: 0,
  ty: 0,
  translatable: false,
  docLang: '',
  activeBlobUrl: '',
  activeBlobUrls: [],
  isWebLocalFile: false,
  systemTextScale: 1,
  pdfZoom: 100,
  onPdfZoomChanged: null,
  onPdfConfigChanged: null,
  pdfFlow: null
};

export const LS = {
  theme: 'media-reader/theme',
  font: 'media-reader/font',
  pdfZoom: 'media-reader/pdfZoom',
  wide: 'media-reader/wide',
  tocOff: 'media-reader/tocOff',
  lastRoot: 'media-reader/lastRoot',
  lastFile: 'media-reader/lastFile',
  scroll: 'media-reader/scroll',
  bilingual: 'media-reader/bilingualMode',
  continueFiles: 'media-reader/continueFiles',
  video: 'media-reader/videoProgress'
};

export const FONT_STEPS = [16, 17, 18, 20, 22];
export const PDF_ZOOM_STEPS = [75, 90, 100, 115, 130, 150, 175, 200];

/** 支持的原文/译文语言（与 translator.js 保持一致） */
export const LANGS = [
  { code: 'zh-CN', name: '简体中文' },
  { code: 'zh-TW', name: '繁體中文' },
  { code: 'en', name: 'English' },
  { code: 'ja', name: '日本語' },
  { code: 'ko', name: '한국어' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'pt', name: 'Português' },
  { code: 'ru', name: 'Русский' },
  { code: 'it', name: 'Italiano' },
  { code: 'ar', name: 'العربية' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'th', name: 'ไทย' },
  { code: 'vi', name: 'Tiếng Việt' },
  { code: 'id', name: 'Bahasa Indonesia' },
  { code: 'tr', name: 'Türkçe' },
  { code: 'nl', name: 'Nederlands' },
  { code: 'pl', name: 'Polski' }
];

export const VOICE_BY_LANG = {
  'zh-CN': 'zh-CN-XiaoxiaoNeural',
  'zh-TW': 'zh-TW-HsiaoChenNeural',
  en: 'en-US-AriaNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  fr: 'fr-FR-DeniseNeural',
  de: 'de-DE-TanjaNeural',
  es: 'es-ES-ElviraNeural',
  pt: 'pt-BR-FranciscaNeural',
  ru: 'ru-RU-SvetlanaNeural',
  it: 'it-IT-ElsaNeural',
  ar: 'ar-SA-ZariyahNeural',
  hi: 'hi-IN-SwaraNeural',
  th: 'th-TH-PremwadeeNeural',
  vi: 'vi-VN-HoaiMyNeural',
  id: 'id-ID-GadisNeural',
  tr: 'tr-TR-EmelNeural',
  nl: 'nl-NL-ColetteNeural',
  pl: 'pl-PL-ZofiaNeural'
};

export const LATIN_TTS_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'pl', 'tr', 'vi', 'id']);

/** PDF 文本与结构化分页缓存（流式阅读与全文朗读共享） */
export const pdfTextCache = new Map();
export const pdfPagesCache = new Map();
export const PDF_TEXT_TTL = 30 * 60 * 1000;

/** 翻译与语音运行时配置（由 settings 加载写入，bilingual 与 tts 只读消费） */
export const runtimeCfg = {
  trans: null,
  tts: {
    voiceEn: 'en-US-AriaNeural',
    voiceZh: 'zh-CN-XiaoxiaoNeural',
    rate: 0
  }
};

/**
 * 跨层动作桥接表：由 app.js 统一注册上层交互回调，
 * 使 renderers/ 与 core/ 无需反向 import features/ 或 app.js，彻底避免循环依赖。
 */
export const actions = Object.create(null);

export function registerActions(map) {
  Object.assign(actions, map || {});
}

/** 每次 openFile 自增；异步渲染回来时用它判断自己是否已经过期 */
let openSeq = 0;

export function getOpenSeq() {
  return openSeq;
}

export function nextOpenSeq() {
  openSeq += 1;
  return openSeq;
}

export function registerBlobUrl(url) {
  if (url) state.activeBlobUrls.push(url);
  return url;
}

export function revokeActiveBlobUrl() {
  if (state.activeBlobUrl) {
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(state.activeBlobUrl);
      }
    } catch (_) { /* ignore */ }
    state.activeBlobUrl = '';
  }
  if (state.activeBlobUrls.length) {
    for (const u of state.activeBlobUrls) {
      try {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(u);
        }
      } catch (_) { /* ignore */ }
    }
    state.activeBlobUrls.length = 0;
  }
}

export function cleanupActiveMedia() {
  $$('#content video, #content audio').forEach((m) => {
    try {
      if (typeof m.pause === 'function') m.pause();
      m.removeAttribute('src');
      if (typeof m.load === 'function') m.load();
    } catch (_) { /* ignore */ }
  });
  revokeActiveBlobUrl();
}

/* ---------------------------------------------------- 阅读位置记忆 */

const SCROLL_MAX_FILES = 200;

export function readScrollMap() {
  try {
    const m = JSON.parse(localStorage.getItem(LS.scroll) || '{}');
    return m && typeof m === 'object' ? m : {};
  } catch (_) {
    return {};
  }
}

/** 记下某个文件读到的位置（用比例，字号/窗口变化后仍然对得上） */
export function saveScroll(filePath) {
  if (!filePath) return;
  const doc = document.documentElement;
  const max = doc.scrollHeight - doc.clientHeight;
  const ratio = max > 0 ? Math.min(1, Math.max(0, (window.scrollY || 0) / max)) : 0;
  const map = readScrollMap();
  map[filePath] = Math.round(ratio * 1000) / 1000;
  const keys = Object.keys(map);
  if (keys.length > SCROLL_MAX_FILES) {
    // 只保留最近写入的一些，避免 localStorage 无限增长
    keys.slice(0, keys.length - SCROLL_MAX_FILES).forEach((k) => { delete map[k]; });
  }
  try { localStorage.setItem(LS.scroll, JSON.stringify(map)); } catch (_) { /* ignore */ }
  if (typeof actions.touchContinue === 'function') actions.touchContinue(filePath, map[filePath]);
}

export function restoreScroll(filePath) {
  let ratio = null;
  if (filePath) {
    const v = readScrollMap()[filePath];
    if (typeof v === 'number' && v > 0) ratio = v;
  }
  // 页面全局开了 scroll-behavior: smooth，恢复位置必须用 instant，
  // 否则会从顶部慢慢滚过去，看起来像「没恢复」
  if (ratio == null) {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    if (typeof actions.updateProgress === 'function') actions.updateProgress();
    return 0;
  }
  const doc = document.documentElement;
  const max = doc.scrollHeight - doc.clientHeight;
  const top = Math.round(ratio * Math.max(0, max));
  window.scrollTo({ top, left: 0, behavior: 'instant' });
  if (typeof actions.updateProgress === 'function') actions.updateProgress();
  return top;
}
