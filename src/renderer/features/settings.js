/* ==========================================================================
   FolioPrism（棱阅）—— 翻译与语音设置弹窗、API Key 加密状态 UI 与引擎独立安装
   ========================================================================== */

import { $, escapeHtml, extOf, toast } from '../core/dom.js';
import { state, LANGS, runtimeCfg, actions } from '../core/state.js';
import { api, apiPost } from '../core/api.js';

let installInFlight = false;
let installPollTimer = null;
let installTargetInFlight = 'all';
let translateStatusPromise = null;

function toggleOpenAIBlock() {
  const box = $('#tm-openai');
  if (box) box.hidden = $('#tm-service').value !== 'openai';
}

function normalizeInstallTarget(target) {
  return target === 'pdf2zh' || target === 'edge-tts' || target === 'all' ? target : 'all';
}

function setInstallButtonsDisabled(disabled) {
  const flag = !!disabled;
  const btnPdf = $('#tm-install');
  const btnTts = $('#tm-install-tts');
  if (btnPdf) btnPdf.disabled = flag;
  if (btnTts) btnTts.disabled = flag;
}

function setInstallStatusBadges(wantPdf, wantTts, text, cls) {
  const st = $('#tm-engine-status');
  const ts = $('#tm-tts-status');
  if (wantPdf && st) {
    st.className = cls;
    st.textContent = text;
  }
  if (wantTts && ts) {
    ts.className = cls;
    ts.textContent = text;
  }
}

function renderEngineStatus(engine) {
  const eng = engine || {};
  const st = $('#tm-engine-status');
  const pathEl = $('#tm-engine-path');
  if (st) {
    st.className = 'tm-status ' + (eng.available ? 'ok' : 'err');
    st.textContent = eng.available ? '已安装' : '未安装';
  }
  if (pathEl) pathEl.textContent = eng.path || '';

  const ts = $('#tm-tts-status');
  if (ts) {
    const ok = !!(eng.tts && eng.tts.available);
    ts.className = 'tm-status ' + (ok ? 'ok' : 'err');
    ts.textContent = ok ? '已安装' : '未安装';
    ts.title = (eng.tts && eng.tts.path) || '';
  }

  if (installInFlight) {
    setInstallStatusBadges(
      installTargetInFlight === 'all' || installTargetInFlight === 'pdf2zh',
      installTargetInFlight === 'all' || installTargetInFlight === 'edge-tts',
      '安装中…',
      'tm-status'
    );
  }
}

async function refreshEngineStatus() {
  try {
    const s = await api('/api/translate/status');
    renderEngineStatus(s.engine);
    return s;
  } catch (_) {
    return null;
  }
}

