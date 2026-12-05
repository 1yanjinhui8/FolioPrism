'use strict';

/**
 * 翻译模块总装入口（服务端）
 *
 * 职责分层（严格单向依赖，零循环引用）：
 *   - 底座层：http.js（网络工具）、config.js（目录/语言/配置/加密）、runtime.js（探测/子进程/任务/缓存清理）
 *   - 业务层：engines.js（文本翻译/查词/语言检测）、tts.js（Edge TTS）、pdf.js（PDF 抽取与 pdf2zh）、installer.js（uv 安装）
 *   - 脚本层：python/tts_worker.py、python/pdf2zh_wrapper.py、python/pdf_pages_extract.py
 *
 * 各子模块均以无状态工厂函数实现，每次加载本入口时实例化一套独立上下文，
 * 确保单元测试仅清除本入口 require.cache 即可完整重置状态。
 */

const { createConfig } = require('./config');
const { createRuntime } = require('./runtime');
const { createEngines } = require('./engines');
const { createTts } = require('./tts');
const { createPdf, PDF2ZH_WRAPPER_SCRIPT } = require('./pdf');
const { createInstaller } = require('./installer');

let runtime = null;
let pdf = null;

const configStore = createConfig({
  onConfigChange: () => {
    if (runtime) runtime.invalidateToolCache();
  },
});

runtime = createRuntime({
  configStore,
  getActivePdfJob: () => (pdf ? pdf.getActivePdfJob() : null),
});

const engines = createEngines({ configStore });
const tts = createTts({ configStore, runtime });
pdf = createPdf({ configStore, runtime, detectLanguage: engines.detectLanguage });
const installer = createInstaller({ configStore, runtime, tts });

function killAllChildren() {
  installer.abortActiveInstallJob();
  pdf.abortActivePdfJob();
  tts.resetTtsWorker();
  runtime.killTrackedChildren();
}

runtime.scheduleCachePrune();

module.exports = {
  APP_DIR: configStore.APP_DIR,
  PDF_CACHE_DIR: configStore.PDF_CACHE_DIR,
  TTS_CACHE_DIR: configStore.TTS_CACHE_DIR,
  publicConfig: configStore.publicConfig,
  updateConfig: configStore.updateConfig,
  configureSecretStore: configStore.configureSecretStore,
  status: runtime.status,
  translateTexts: engines.translateTexts,
  dictLookup: engines.dictLookup,
  synthesizeSpeech: tts.synthesizeSpeech,
  streamSpeech: tts.streamSpeech,
  warmTtsWorker: tts.warmTtsWorker,
  pickVoice: tts.pickVoice,
  extractPdfText: pdf.extractPdfText,
  extractPdfPages: pdf.extractPdfPages,
  detectLanguage: engines.detectLanguage,
  detectPdfLanguage: pdf.detectPdfLanguage,
  startPdfTranslate: pdf.startPdfTranslate,
  cachedPdf: pdf.cachedPdf,
  currentPdfJob: pdf.currentPdfJob,
  cancelPdfJob: pdf.cancelPdfJob,
  killAllChildren,
  outputUrls: pdf.outputUrls,
  getPdfFile: pdf.getPdfFile,
  getJob: runtime.getJob,
  startInstall: installer.startInstall,
  engineInfo: runtime.engineInfo,
  findUv: runtime.findUv,
  findPdf2zh: runtime.findPdf2zh,
  findPdf2zhPython: runtime.findPdf2zhPython,
  findEdgeTts: runtime.findEdgeTts,
  findEdgeTtsPython: runtime.findEdgeTtsPython,
  invalidateToolCache: runtime.invalidateToolCache,
  validatePdfLanguages: pdf.validatePdfLanguages,
  parseGoogleBody: engines.parseGoogleBody,
  resolveDataBaseDir: configStore.resolveDataBaseDir,
  PDF2ZH_WRAPPER_SCRIPT,
};
