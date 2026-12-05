/* ==========================================================================
   FolioPrism（棱阅）—— 语音朗读核心：文本分块、音色路由、预取与多通道回放
   ========================================================================== */

import { $$ } from '../core/dom.js';
import { state, VOICE_BY_LANG, LATIN_TTS_LANGS, runtimeCfg } from '../core/state.js';
import { buildUrl } from '../core/api.js';
import { getSharedAudioCtx, createWebAudioTtsPlayer } from './tts-webaudio.js';
import {
  hasKana, hasHangul, hasHan, hasArabic, hasDevanagari, hasThai, hasCyrillic, splitSentences
} from './bilingual.js';

export const tts = {
  segments: [],
  index: -1,
  mode: 'idle', // idle | article | single
  playing: false,
  paused: false,
  loading: false,
  audio: null,
  audioBaseRate: 1, // 当前音频是按哪个速度合成的
  utterance: null,
  seq: 0,
  rate: 1,
  lastMetric: null
};

let activeSpeechSettler = null;
let prefetchAbort = null;

export function ttsClean(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** 把单句拆成不超过 maxLen 的片段：先按子句标点，再按空格/字符硬切 */
export function splitLongPiece(text, maxLen) {
  const s = ttsClean(text);
  if (!s) return [];
  if (s.length <= maxLen) return [s];

  const clauseParts = s
    .split(/([,;，；：:、—]+\s*)/)
    .reduce((acc, part, idx) => {
      if (idx % 2 === 0) {
        if (part) acc.push(part);
      } else if (acc.length) {
        acc[acc.length - 1] += part;
      } else {
        acc.push(part);
      }
      return acc;
    }, [])
    .map((p) => p.trim())
    .filter(Boolean);

  const pieces = [];
  const pushSplitWords = (seg) => {
    let rest = seg.trim();
    while (rest.length > maxLen) {
      let cut = -1;
      const minCut = Math.floor(maxLen * 0.4);
      for (let i = maxLen; i >= minCut; i--) {
        if (/\s/.test(rest[i])) {
          cut = i;
          break;
        }
      }
      if (cut <= 0) cut = maxLen;
      if (cut > 1 && cut < rest.length) {
        const prevCode = rest.charCodeAt(cut - 1);
        const nextCode = rest.charCodeAt(cut);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          cut -= 1;
        }
      }
      if (cut === 1 && rest.length >= 2) {
        const c0 = rest.charCodeAt(0);
        const c1 = rest.charCodeAt(1);
        if (c0 >= 0xd800 && c0 <= 0xdbff && c1 >= 0xdc00 && c1 <= 0xdfff) {
          cut = 2;
        }
      }
      const head = rest.slice(0, cut).trim();
      if (head) pieces.push(head);
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  };

  let buf = '';
  const joinSep = (a, b) =>
    /[A-Za-z0-9,;:\-]$/.test(a) && /^[A-Za-z0-9"'(\[]/.test(b) ? ' ' : '';
  for (const cp of clauseParts) {
    if (cp.length > maxLen) {
      if (buf) {
        pieces.push(buf);
        buf = '';
      }
      pushSplitWords(cp);
      continue;
    }
    if (!buf) {
      buf = cp;
    } else {
      const sep = joinSep(buf, cp);
      if (buf.length + sep.length + cp.length <= maxLen) {
        buf += sep + cp;
      } else {
        pieces.push(buf);
        buf = cp;
      }
    }
  }
  if (buf) pieces.push(buf);
  return pieces;
}

/**
 * 段落朗读分块：首块控制得更短（<= firstMax）以快速出声，
 * 后续块按句子打包（<= restMax <= 1000），避免超 1200 字触发 HTTP 400。
 */
export function splitTtsChunks(raw, firstMax, restMax) {
  const q = ttsClean(raw);
  if (!q) return [];
  const fMax = Math.max(40, Math.min(1000, firstMax || 160));
  const rMax = Math.max(80, Math.min(1000, restMax || 800));

  const sents = splitSentences(q).map((s) => ttsClean(s.text)).filter(Boolean);
  if (!sents.length) {
    const first = splitLongPiece(q, fMax);
    if (first.length <= 1) return first;
    return [first[0]].concat(splitLongPiece(first.slice(1).join(' '), rMax));
  }

  if (sents.length > 1 && sents[0].length < 25 && sents[0].length + 1 + sents[1].length <= fMax) {
    sents.splice(0, 2, sents[0] + ' ' + sents[1]);
  }

  const firstPieces = splitLongPiece(sents[0], fMax);
  const chunks = [firstPieces[0]];
  const tailQueue = firstPieces.slice(1).concat(sents.slice(1));

  const flat = [];
  tailQueue.forEach((p) => {
    splitLongPiece(p, rMax).forEach((sub) => flat.push(sub));
  });

  const joinSep = (a, b) =>
    /[A-Za-z0-9.,!?;:'")\]\-]$/.test(a) && /^[A-Za-z0-9"'(\[]/.test(b) ? ' ' : '';
  let cur = '';
  for (const part of flat) {
    if (!cur) {
      cur = part;
      continue;
    }
    const sep = joinSep(cur, part);
    if (cur.length + sep.length + part.length <= rMax) {
      cur += sep + part;
    } else {
      chunks.push(cur);
      cur = part;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

export function prefetchTtsUrl(text, langHint) {
  const q = ttsClean(text);
  if (!q || q.length > 1200) return;
  if (prefetchAbort) {
    try { prefetchAbort.abort(); } catch (_) {}
    prefetchAbort = null;
  }
  try {
    const lang = langHint || state.docLang || '';
    const u = buildUrl('/api/tts', {
      text: q,
      voice: ttsVoiceFor(q, lang),
      rate: ttsRatePercent(),
      lang: lang
    }).toString();
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    prefetchAbort = ctrl;
    fetch(u, ctrl ? { signal: ctrl.signal } : undefined)
      .catch(() => {})
      .finally(() => {
        if (prefetchAbort === ctrl) prefetchAbort = null;
      });
  } catch (_) {
    /* ignore */
  }
}

export function ttsVoiceFor(text, langHint) {
  const s = String(text || '');
  const hint = langHint || state.docLang || '';
  const ttsCfg = runtimeCfg.tts || {};
  if (hasKana(s)) return VOICE_BY_LANG.ja;
  if (hasHangul(s)) return VOICE_BY_LANG.ko;
  if (hasHan(s)) {
    if (/^ja\b/i.test(hint)) return VOICE_BY_LANG.ja;
    if (/^zh-TW/i.test(hint)) return VOICE_BY_LANG['zh-TW'];
    return ttsCfg.voiceZh || VOICE_BY_LANG['zh-CN'];
  }
  if (hasArabic(s)) return VOICE_BY_LANG.ar;
  if (hasDevanagari(s)) return VOICE_BY_LANG.hi;
  if (hasThai(s)) return VOICE_BY_LANG.th;
  if (hasCyrillic(s)) return VOICE_BY_LANG.ru;

  const rawBase = hint.toLowerCase().split('-')[0];
  const lang = LATIN_TTS_LANGS.has(rawBase) ? rawBase : 'en';
  if (lang === 'en') return ttsCfg.voiceEn || VOICE_BY_LANG.en;
  return VOICE_BY_LANG[lang] || ttsCfg.voiceEn || VOICE_BY_LANG.en;
}

export function browserLangFor(text, langHint) {
  const hint = langHint || state.docLang || '';
  if (hasKana(text)) return 'ja-JP';
  if (hasHangul(text)) return 'ko-KR';
  if (hasHan(text)) {
    if (/^ja\b/i.test(hint)) return 'ja-JP';
    return /^zh-TW/i.test(hint) ? 'zh-TW' : 'zh-CN';
  }
  if (hasArabic(text)) return 'ar-SA';
  if (hasDevanagari(text)) return 'hi-IN';
  if (hasThai(text)) return 'th-TH';
  if (hasCyrillic(text)) return 'ru-RU';
  const map = {
    en: 'en-US',
    fr: 'fr-FR',
    de: 'de-DE',
    es: 'es-ES',
    pt: 'pt-BR',
    it: 'it-IT',
    nl: 'nl-NL',
    pl: 'pl-PL',
    tr: 'tr-TR',
    vi: 'vi-VN',
    id: 'id-ID'
  };
  return map[hint.toLowerCase().split('-')[0]] || 'en-US';
}

export function ttsRatePercent() {
  return Math.max(-50, Math.min(100, Math.round((tts.rate - 1) * 100)));
}

export function stopPlayback() {
  tts.seq++;
  if (activeSpeechSettler) {
    const settle = activeSpeechSettler;
    activeSpeechSettler = null;
    settle('cancelled');
  }
  if (prefetchAbort) {
    try { prefetchAbort.abort(); } catch (_) {}
    prefetchAbort = null;
  }
  if (tts.audio) {
    try {
      tts.audio.pause();
      tts.audio.removeAttribute('src');
      tts.audio.load();
    } catch (_) {
      /* ignore */
    }
    tts.audio = null;
  }
  if (window.speechSynthesis) {
    try { window.speechSynthesis.cancel(); } catch (_) {}
  }
  tts.utterance = null;
  return tts.seq;
}

export function clearTtsCurrent() {
  $$('.tts-current').forEach((el) => el.classList.remove('tts-current'));
}

export function setTtsCurrent(el) {
  clearTtsCurrent();
  if (!el) return;
  el.classList.add('tts-current');
  const r = el.getBoundingClientRect();
  if (r.top < 80 || r.bottom > window.innerHeight - 150) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

/** 取一段可朗读的英文，去掉译文和朗读按钮 */
export function readableText(el) {
  const clone = el.cloneNode(true);
  $$('.trans-block, .bi-zh, .tts-block-btn', clone).forEach((n) => n.remove());
  return ttsClean(clone.textContent);
}

export function readableTranslationText(el) {
  if (!el) return '';
  if (el.dataset && el.dataset.transText) return ttsClean(el.dataset.transText);
  const clone = el.cloneNode(true);
  $$('.tts-block-btn', clone).forEach((n) => n.remove());
  return ttsClean(clone.textContent);
}

export function speakWithBrowser(text, opts) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      resolve({ how: 'none' });
      return;
    }
    const u = new SpeechSynthesisUtterance(text);
    u.lang = browserLangFor(text, opts && opts.lang);
    u.rate = (opts && opts.rateMultiplier) || tts.rate;
    const voices = window.speechSynthesis.getVoices() || [];
    const base = u.lang.split('-')[0].toLowerCase();
    const v = voices.find((x) => String(x.lang || '').toLowerCase().startsWith(base));
    if (v) u.voice = v;
    tts.utterance = u;
    let settled = false;
    const done = (how) => {
      if (!settled) {
        settled = true;
        resolve({ how: how });
      }
    };
    u.onstart = () => {
      if (opts && typeof opts.onStart === 'function') opts.onStart('speech');
    };
    u.onend = () => done('speech');
    u.onerror = () => done('none');
    try {
      window.speechSynthesis.speak(u);
    } catch (_) {
      done('none');
    }
  });
}

/** 优先用 Edge 神经语音；失败时退回浏览器自带语音 */
export function playSpeech(text, opts) {
  const o = opts || {};
  const seq = o.seq;
  const langHint = o.lang || state.docLang || '';
  const voice = o.voice || ttsVoiceFor(text, langHint);
  const rate = o.rate != null ? o.rate : ttsRatePercent();
  const onStart = typeof o.onStart === 'function' ? o.onStart : null;
  return new Promise((resolve) => {
    let settled = false;
    let started = false;
    const done = (how) => {
      if (!settled) {
        settled = true;
        if (activeSpeechSettler === done) activeSpeechSettler = null;
        resolve({ how: how });
      }
    };
    activeSpeechSettler = done;

    const fireStart = (how) => {
      if (started || settled || seq !== tts.seq || tts.paused) return;
      started = true;
      if (onStart) {
        try { onStart(how); } catch (_) {}
      }
    };

    // audio.onerror 和 play().catch 可能同时触发：必须只回退一次，
    // 否则两个 SpeechSynthesisUtterance 会同时朗读同一句。
    let fallbackStarted = false;
    const fallback = () => {
      if (fallbackStarted) return;
      fallbackStarted = true;
      if (seq !== tts.seq) {
        done('cancelled');
        return;
      }
      // 音频接口失败后不要继续拿这个 Audio 当播放器
      tts.audio = null;
      speakWithBrowser(text, { rateMultiplier: tts.rate, lang: langHint, onStart: fireStart }).then((r) => done(r.how));
    };

    let url;
    try {
      url = buildUrl('/api/tts', {
        text: text,
        voice: voice,
        rate: rate,
        lang: langHint
      }).toString();
    } catch (_) {
      fallback();
      return;
    }

    const startHtmlAudio = () => {
      if (settled || seq !== tts.seq) {
        done('cancelled');
        return;
      }
      const audio = new Audio(url);
      audio.preload = 'auto';
      tts.audio = audio;
      tts.audioBaseRate = tts.rate; // 后面调速时用它换算附加倍速
      audio.onplaying = () => fireStart('audio');
      audio.onended = () => done('audio');
      audio.onerror = () => {
        if (seq !== tts.seq) {
          done('cancelled');
          return;
        }
        if (tts.paused) return;
        fallback();
      };
      audio.play().catch(() => {
        if (seq !== tts.seq) {
          done('cancelled');
          return;
        }
        if (tts.paused) {
          return;
        }
        fallback();
      });
    };

    const ctx = getSharedAudioCtx();
    if (ctx) {
      tts.audioBaseRate = tts.rate;
      tts.audio = createWebAudioTtsPlayer(ctx, url, {
        onPlaying: () => fireStart('audio'),
        onEnded: () => done('audio'),
        onFallback: () => {
          if (seq !== tts.seq) {
            done('cancelled');
            return;
          }
          if (tts.paused) return;
          if (started) {
            fallback();
            return;
          }
          startHtmlAudio();
        },
        onFatal: () => {
          if (seq !== tts.seq) {
            done('cancelled');
            return;
          }
          if (tts.paused) return;
          fallback();
        }
      });
      return;
    }

    startHtmlAudio();
  });
}
