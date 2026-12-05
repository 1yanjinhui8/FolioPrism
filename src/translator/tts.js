'use strict';

/**
 * 语音朗读（Edge TTS）：常驻 Python Worker 守护、CLI 流式回退与音频缓存落盘
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const TTS_VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural$/;
const LATIN_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'pl', 'tr', 'vi', 'id']);
const MAX_PRE_READY_FAILURES = 3;

const TTS_WORKER_SCRIPT = fs
  .readFileSync(path.join(__dirname, 'python', 'tts_worker.py'), 'utf8')
  .replace(/\r\n/g, '\n');

function createTts({ configStore, runtime }) {
  const { TTS_CACHE_DIR, LANGS, baseLang, detectScriptLang, ensureDir } = configStore;
  const { findEdgeTts, findEdgeTtsPython, trackChild, killChild } = runtime;

  const ttsPending = new Map();
  let ttsCacheDirEnsured = false;
  let ttsTmpSeq = 0;

  let ttsWorker = null;
  const brokenWorkerPythons = new Set();
  const workerPreReadyFailures = new Map();

  function ensureTtsCacheDir() {
    if (ttsCacheDirEnsured) return;
    ensureDir(TTS_CACHE_DIR);
    ttsCacheDirEnsured = true;
  }

  function resetWorkerFailures() {
    brokenWorkerPythons.clear();
    workerPreReadyFailures.clear();
  }

  function resetTtsWorker() {
    const w = ttsWorker;
    ttsWorker = null;
    if (!w) return;
    w.stopping = true;
    if (w.startupTimer) clearTimeout(w.startupTimer);
    if (typeof w.finishStartup === 'function') w.finishStartup(false);
    for (const job of w.jobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.onError(new Error('TTS worker 已关闭'));
    }
    w.jobs.clear();
    try {
      if (w.proc && w.proc.stdin && !w.proc.stdin.destroyed) w.proc.stdin.end();
    } catch (_) {}
  }

  function ensureTtsWorker() {
    if (ttsWorker && ttsWorker.proc && !ttsWorker.proc.killed && ttsWorker.proc.exitCode === null) {
      return ttsWorker.readyPromise;
    }
    const py = findEdgeTtsPython();
    if (!py || brokenWorkerPythons.has(py)) return Promise.resolve(null);

    let proc;
    try {
      proc = trackChild(
        cp.spawn(py, ['-u', '-c', TTS_WORKER_SCRIPT], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            PYTHONUNBUFFERED: '1',
          }),
        })
      );
    } catch (_) {
      return Promise.resolve(null);
    }

    if (proc.stdin) proc.stdin.on('error', () => {});

    let resolveReady;
    const readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });

    const finishStartup = (ok) => {
      if (worker.startupTimer) {
        clearTimeout(worker.startupTimer);
        worker.startupTimer = null;
      }
      if (!resolveReady) return;
      const r = resolveReady;
      resolveReady = null;
      r(ok ? worker : null);
    };

    const worker = {
      py,
      proc,
      ready: false,
      stopping: false,
      readyPromise,
      finishStartup,
      jobs: new Map(),
      seq: 0,
      stdoutBuf: '',
      stderrBuf: '',
      startupTimer: null,
    };
    ttsWorker = worker;

    const recordPreReadyFailure = () => {
      const count = (workerPreReadyFailures.get(py) || 0) + 1;
      workerPreReadyFailures.set(py, count);
      if (count >= MAX_PRE_READY_FAILURES) {
        brokenWorkerPythons.add(py);
      }
    };

    worker.startupTimer = setTimeout(() => {
      if (!worker.ready) {
        if (!worker.stopping) recordPreReadyFailure();
        worker.stopping = true;
        if (ttsWorker === worker) ttsWorker = null;
        killChild(proc);
        finishStartup(false);
      }
    }, 15000);
    if (worker.startupTimer.unref) worker.startupTimer.unref();

    proc.stderr.on('data', (d) => {
      worker.stderrBuf = (worker.stderrBuf + d.toString()).slice(-1000);
    });

    proc.stdout.on('data', (d) => {
      worker.stdoutBuf += d.toString('utf8');
      let nl;
      while ((nl = worker.stdoutBuf.indexOf('\n')) >= 0) {
        const line = worker.stdoutBuf.slice(0, nl).trim();
        worker.stdoutBuf = worker.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (_) {
          continue;
        }
        if (msg.type === 'ready') {
          worker.ready = true;
          workerPreReadyFailures.delete(py);
          finishStartup(true);
          continue;
        }
        const job = worker.jobs.get(msg.id);
        if (!job) continue;
        if (msg.type === 'chunk') {
          if (msg.data) {
            refreshJobTimer(job);
            job.onChunk(Buffer.from(msg.data, 'base64'));
          }
        } else if (msg.type === 'end') {
          worker.jobs.delete(msg.id);
          if (job.timer) clearTimeout(job.timer);
          job.onEnd();
        } else if (msg.type === 'error') {
          worker.jobs.delete(msg.id);
          if (job.timer) clearTimeout(job.timer);
          job.onError(new Error(msg.error || '语音合成失败'));
        }
      }
    });

    function refreshJobTimer(job) {
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => {
        worker.jobs.delete(job.id);
        try {
          if (!proc.killed && proc.stdin.writable) {
            proc.stdin.write(JSON.stringify({ type: 'cancel', id: job.id }) + '\n');
          }
        } catch (_) {}
        job.onError(new Error('语音合成超时'));
      }, 30000);
      if (job.timer.unref) job.timer.unref();
    }

    worker.refreshJobTimer = refreshJobTimer;

    const onExit = (code) => {
      if (ttsWorker === worker) ttsWorker = null;
      if (!worker.ready) {
        if (!worker.stopping && code !== 0) recordPreReadyFailure();
        finishStartup(false);
      }
      const err = new Error(
        'edge-tts worker 退出' + (code != null ? ' (' + code + ')' : '') +
          (worker.stderrBuf ? '：' + worker.stderrBuf.slice(0, 200) : '')
      );
      for (const job of worker.jobs.values()) {
        if (job.timer) clearTimeout(job.timer);
        job.onError(err);
      }
      worker.jobs.clear();
    };

    proc.on('error', () => onExit(null));
    proc.on('close', (code) => onExit(code));

    return readyPromise;
  }

  function warmTtsWorker() {
    return ensureTtsWorker().catch(() => null);
  }

  function dispatchWorkerJob(worker, { text, voice, rateStr }, callbacks) {
    const id = ++worker.seq;
    let cancelled = false;
    const job = {
      id,
      timer: null,
      onChunk: callbacks.onChunk,
      onEnd: callbacks.onEnd,
      onError: callbacks.onError,
    };
    worker.jobs.set(id, job);
    worker.refreshJobTimer(job);

    try {
      worker.proc.stdin.write(
        JSON.stringify({ type: 'synth', id, text, voice, rate: rateStr }) + '\n'
      );
    } catch (e) {
      worker.jobs.delete(id);
      if (job.timer) clearTimeout(job.timer);
      throw e;
    }

    return () => {
      if (cancelled) return;
      cancelled = true;
      if (worker.jobs.delete(id)) {
        if (job.timer) clearTimeout(job.timer);
        try {
          if (!worker.proc.killed && worker.proc.stdin.writable) {
            worker.proc.stdin.write(JSON.stringify({ type: 'cancel', id }) + '\n');
          }
        } catch (_) {}
      }
    };
  }

  function spawnCliStreamJob(exe, { text, voice, rate }, callbacks) {
    const args = ['--voice', voice, '--text=' + text, '--write-media', '-', '--no-progress'];
    if (rate !== 0) args.push('--rate=' + (rate > 0 ? '+' : '') + rate + '%');

    const child = trackChild(
      cp.spawn(exe, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, {
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONUNBUFFERED: '1',
        }),
      })
    );

    let errText = '';
    let gotAudio = false;
    let finished = false;
    let cancelled = false;

    let timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      killChild(child);
      callbacks.onError(new Error('语音合成超时'));
    }, 30000);
    if (timer.unref) timer.unref();

    const bumpTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        killChild(child);
        callbacks.onError(new Error('语音合成超时'));
      }, 30000);
      if (timer.unref) timer.unref();
    };

    child.stderr.on('data', (d) => {
      errText = (errText + d.toString()).slice(-1000);
    });

    child.stdout.on('data', (chunk) => {
      if (finished || cancelled || !chunk || !chunk.length) return;
      gotAudio = true;
      bumpTimer();
      callbacks.onChunk(chunk);
    });

    child.on('error', (e) => {
      if (finished || cancelled) return;
      finished = true;
      clearTimeout(timer);
      callbacks.onError(e);
    });

    child.on('close', (code) => {
      if (finished || cancelled) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0) {
        callbacks.onError(
          new Error('edge-tts 退出码 ' + code + (errText ? '：' + errText.slice(0, 200) : ''))
        );
        return;
      }
      if (!gotAudio) {
        callbacks.onError(new Error('没有生成音频'));
        return;
      }
      callbacks.onEnd();
    });

    return () => {
      if (cancelled || finished) return;
      cancelled = true;
      finished = true;
      clearTimeout(timer);
      killChild(child);
    };
  }

  function pickVoice(text, voice, langHint) {
    const cfg = configStore.getConfig();
    if (voice && TTS_VOICE_RE.test(voice)) return voice;
    let lang = detectScriptLang(text);
    if (lang === 'zh' && /^zh-TW/i.test(langHint || '')) lang = 'zh-TW';
    if (!lang) {
      const b = baseLang(langHint);
      lang = LATIN_LANGS.has(b) ? b : 'en';
    }
    if (lang === 'en') return cfg.tts.voiceEn || LANGS.en.voice;
    if (lang === 'zh') return cfg.tts.voiceZh || LANGS['zh-CN'].voice;
    const info = LANGS[lang] || LANGS[baseLang(lang)];
    return (info && info.voice) || cfg.tts.voiceEn || LANGS.en.voice;
  }

  function parseTtsParams(text, opts) {
    const cfg = configStore.getConfig();
    const q = String(text || '').replace(/\s+/g, ' ').trim();
    if (!q) throw Object.assign(new Error('没有要朗读的文字'), { code: 'bad-request' });
    if (q.length > 1200) {
      throw Object.assign(new Error('一次最多朗读 1200 个字符'), { code: 'bad-request' });
    }
    const o = opts || {};
    const voice = pickVoice(q, o.voice, o.lang);
    let rate = parseInt(o.rate != null ? o.rate : cfg.tts.rate, 10);
    if (!Number.isFinite(rate)) rate = 0;
    rate = Math.max(-50, Math.min(100, rate));
    const rateStr = (rate >= 0 ? '+' : '') + rate + '%';
    const key = crypto
      .createHash('sha1')
      .update([voice, rate, q].join('|'))
      .digest('hex')
      .slice(0, 24);
    const out = path.join(TTS_CACHE_DIR, key + '.mp3');
    return { q, voice, rate, rateStr, key, out };
  }

  function createTtsStreamJob({ key, q, voice, rate, rateStr, out }) {
    ensureTtsCacheDir();
    const tmpPath = path.join(TTS_CACHE_DIR, key + '.' + process.pid + '.' + (++ttsTmpSeq) + '.tmp.mp3');

    let resolveFile;
    let rejectFile;
    const filePromise = new Promise((resolve, reject) => {
      resolveFile = resolve;
      rejectFile = reject;
    });
    // 防止流式调用方不直接 await filePromise 时触发 unhandledRejection
    filePromise.catch(() => {});

    let ws = null;
    let cacheWriteFailed = false;
    let wsError = null;

    const openTmpStream = () => {
      if (ws || cacheWriteFailed) return;
      try {
        ws = fs.createWriteStream(tmpPath);
        ws.on('error', (e) => {
          cacheWriteFailed = true;
          wsError = e;
        });
      } catch (e) {
        cacheWriteFailed = true;
        wsError = e;
      }
    };

    const cleanupTmp = async () => {
      if (ws) {
        const stream = ws;
        ws = null;
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(finish, 500);
          if (t.unref) t.unref();
          stream.once('close', finish);
          stream.once('error', finish);
          try { stream.destroy(); } catch (_) { finish(); }
        });
      }
      try { await fs.promises.unlink(tmpPath); } catch (_) {}
    };

    const commitTmp = async () => {
      if (cacheWriteFailed || !ws) {
        await cleanupTmp();
        if (wsError) throw wsError;
        throw new Error('缓存写入失败');
      }
      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(resolve);
      });
      ws = null;
      try {
        await fs.promises.rename(tmpPath, out);
      } catch (_) {
        // 某些 Windows 环境下 rename 可能报 EXDEV/EPERM，退回 copyFile
        await fs.promises.copyFile(tmpPath, out);
        try { await fs.promises.unlink(tmpPath); } catch (_) {}
      }
      return out;
    };

    const job = {
      key,
      voice,
      rate,
      chunks: [],
      totalBytes: 0,
      done: false,
      error: null,
      cancelled: false,
      subscribers: new Set(),
      waiters: 0,
      cancelUpstream: null,
      filePromise,
    };

    const failJob = (err) => {
      if (job.cancelled || job.done || job.error) return;
      job.error = err;
      ttsPending.delete(key);
      cleanupTmp();
      for (const sub of Array.from(job.subscribers)) {
        try { sub.onError(err); } catch (_) {}
      }
      job.subscribers.clear();
      rejectFile(err);
    };

    const callbacks = {
      onChunk: (buf) => {
        if (job.cancelled || job.done || job.error || !buf || !buf.length) return;
        job.chunks.push(buf);
        job.totalBytes += buf.length;
        openTmpStream();
        if (ws && !cacheWriteFailed) {
          try { ws.write(buf); } catch (_) { cacheWriteFailed = true; }
        }
        for (const sub of Array.from(job.subscribers)) {
          try { sub.onChunk(buf); } catch (_) {}
        }
      },
      onEnd: () => {
        if (job.cancelled || job.done || job.error) return;
        if (job.totalBytes <= 0) {
          failJob(new Error('没有生成音频'));
          return;
        }
        job.done = true;
        for (const sub of Array.from(job.subscribers)) {
          try { sub.onEnd(); } catch (_) {}
        }
        job.subscribers.clear();
        if (job.totalBytes > 100) {
          commitTmp()
            .then((savedPath) => {
              ttsPending.delete(key);
              resolveFile(savedPath);
            })
            .catch((e) => {
              ttsPending.delete(key);
              cleanupTmp();
              rejectFile(e);
            });
        } else {
          ttsPending.delete(key);
          cleanupTmp();
          rejectFile(new Error('音频过短'));
        }
      },
      onError: failJob,
    };

    job.subscribe = (handlers) => {
      const h = handlers || {};
      const sub = {
        onChunk: typeof h.onChunk === 'function' ? h.onChunk : () => {},
        onEnd: typeof h.onEnd === 'function' ? h.onEnd : () => {},
        onError: typeof h.onError === 'function' ? h.onError : () => {},
      };
      for (const c of job.chunks) sub.onChunk(c);
      if (job.done) {
        sub.onEnd();
        return () => {};
      }
      if (job.error) {
        sub.onError(job.error);
        return () => {};
      }
      job.subscribers.add(sub);
      return () => {
        job.subscribers.delete(sub);
        if (
          job.subscribers.size === 0 &&
          job.waiters === 0 &&
          !job.done &&
          !job.error &&
          !job.cancelled
        ) {
          job.cancelled = true;
          ttsPending.delete(key);
          if (job.cancelUpstream) {
            try { job.cancelUpstream(); } catch (_) {}
          }
          cleanupTmp();
          rejectFile(Object.assign(new Error('已取消'), { code: 'cancelled' }));
        }
      };
    };

    // 启动上游合成：优先复用常驻 Python worker，不可用时自动退回 CLI 流式输出
    ensureTtsWorker()
      .then((worker) => {
        if (job.cancelled || job.done || job.error) return;
        if (worker) {
          try {
            job.cancelUpstream = dispatchWorkerJob(worker, { text: q, voice, rateStr }, callbacks);
            return;
          } catch (_) {
            /* worker stdin 不可写时落到 CLI 兜底 */
          }
        }
        const exe = findEdgeTts();
        if (!exe) {
          failJob(Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' }));
          return;
        }
        job.cancelUpstream = spawnCliStreamJob(exe, { text: q, voice, rate }, callbacks);
      })
      .catch((e) => failJob(e));

    return job;
  }

  /**
   * 流式语音合成：缓存命中时直接返回文件路径；未命中时返回可订阅的实时流，并在后台落盘缓存。
   */
  async function streamSpeech(text, opts) {
    const { q, voice, rate, rateStr, key, out } = parseTtsParams(text, opts);
    try {
      const st = await fs.promises.stat(out);
      if (st.isFile() && st.size > 100) {
        return { hit: true, file: out, voice, rate, key };
      }
    } catch (_) {
      /* 还没缓存 */
    }

    let job = ttsPending.get(key);
    if (!job) {
      const exe = findEdgeTts();
      const py = findEdgeTtsPython();
      if (!exe && !py) {
        throw Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' });
      }
      job = createTtsStreamJob({ key, q, voice, rate, rateStr, out });
      ttsPending.set(key, job);
    }

    return {
      hit: false,
      voice,
      rate,
      key,
      subscribe: (handlers) => job.subscribe(handlers),
      filePromise: job.filePromise,
    };
  }

  /**
   * 合成一段语音，返回本地 mp3 路径。相同文字/音色/语速直接命中缓存。
   * @param {string} text
   * @param {{voice?:string, rate?:number|string}} [opts]
   */
  async function synthesizeSpeech(text, opts) {
    const { q, voice, rate, rateStr, key, out } = parseTtsParams(text, opts);
    try {
      const st = await fs.promises.stat(out);
      if (st.isFile() && st.size > 100) return out;
    } catch (_) {
      /* 还没缓存 */
    }

    let job = ttsPending.get(key);
    if (!job) {
      const exe = findEdgeTts();
      const py = findEdgeTtsPython();
      if (!exe && !py) {
        throw Object.assign(new Error('语音引擎尚未安装'), { code: 'tts-missing' });
      }
      job = createTtsStreamJob({ key, q, voice, rate, rateStr, out });
      ttsPending.set(key, job);
    }

    job.waiters++;
    try {
      return await job.filePromise;
    } finally {
      job.waiters--;
    }
  }

  return {
    warmTtsWorker,
    resetTtsWorker,
    resetWorkerFailures,
    pickVoice,
    streamSpeech,
    synthesizeSpeech,
  };
}

module.exports = {
  createTts,
  TTS_WORKER_SCRIPT,
};
