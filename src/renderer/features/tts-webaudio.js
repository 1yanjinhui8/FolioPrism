/* ==========================================================================
   FolioPrism（棱阅）—— WebAudio 流式 MP3 解帧与低延迟语音播放器
   ========================================================================== */

let sharedAudioCtx = null;

export function getSharedAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || typeof fetch !== 'function' || typeof ReadableStream === 'undefined') return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    try {
      sharedAudioCtx = new Ctx();
    } catch (_) {
      return null;
    }
  }
  return sharedAudioCtx;
}

const MPEG1_BR = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_BR = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MPEG1_SR = [44100, 48000, 32000, 0];
const MPEG2_SR = [22050, 24000, 16000, 0];
const MPEG25_SR = [11025, 12000, 8000, 0];

export function mp3FrameInfo(bytes, pos) {
  if (pos + 4 > bytes.length) return null;
  if (bytes[pos] !== 0xff || (bytes[pos + 1] & 0xe0) !== 0xe0) return null;
  const ver = (bytes[pos + 1] >> 3) & 0x03;
  const layer = (bytes[pos + 1] >> 1) & 0x03;
  if (ver === 1 || layer !== 1) return null;
  const brIdx = (bytes[pos + 2] >> 4) & 0x0f;
  const srIdx = (bytes[pos + 2] >> 2) & 0x03;
  const pad = (bytes[pos + 2] >> 1) & 0x01;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null;
  const bitrate = (ver === 3 ? MPEG1_BR[brIdx] : MPEG2_BR[brIdx]) * 1000;
  const sr = ver === 3 ? MPEG1_SR[srIdx] : ver === 2 ? MPEG2_SR[srIdx] : MPEG25_SR[srIdx];
  if (!bitrate || !sr) return null;
  const coef = ver === 3 ? 144 : 72;
  const samples = ver === 3 ? 1152 : 576;
  const size = Math.floor((coef * bitrate) / sr) + pad;
  if (size < 4) return null;
  return { size: size, durationSec: samples / sr };
}

export function extractMp3Frames(bytes, isFinal, checkId3) {
  let pos = 0;
  if (
    checkId3 &&
    bytes.length >= 10 &&
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33
  ) {
    const tagSize =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    pos = 10 + tagSize;
    if (pos > bytes.length) return { frames: [], consumedEnd: 0, skippedId3: false };
  }
  const startAfterId3 = pos;
  const frames = [];
  while (pos + 4 <= bytes.length) {
    const info = mp3FrameInfo(bytes, pos);
    if (!info) {
      pos++;
      continue;
    }
    const end = pos + info.size;
    if (end > bytes.length) break;
    if (!isFinal) {
      if (end + 4 > bytes.length) break;
      if (!mp3FrameInfo(bytes, end)) {
        pos++;
        continue;
      }
    }
    frames.push({ start: pos, end: end, durationSec: info.durationSec });
    pos = end;
  }
  return { frames: frames, consumedEnd: pos, skippedId3: checkId3 && startAfterId3 > 0 };
}

