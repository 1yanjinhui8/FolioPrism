'use strict';

/**
 * 翻译、查词、语音合成、PDF 抽取/翻译与引擎安装路由
 */

const fs = require('node:fs');
const { sendJson, readJsonBody } = require('../http_utils');
const { sendFile } = require('../files');

const VALID_INSTALL_TARGETS = new Set(['all', 'pdf2zh', 'edge-tts']);

function createTranslateRoutes({ translator }) {
  return async function handleTranslateRoutes(req, res, parsed, pathname) {
    /* --- 翻译：配置 / 状态 --- */
    if (pathname === '/api/translate/config') {
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, 400, { error: e.message });
          return true;
        }
        translator.updateConfig(body);
        sendJson(res, 200, translator.publicConfig());
        return true;
      }
      sendJson(res, 200, translator.publicConfig());
      return true;
    }

    if (pathname === '/api/translate/status') {
      sendJson(res, 200, translator.status());
      return true;
    }

    /* --- 翻译：段落文本 --- */
    if (pathname === '/api/translate' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return true;
      }
      const texts = Array.isArray(body.texts) ? body.texts.slice(0, 200) : null;
      if (!texts) {
        sendJson(res, 400, { error: 'texts 必须是数组' });
        return true;
      }
      try {
        const translations = await translator.translateTexts(texts, {
          service: body.service,
          target: body.target,
        });
        sendJson(res, 200, { translations });
      } catch (e) {
        sendJson(res, 502, { error: (e && e.message) || String(e) });
      }
      return true;
    }

    /* --- 语音合成（Edge TTS） --- */
    if (pathname === '/api/tts') {
      const text = parsed.searchParams.get('text') || '';
      const voiceParam = parsed.searchParams.get('voice') || '';
      const langParam = parsed.searchParams.get('lang') || '';
      const tStart = Date.now();
      try {
        const result = await translator.streamSpeech(text, {
          voice: voiceParam,
          rate: parsed.searchParams.get('rate'),
          lang: langParam,
        });
        if (result.hit) {
          res.setHeader('Cache-Control', 'public, max-age=604800');
          res.setHeader('X-TTS-Voice', result.voice);
          res.setHeader('Server-Timing', 'tts;desc="cache-hit";dur=' + (Date.now() - tStart));
          await sendFile(req, res, result.file);
          return true;
        }

        await new Promise((resolve) => {
          let settled = false;
          let headSent = false;
          let unsub = null;

          const finish = () => {
            if (settled) return;
            settled = true;
            if (unsub) {
              const fn = unsub;
              unsub = null;
              fn();
            }
            resolve();
          };

          const ensureHead = () => {
            if (headSent) return true;
            if (res.destroyed || res.writableEnded) return false;
            headSent = true;
            res.writeHead(200, {
              'Content-Type': 'audio/mpeg',
              'Accept-Ranges': 'none',
              'Cache-Control': 'public, max-age=604800',
              'X-TTS-Voice': result.voice,
              'Server-Timing': 'tts;desc="stream";dur=' + (Date.now() - tStart),
            });
            return true;
          };

          res.on('close', () => {
            finish();
          });

          unsub = result.subscribe({
            onChunk: (chunk) => {
              if (settled) return;
              if (!ensureHead()) {
                finish();
                return;
              }
              if (req.method === 'HEAD') {
                try { res.end(); } catch (_) {}
                finish();
                return;
              }
              if (!res.writableEnded && !res.destroyed) {
                try { res.write(chunk); } catch (_) { finish(); }
              }
            },
            onEnd: () => {
              if (settled) return;
              if (headSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
              } else if (!headSent && !res.headersSent) {
                sendJson(res, 502, { error: '没有生成音频', code: 'tts-empty' });
              }
              finish();
            },
            onError: (err) => {
              if (settled) return;
              if (!headSent && !res.headersSent) {
                const code = (err && err.code) || '';
                const status = code === 'tts-missing' ? 409 : code === 'bad-request' ? 400 : 502;
                sendJson(res, status, {
                  error: (err && err.message) || String(err),
                  code,
                });
              } else {
                try { res.destroy(); } catch (_) {}
              }
              finish();
            },
          });
          if (settled && unsub) {
            const fn = unsub;
            unsub = null;
            fn();
          }
        });
        return true;
      } catch (e) {
        const code = (e && e.code) || '';
        const status = code === 'tts-missing' ? 409 : code === 'bad-request' ? 400 : 502;
        sendJson(res, status, {
          error: (e && e.message) || String(e),
          code,
        });
        return true;
      }
    }

    /* --- PDF 文本抽取（朗读用） --- */
    if (pathname === '/api/pdf-text') {
      const p = parsed.searchParams.get('path');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      try {
        const pages = await translator.extractPdfText(p);
        let lang = '';
        try {
          const d = await translator.detectLanguage(pages.slice(0, 2).join(' ').slice(0, 4000), {
            localOnly: true,
          });
          lang = d.lang || '';
        } catch (_) {
          /* 检测失败不影响朗读 */
        }
        // mtime 让前端判断缓存是否失效（PDF 被重新导出后要重新抽取）
        let mtime = 0;
        try {
          const st = await fs.promises.stat(p);
          mtime = Math.round(st.mtimeMs);
        } catch (_) {
          /* ignore */
        }
        sendJson(res, 200, { path: p, pages: pages, lang: lang, mtime: mtime });
      } catch (e) {
        const status = e && e.code === 'engine-missing' ? 409 : 500;
        sendJson(res, status, {
          error: (e && e.message) || String(e),
          code: (e && e.code) || '',
        });
      }
      return true;
    }

    /* --- PDF 结构化分页抽取（流式阅读逐页/逐段翻译用） --- */
    if (pathname === '/api/pdf-pages') {
      const p = parsed.searchParams.get('path');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      try {
        const pages = await translator.extractPdfPages(p);
        let lang = '';
        try {
          const sample = pages
            .slice(0, 2)
            .map((pg) => (pg.blocks || []).map((b) => b.text).join(' '))
            .join(' ')
            .slice(0, 4000);
          const d = await translator.detectLanguage(sample, { localOnly: true });
          lang = d.lang || '';
        } catch (_) {
          /* 检测失败不影响流式阅读 */
        }
        let mtime = 0;
        try {
          const st = await fs.promises.stat(p);
          mtime = Math.round(st.mtimeMs);
        } catch (_) {
          /* ignore */
        }
        sendJson(res, 200, { path: p, pageCount: pages.length, pages: pages, lang: lang, mtime: mtime });
      } catch (e) {
        const status = e && e.code === 'engine-missing' ? 409 : 500;
        sendJson(res, status, {
          error: (e && e.message) || String(e),
          code: (e && e.code) || '',
        });
      }
      return true;
    }

    /* --- 语言检测 --- */
    if (pathname === '/api/detect' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return true;
      }
      try {
        sendJson(res, 200, await translator.detectLanguage(body.text || ''));
      } catch (e) {
        sendJson(res, 500, { error: (e && e.message) || String(e) });
      }
      return true;
    }

    /* --- 查词：悬停 / 选中单词 --- */
    if (pathname === '/api/dict') {
      const word = parsed.searchParams.get('word') || '';
      if (!String(word).trim()) {
        sendJson(res, 400, { error: '缺少查询参数 word', code: 'bad-request' });
        return true;
      }
      try {
        sendJson(res, 200, await translator.dictLookup(word));
      } catch (e) {
        const status = e && e.code === 'bad-request' ? 400 : 502;
        sendJson(res, status, { error: (e && e.message) || String(e), code: (e && e.code) || '' });
      }
      return true;
    }

    /* --- 翻译：PDF（pdf2zh） --- */
    if (pathname === '/api/pdf-translate/cache') {
      const p = parsed.searchParams.get('path');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      sendJson(res, 200, { output: translator.cachedPdf(p) });
      return true;
    }

    /* 重新打开同一份 PDF 时恢复进度：前端据此显示「翻译中 / 已完成 / 无」 */
    if (pathname === '/api/pdf-translate/current') {
      const p = parsed.searchParams.get('path');
      if (!p) {
        sendJson(res, 400, { error: 'missing path' });
        return true;
      }
      sendJson(res, 200, translator.currentPdfJob(p));
      return true;
    }

    if (pathname === '/api/pdf-translate/cancel' && req.method === 'POST') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (_) {
        body = {};
      }
      // 带 id 时只取消匹配任务，避免 A 窗口的「取消」把 B 窗口的任务杀掉
      sendJson(res, 200, { job: translator.cancelPdfJob(body && body.id) });
      return true;
    }

    if (pathname === '/api/pdf-translate' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, { error: e.message });
        return true;
      }
      try {
        const r = await translator.startPdfTranslate(body.path, { force: Boolean(body.force) });
        sendJson(res, 200, r);
      } catch (e) {
        const code = e && e.code;
        const status = code === 'engine-missing' ? 409 : code === 'busy' ? 429 : 400;
        sendJson(res, status, {
          error: (e && e.message) || String(e),
          code: code || '',
          job: e && e.job ? e.job : null,
        });
      }
      return true;
    }

    if (pathname === '/api/pdf-translate/status') {
      const job = translator.getJob(parsed.searchParams.get('id'));
      if (!job) {
        sendJson(res, 404, { error: '任务不存在' });
        return true;
      }
      const output = job.meta && job.meta.key ? translator.outputUrls(job.meta.key) : null;
      sendJson(res, 200, { job, output });
      return true;
    }

    if (pathname === '/api/pdf-result') {
      const key = parsed.searchParams.get('key');
      const kind = parsed.searchParams.get('kind') === 'mono' ? 'mono' : 'dual';
      const file = translator.getPdfFile(key, kind);
      if (!file) {
        sendJson(res, 404, { error: '译文文件不存在' });
        return true;
      }
      res.setHeader('Cache-Control', 'no-cache');
      await sendFile(req, res, file);
      return true;
    }

    if (pathname === '/api/pdf-engine/install' && req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        sendJson(res, 400, {
          error: (e && e.message) || '请求体不是合法 JSON',
          code: 'invalid-json',
        });
        return true;
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, {
          error: '请求体必须是 JSON 对象',
          code: 'invalid-json',
        });
        return true;
      }
      const hasTarget =
        Object.prototype.hasOwnProperty.call(body, 'target') && body.target !== undefined;
      const target = hasTarget ? body.target : 'all';
      if (typeof target !== 'string' || !VALID_INSTALL_TARGETS.has(target)) {
        sendJson(res, 400, {
          error: '无效的安装目标：' + String(target),
          code: 'invalid-target',
        });
        return true;
      }
      try {
        const r = translator.startInstall({ target });
        sendJson(res, 200, Object.assign({ ok: true }, r));
      } catch (e) {
        const code = (e && e.code) || '';
        const status = code === 'install-busy' ? 409 : 400;
        sendJson(res, status, {
          error: (e && e.message) || String(e),
          code,
        });
      }
      return true;
    }

    return false;
  };
}

module.exports = {
  createTranslateRoutes,
};