function renderApiKeyState(openaiCfg, clearedNotice) {
  const o = openaiCfg || {};
  const hasKey = !!o.hasKey;
  const encAvail = typeof o.encryptionAvailable === 'boolean'
    ? o.encryptionAvailable
    : Boolean(window.readerNative && window.readerNative.isElectron);
  const storage = o.keyStorage || (hasKey ? (encAvail ? 'encrypted' : 'plain') : 'none');
  const canClear = hasKey || storage === 'locked' || storage === 'unreadable';

  const keyInput = $('#tm-key');
  if (keyInput) {
    keyInput.value = '';
    if (hasKey) {
      keyInput.placeholder = '已保存（留空表示保持不变）';
    } else if (storage === 'locked') {
      keyInput.placeholder = '桌面端已加密保存（留空保留原密文，输入可覆盖）';
    } else if (storage === 'unreadable') {
      keyInput.placeholder = '原加密 Key 无法解密，请重新输入';
    } else {
      keyInput.placeholder = 'sk-…（只保存在本机）';
    }
  }

  const stateEl = $('#tm-key-state');
  if (stateEl) {
    let msg = '';
    let warn = false;
    if (clearedNotice && storage === 'none') {
      msg = encAvail
        ? '已清除保存的 Key。再次保存将通过系统级加密存储。'
        : '已清除保存的 Key。当前为纯浏览器模式，再次保存将以明文写入本机 config.json。';
      warn = !encAvail;
    } else if (storage === 'encrypted') {
      msg = 'Key 已通过系统级加密保存在本机，接口不会回传明文。';
    } else if (storage === 'locked') {
      msg = '检测到桌面端系统加密保存的 Key，纯浏览器模式无法解密；请改用桌面端，或在此重新输入（纯浏览器模式将以明文保存）。';
      warn = true;
    } else if (storage === 'unreadable') {
      msg = '已保存的加密 Key 无法解密（可能更换了系统用户或设备），请重新输入或清除。';
      warn = true;
    } else if (storage === 'plain') {
      msg = '当前为明文存储模式（纯浏览器或系统加密不可用），Key 以明文保存在本机 config.json，接口不会回传明文。';
      warn = true;
    } else if (encAvail) {
      msg = 'Key 将通过系统级加密保存在本机，不会通过接口返回。';
    } else {
      msg = '纯浏览器模式下系统加密不可用，保存的 Key 将以明文写入本机 config.json（建议使用桌面端）。';
      warn = true;
    }
    stateEl.textContent = msg;
    if (stateEl.classList && typeof stateEl.classList.toggle === 'function') {
      stateEl.classList.toggle('tm-hint-warn', warn);
    }
  }

  if ($('#tm-key-clear')) $('#tm-key-clear').disabled = !canClear;
}

function fillLangSelects() {
  const src = $('#tm-src-lang');
  const tgt = $('#tm-tgt-lang');
  if (src && !src.options.length) {
    src.innerHTML =
      '<option value="auto">自动检测</option>' +
      LANGS.map((l) => '<option value="' + l.code + '">' + escapeHtml(l.name) + '</option>').join('');
  }
  if (tgt && !tgt.options.length) {
    tgt.innerHTML = LANGS.map(
      (l) => '<option value="' + l.code + '">' + escapeHtml(l.name) + '</option>'
    ).join('');
  }
}

export async function openTranslateSettings(autoInstall) {
  let st = null;
  try {
    st = await api('/api/translate/status');
  } catch (e) {
    toast('读取翻译设置失败：' + e.message, 'err');
    return;
  }
  runtimeCfg.trans = st.config;
  const transCfg = runtimeCfg.trans;
  const svc = transCfg.service;
  $('#tm-service').value = svc === 'openai' || svc === 'google' ? svc : 'bing';
  $('#tm-base').value = (transCfg.openai && transCfg.openai.baseUrl) || '';
  // 接口不再回传明文 Key：留空表示沿用已保存的值
  renderApiKeyState(transCfg.openai, false);
  $('#tm-model').value = (transCfg.openai && transCfg.openai.model) || '';
  fillLangSelects();
  $('#tm-src-lang').value = transCfg.sourceLang || 'auto';
  if (!$('#tm-src-lang').value) $('#tm-src-lang').value = 'auto';
  $('#tm-tgt-lang').value = transCfg.targetLang || 'zh-CN';
  if (!$('#tm-tgt-lang').value) $('#tm-tgt-lang').value = 'zh-CN';

  const t = transCfg.tts || {};
  $('#tm-voice-en').value = t.voiceEn || 'en-US-AriaNeural';
  if (!$('#tm-voice-en').value) $('#tm-voice-en').value = 'en-US-AriaNeural';
  $('#tm-voice-zh').value = t.voiceZh || 'zh-CN-XiaoxiaoNeural';
  if (!$('#tm-voice-zh').value) $('#tm-voice-zh').value = 'zh-CN-XiaoxiaoNeural';
  $('#tm-datadir').textContent = transCfg.dataDir || '';
  toggleOpenAIBlock();
  renderEngineStatus(st.engine);
  const logEl = $('#tm-log');
  if (!installInFlight && logEl) {
    logEl.hidden = true;
    logEl.textContent = '';
  }
  setInstallButtonsDisabled(installInFlight);
  $('#trans-modal').hidden = false;
  if (!installInFlight) {
    if (autoInstall === 'edge-tts') {
      if (!(st.engine && st.engine.tts && st.engine.tts.available)) {
        startEngineInstall('edge-tts');
      }
    } else if (autoInstall && !(st.engine && st.engine.available)) {
      const autoTarget = st.engine && st.engine.tts && st.engine.tts.available ? 'pdf2zh' : 'all';
      startEngineInstall(autoTarget);
    }
  }
}