export function appendUint8(a, b) {
  if (!a || !a.length) return b;
  if (!b || !b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function createWebAudioTtsPlayer(ctx, url, handlers) {
  const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let stopped = false;
  let paused = false;
  let startedPlaying = false;
  let streamDone = false;
  let decodingCount = 0;
  let hasDecodedAny = false;
  let currentRate = 1;
  let nextStartTime = 0;
  const scheduled = [];
  const pendingSegments = [];
  let activeError = null;
  let decodeChain = Promise.resolve();

  const cleanupSources = () => {
    while (scheduled.length) {
      const it = scheduled.pop();
      try { it.src.onended = null; } catch (_) {}
      try { it.src.stop(); } catch (_) {}
      try { it.src.disconnect(); } catch (_) {}
    }
    pendingSegments.length = 0;
  };

  const checkFinished = () => {
    if (
      !stopped &&
      !paused &&
      streamDone &&
      decodingCount === 0 &&
      pendingSegments.length === 0 &&
      scheduled.length === 0 &&
      hasDecodedAny
    ) {
      stopped = true;
      if (handlers.onEnded) handlers.onEnded();
    }
  };

  const scheduleSegment = async (seg) => {
    if (stopped) return;
    if (paused) {
      pendingSegments.push(seg);
      return;
    }
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch (_) {}
    }
    if (stopped || paused) {
      if (!stopped && paused) pendingSegments.push(seg);
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = seg.buffer;
    src.playbackRate.value = currentRate;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    const when = Math.max(now + 0.005, nextStartTime);
    nextStartTime = when + seg.playDurSec / currentRate;
    const entry = {
      src: src,
      when: when,
      rateChangedAt: when,
      playedBuf: 0,
      offset: seg.skipSec,
      dur: seg.playDurSec,
      buffer: seg.buffer,
      rate: currentRate
    };
    scheduled.push(entry);
    src.onended = () => {
      const idx = scheduled.indexOf(entry);
      if (idx >= 0) scheduled.splice(idx, 1);
      checkFinished();
    };
    try {
      src.start(when, seg.skipSec, seg.playDurSec);
    } catch (e) {
      const idx = scheduled.indexOf(entry);
      if (idx >= 0) scheduled.splice(idx, 1);
      if (!startedPlaying && !stopped) {
        activeError = e;
        stopped = true;
        cleanupSources();
        if (handlers.onFallback) handlers.onFallback(e);
      }
      return;
    }
    if (!startedPlaying) {
      startedPlaying = true;
      if (handlers.onPlaying) handlers.onPlaying();
    }
  };

  const flushPending = async () => {
    while (pendingSegments.length && !stopped && !paused) {
      await scheduleSegment(pendingSegments.shift());
    }
    checkFinished();
  };

  const enqueueDecode = (decodeInput, skipSec) => {
    decodingCount++;
    decodeChain = decodeChain.then(async () => {
      if (stopped) return;
      try {
        const ab = decodeInput.buffer.slice(
          decodeInput.byteOffset,
          decodeInput.byteOffset + decodeInput.byteLength
        );
        const audioBuf = await ctx.decodeAudioData(ab);
        if (stopped) return;
        const playDurSec = Math.max(0, audioBuf.duration - skipSec);
        if (playDurSec > 0) {
          hasDecodedAny = true;
          await scheduleSegment({ buffer: audioBuf, skipSec: skipSec, playDurSec: playDurSec });
        }
      } catch (e) {
        if (!stopped && !startedPlaying) {
          activeError = e;
          stopped = true;
          if (abortCtrl) { try { abortCtrl.abort(); } catch (_) {} }
          cleanupSources();
          if (handlers.onFallback) handlers.onFallback(e);
        }
      } finally {
        decodingCount--;
        checkFinished();
      }
    });
  };

  const applyRate = (newRate) => {
    const clamped = Math.min(4, Math.max(0.25, Number(newRate) || 1));
    if (clamped === currentRate) return;
    currentRate = clamped;
    if (stopped || !scheduled.length) return;
    const now = ctx.currentTime;
    const future = [];
    let cursor = now + 0.005;
    for (let i = 0; i < scheduled.length; i++) {
      const it = scheduled[i];
      if (it.when <= now) {
        if (now > it.rateChangedAt) {
          it.playedBuf += (now - it.rateChangedAt) * it.rate;
          it.rateChangedAt = now;
        }
        const remBuf = Math.max(0, it.dur - it.playedBuf);
        try { it.src.playbackRate.value = clamped; } catch (_) {}
        it.rate = clamped;
        cursor = Math.max(cursor, now + remBuf / clamped);
      } else {
        future.push(it);
      }
    }
    for (const it of future) {
      const idx = scheduled.indexOf(it);
      if (idx >= 0) scheduled.splice(idx, 1);
      try { it.src.onended = null; } catch (_) {}
      try { it.src.stop(); } catch (_) {}
      try { it.src.disconnect(); } catch (_) {}
    }
    nextStartTime = cursor;
    for (const it of future) {
      const src = ctx.createBufferSource();
      src.buffer = it.buffer;
      src.playbackRate.value = clamped;
      src.connect(ctx.destination);
      const when = nextStartTime;
      nextStartTime = when + it.dur / clamped;
      const entry = {
        src: src,
        when: when,
        rateChangedAt: when,
        playedBuf: 0,
        offset: it.offset,
        dur: it.dur,
        buffer: it.buffer,
        rate: clamped
      };
      scheduled.push(entry);
      src.onended = () => {
        const ix = scheduled.indexOf(entry);
        if (ix >= 0) scheduled.splice(ix, 1);
        checkFinished();
      };
      try {
        src.start(when, entry.offset, entry.dur);
      } catch (_) {
        const ix = scheduled.indexOf(entry);
        if (ix >= 0) scheduled.splice(ix, 1);
      }
    }
  };

  const player = {
    src: url,
    currentSrc: url,
    get paused() { return paused; },
    get error() { return activeError; },
    get playbackRate() { return currentRate; },
    set playbackRate(v) { applyRate(v); },
    play: async () => {
      if (stopped) return;
      paused = false;
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch (_) {}
      }
      await flushPending();
    },
    pause: () => {
      if (stopped) return;
      paused = true;
      if (ctx.state === 'running') {
        try { ctx.suspend(); } catch (_) {}
      }
    },
    removeAttribute: (attr) => {
      if (attr === 'src') {
        stopped = true;
        paused = true;
        if (abortCtrl) { try { abortCtrl.abort(); } catch (_) {} }
        cleanupSources();
        if (ctx.state === 'suspended') {
          try { ctx.resume(); } catch (_) {}
        }
      }
    },
    load: () => {}
  };

  (async () => {
    let resp;
    try {
      resp = await fetch(url, abortCtrl ? { signal: abortCtrl.signal } : undefined);
    } catch (e) {
      if (stopped || (e && e.name === 'AbortError')) return;
      activeError = e;
      stopped = true;
      if (handlers.onFallback) handlers.onFallback(e);
      return;
    }
    if (stopped) return;
    if (!resp.ok || !resp.body) {
      const err = new Error('HTTP ' + resp.status);
      activeError = err;
      stopped = true;
      if (handlers.onFatal) handlers.onFatal(err);
      return;
    }

    const reader = resp.body.getReader();
    let pending = new Uint8Array(0);
    let overlapBytes = new Uint8Array(0);
    let overlapSec = 0;
    let firstBatch = true;
    let checkId3 = true;

    try {
      while (!stopped) {
        const step = await reader.read();
        if (step.done) break;
        if (!step.value || !step.value.byteLength) continue;
        pending = appendUint8(pending, step.value);
        const parsed = extractMp3Frames(pending, false, checkId3);
        if (parsed.skippedId3) checkId3 = false;
        const minFrames = firstBatch ? 6 : 16;
        if (parsed.frames.length >= minFrames) {
          const firstStart = parsed.frames[0].start;
          const newSlice = pending.slice(firstStart, parsed.consumedEnd);
          const tailCount = Math.min(2, parsed.frames.length);
          const tailStart = parsed.frames[parsed.frames.length - tailCount].start;
          const nextOverlap = pending.slice(tailStart, parsed.consumedEnd);
          let nextOverlapSec = 0;
          for (let i = parsed.frames.length - tailCount; i < parsed.frames.length; i++) {
            nextOverlapSec += parsed.frames[i].durationSec;
          }
          pending = pending.slice(parsed.consumedEnd);
          checkId3 = false;
          const decodeInput = appendUint8(overlapBytes, newSlice);
          const skipSec = overlapSec;
          overlapBytes = nextOverlap;
          overlapSec = nextOverlapSec;
          firstBatch = false;
          enqueueDecode(decodeInput, skipSec);
        }
      }
    } catch (e) {
      if (stopped || (e && e.name === 'AbortError')) return;
      activeError = e;
      stopped = true;
      cleanupSources();
      if (!startedPlaying && handlers.onFallback) handlers.onFallback(e);
      else if (handlers.onFatal) handlers.onFatal(e);
      return;
    }

    if (stopped) return;
    if (pending.length) {
      const parsed = extractMp3Frames(pending, true, checkId3);
      if (parsed.frames.length) {
        const newSlice = pending.slice(parsed.frames[0].start, parsed.consumedEnd);
        const decodeInput = appendUint8(overlapBytes, newSlice);
        enqueueDecode(decodeInput, overlapSec);
      } else if (!hasDecodedAny) {
        enqueueDecode(pending, 0);
      }
    }
    streamDone = true;
    await decodeChain;
    if (!stopped && !hasDecodedAny) {
      const err = new Error('Empty decoded audio');
      activeError = err;
      stopped = true;
      if (handlers.onFallback) handlers.onFallback(err);
      return;
    }
    checkFinished();
  })();

  return player;
}