export function closeTranslateSettings() {
  $('#trans-modal').hidden = true;
}

export async function saveTranslateSettings() {
  const prevCfg = runtimeCfg.trans;
  const oldTarget = (prevCfg && prevCfg.targetLang) || 'zh-CN';
  const oldSource = (prevCfg && prevCfg.sourceLang) || 'auto';
  const oldService = (prevCfg && prevCfg.service) || 'bing';
  const hasKey = !!(prevCfg && prevCfg.openai && prevCfg.openai.hasKey);
  const typedKey = ($('#tm-key').value || '').trim();

  const openaiPatch = {
    baseUrl: ($('#tm-base').value || '').trim(),
    model: ($('#tm-model').value || '').trim()
  };
  // 留空 = 不修改已保存的 Key；要清除请点「清除已保存的 Key」
  if (typedKey) openaiPatch.apiKey = typedKey;

  const patch = {
    sourceLang: $('#tm-src-lang').value || 'auto',
    targetLang: $('#tm-tgt-lang').value || 'zh-CN',
    service: $('#tm-service').value,
    openai: openaiPatch,
    tts: {
      voiceEn: $('#tm-voice-en').value,
      voiceZh: $('#tm-voice-zh').value
    }
  };
  try {
    const saved = await apiPost('/api/translate/config', patch);
    if (saved && saved.openai) {
      runtimeCfg.trans = saved;
    } else {
      runtimeCfg.trans = Object.assign({}, prevCfg, patch, {
        openai: Object.assign({}, (prevCfg && prevCfg.openai) || {}, {
          baseUrl: openaiPatch.baseUrl,
          model: openaiPatch.model,
          hasKey: hasKey || !!typedKey
        })
      });
    }
    renderApiKeyState(runtimeCfg.trans.openai, false);
    runtimeCfg.tts = Object.assign({}, runtimeCfg.tts, patch.tts);

    const changedLangOrSvc =
      patch.targetLang !== oldTarget ||
      patch.sourceLang !== oldSource ||
      patch.service !== oldService;
    if (changedLangOrSvc) {
      if (typeof actions.stopTts === 'function') actions.stopTts();
      if (typeof actions.resetBilingualAfterConfigChange === 'function') {
        actions.resetBilingualAfterConfigChange();
      }
      state.docLang = '';
      if (patch.sourceLang !== 'auto') state.docLang = patch.sourceLang;
      else if (typeof actions.detectDocLanguage === 'function') {
        actions.detectDocLanguage($('#content').textContent, state.currentFile);
      }
      if (typeof state.onPdfConfigChanged === 'function') {
        state.onPdfConfigChanged();
        toast('翻译设置已保存，请重新点「双语翻译」生成对应译文');
      } else {
        toast('语言设置已保存，重新点「双语」即可生成新译文');
      }
    } else {
      toast('翻译与语音设置已保存');
    }
    closeTranslateSettings();
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
  }
}

export async function startEngineInstall(target = 'all') {
  const normTarget = normalizeInstallTarget(target);
  if (installInFlight) {
    setInstallButtonsDisabled(true);
    return;
  }
  const wantPdf = normTarget === 'all' || normTarget === 'pdf2zh';
  const wantTts = normTarget === 'all' || normTarget === 'edge-tts';
  const log = $('#tm-log');
  if (installPollTimer) {
    clearTimeout(installPollTimer);
    installPollTimer = null;
  }
  installInFlight = true;
  installTargetInFlight = normTarget;
  setInstallButtonsDisabled(true);
  if (log) {
    log.hidden = false;
    log.textContent = '正在启动安装…';
  }
  setInstallStatusBadges(wantPdf, wantTts, '安装中…', 'tm-status');
  try {
    const r = await apiPost('/api/pdf-engine/install', { target: normTarget });
    if (!r || !r.job || !r.job.id) throw new Error('无效的安装任务响应');
    pollInstall(r.job.id, normTarget);
  } catch (e) {
    installInFlight = false;
    setInstallButtonsDisabled(false);
    if (log) {
      log.hidden = false;
      log.textContent = e && e.message ? e.message : String(e || '安装失败');
    }
    const isBusy = !!(e && (e.status === 409 || (e.data && e.data.code === 'install-busy')));
    if (isBusy) {
      toast((e && e.message) || '已有安装任务正在运行，请等待完成', 'warn');
      await refreshEngineStatus();
      return;
    }
    setInstallStatusBadges(wantPdf, wantTts, '安装失败', 'tm-status err');
    toast('安装失败：' + (e && e.message ? e.message : String(e || '')), 'err');
  }
}

async function pollInstall(jobId, target) {
  const fallbackTarget = normalizeInstallTarget(target);
  const log = $('#tm-log');
  try {
    const r = await api('/api/pdf-translate/status', { id: jobId });
    const job = r && r.job;
    if (!job) throw new Error('无效的安装任务状态');
    const meta = job.meta || {};
    const effTarget = normalizeInstallTarget(meta.target || fallbackTarget);
    const wantPdf = effTarget === 'all' || effTarget === 'pdf2zh';
    const wantTts = effTarget === 'all' || effTarget === 'edge-tts';
    const results = meta.results || {};
    installTargetInFlight = effTarget;

    if (log) {
      log.hidden = false;
      log.textContent = (job.log || []).join('\n');
      log.scrollTop = log.scrollHeight;
    }
    if (job.status === 'running') {
      setInstallStatusBadges(wantPdf, wantTts, '安装中…', 'tm-status');
      installPollTimer = setTimeout(() => pollInstall(jobId, effTarget), 1500);
      return;
    }

    installPollTimer = null;
    installInFlight = false;
    setInstallButtonsDisabled(false);

    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight) {
      const st = $('#tm-engine-status');
      const ts = $('#tm-tts-status');
      if (wantPdf && st) {
        const pdfOk = results.pdf2zh ? !!results.pdf2zh.ok : job.status === 'done';
        st.className = 'tm-status ' + (pdfOk ? 'ok' : 'err');
        st.textContent = pdfOk ? '已安装' : '安装失败';
      }
      if (wantTts && ts) {
        const ttsOk = results.edgeTts ? !!results.edgeTts.ok : job.status === 'done';
        ts.className = 'tm-status ' + (ttsOk ? 'ok' : 'err');
        ts.textContent = ttsOk ? '已安装' : '安装失败';
      }
    }

    if (job.status === 'done') {
      if (effTarget === 'edge-tts') toast('语音朗读引擎安装完成');
      else if (effTarget === 'pdf2zh') toast('PDF 翻译引擎安装完成');
      else toast('PDF 翻译引擎与语音引擎安装完成');
    } else if (meta.partial) {
      const pdfOk = !!(results.pdf2zh && results.pdf2zh.ok);
      const ttsOk = !!(results.edgeTts && results.edgeTts.ok);
      if (!pdfOk && ttsOk) {
        toast('PDF 引擎安装失败，但语音引擎已安装就绪（详情见日志）', 'warn');
      } else if (pdfOk && !ttsOk) {
        toast('语音引擎安装失败，但 PDF 引擎已安装就绪（详情见日志）', 'warn');
      } else {
        toast('部分引擎安装失败，详情见日志', 'warn');
      }
    } else if (effTarget === 'edge-tts') {
      toast('语音引擎安装失败，详情见日志', 'err');
    } else if (effTarget === 'pdf2zh') {
      toast('PDF 引擎安装失败，详情见日志', 'err');
    } else {
      toast('安装失败，详情见日志', 'err');
    }
  } catch (e) {
    installPollTimer = null;
    installInFlight = false;
    setInstallButtonsDisabled(false);
    const refreshed = await refreshEngineStatus();
    if (!refreshed && !installInFlight) {
      setInstallStatusBadges(
        fallbackTarget === 'all' || fallbackTarget === 'pdf2zh',
        fallbackTarget === 'all' || fallbackTarget === 'edge-tts',
        '安装失败',
        'tm-status err'
      );
    }
    toast('安装状态获取失败：' + (e && e.message ? e.message : String(e || '')), 'err');
  }
}

export function loadTranslateStatus() {
  if (!translateStatusPromise) {
    translateStatusPromise = api('/api/translate/status')
      .then((s) => {
        if (s && s.config) {
          runtimeCfg.trans = s.config;
          if (s.config.tts) runtimeCfg.tts = s.config.tts;
        }
        return s;
      })
      .catch(() => null);
  }
  return translateStatusPromise;
}

export function initTranslate() {
  document.body.classList.add('trans-off');
  fillLangSelects();
  loadTranslateStatus();

  $('#btn-bilingual').addEventListener('click', () => {
    if (!state.translatable) {
      if (extOf(state.currentFile || '') === 'pdf') {
        if (state.pdfFlow && state.pdfFlow.active) {
          state.pdfFlow.cycleView();
        } else {
          toast('PDF 可点击「流式阅读」进行逐页/逐段翻译，或点「双语翻译」生成原版双语 PDF');
        }
      } else {
        toast('当前文件不支持正文双语');
      }
      return;
    }
    const mode = typeof actions.getBiMode === 'function' ? actions.getBiMode() : 'off';
    const next = mode === 'off' ? 'dual' : mode === 'dual' ? 'zh' : 'off';
    if (typeof actions.setBilingualMode === 'function') actions.setBilingualMode(next);
  });

  const btnTransSettings = $('#btn-translate-settings');
  if (btnTransSettings) {
    btnTransSettings.addEventListener('click', () => openTranslateSettings(false));
  }
  $('.tm-close').addEventListener('click', closeTranslateSettings);
  $('.tm-backdrop').addEventListener('click', closeTranslateSettings);
  $('#tm-service').addEventListener('change', toggleOpenAIBlock);
  $('#tm-save').addEventListener('click', saveTranslateSettings);
  const btnInstallPdf = $('#tm-install');
  if (btnInstallPdf) btnInstallPdf.addEventListener('click', () => startEngineInstall('pdf2zh'));
  const btnInstallTts = $('#tm-install-tts');
  if (btnInstallTts) btnInstallTts.addEventListener('click', () => startEngineInstall('edge-tts'));

  const clearKeyBtn = $('#tm-key-clear');
  if (clearKeyBtn) {
    clearKeyBtn.addEventListener('click', async () => {
      if (clearKeyBtn.disabled) return;
      try {
        const cleared = await apiPost('/api/translate/config', { openai: { apiKey: '' } });
        if (cleared && cleared.openai) {
          runtimeCfg.trans = cleared;
        } else if (runtimeCfg.trans && runtimeCfg.trans.openai) {
          runtimeCfg.trans.openai.hasKey = false;
          runtimeCfg.trans.openai.keyStorage = 'none';
        }
        renderApiKeyState(
          (runtimeCfg.trans && runtimeCfg.trans.openai) || { hasKey: false, keyStorage: 'none' },
          true
        );
        toast('已清除保存的 API Key');
      } catch (e) {
        toast('清除失败：' + e.message, 'err');
      }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#trans-modal').hidden) closeTranslateSettings();
    if (e.key === 'Escape' && typeof actions.hideWordTip === 'function') actions.hideWordTip();
  });
}
