'use strict';

/**
 * 引擎安装器（uv tool install pdf2zh / edge-tts 独立解耦流程）
 */

const cp = require('node:child_process');

const VALID_INSTALL_TARGETS = new Set(['all', 'pdf2zh', 'edge-tts']);

function createInstaller({ configStore, runtime, tts }) {
  const {
    findUv,
    findPdf2zhPython,
    toolPythonPath,
    invalidateToolCache,
    engineInfo,
    createJob,
    pushLog,
    publicJob,
    trackChild,
    killChild,
  } = runtime;

  let activeInstallJob = null;

  function abortActiveInstallJob() {
    if (activeInstallJob && activeInstallJob.status === 'running') {
      activeInstallJob.aborted = true;
    }
  }

  function startInstall(opts) {
    if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw Object.assign(new Error('无效的安装参数'), { code: 'invalid-target' });
    }
    const o = opts || {};
    let target;
    if (o.target === undefined) {
      target = 'all';
    } else if (typeof o.target === 'string' && VALID_INSTALL_TARGETS.has(o.target)) {
      target = o.target;
    } else {
      throw Object.assign(new Error('不支持的安装目标：' + String(o.target)), {
        code: 'invalid-target',
      });
    }

    if (activeInstallJob && activeInstallJob.status === 'running') {
      throw Object.assign(new Error('已有安装任务正在运行，请等待完成'), {
        code: 'install-busy',
        job: publicJob(activeInstallJob),
      });
    }
    const uv = findUv();
    if (!uv) {
      throw Object.assign(
        new Error('没有找到 uv。请先安装 uv（https://docs.astral.sh/uv/），再点安装。'),
        { code: 'uv-missing' }
      );
    }

    const wantPdf2zh = target === 'all' || target === 'pdf2zh';
    const wantEdgeTts = target === 'all' || target === 'edge-tts';

    const job = createJob('install', {
      uv,
      target,
      partial: false,
      results: {
        pdf2zh: { requested: wantPdf2zh, ok: false, path: '', error: '' },
        edgeTts: { requested: wantEdgeTts, ok: false, path: '', error: '' },
      },
    });
    activeInstallJob = job;
    job.log.push('使用 uv：' + uv + '（目标：' + target + '）');

    const cfg = configStore.getConfig();
    const env = Object.assign({}, process.env, {
      UV_DEFAULT_INDEX: cfg.install.indexUrl || 'https://pypi.tuna.tsinghua.edu.cn/simple',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    });

    let timedOut = false;
    let pdf2zhDone = false;
    let edgeTtsDone = false;
    let pdf2zhErr = '';
    let edgeTtsErr = '';

    const timer = setTimeout(() => {
      if (job.status !== 'running') return;
      timedOut = true;
      job.log.push('安装超时（20 分钟），已终止');
      killChild(job.child);
    }, 20 * 60 * 1000);
    if (timer.unref) timer.unref();

    function runSingleStep(label, args, done) {
      let stepSettled = false;
      const settle = (errMsg) => {
        if (stepSettled) return;
        stepSettled = true;
        done(errMsg || '');
      };
      if (timedOut || job.aborted) {
        settle(timedOut ? '安装超时' : '安装已终止');
        return;
      }
      job.log.push('> uv ' + args.join(' '));
      let child;
      try {
        child = cp.spawn(uv, args, { env, windowsHide: true });
      } catch (e) {
        settle('启动 uv 失败：' + e.message);
        return;
      }
      job.child = trackChild(child);
      if (child.stdout) child.stdout.on('data', (d) => pushLog(job, d.toString()));
      if (child.stderr) child.stderr.on('data', (d) => pushLog(job, d.toString()));
      child.on('error', (e) => settle(label + '失败：' + e.message));
      child.on('close', (code) => {
        settle(code === 0 ? '' : label + '失败（退出码 ' + code + '）');
      });
    }

    // pdf2zh 的两个依赖没有锁版本，最新版会破坏导入（2026-11 实测）：
    //   tencentcloud-sdk-python-tmt 3.1+ 删掉了 TextTranslateRequest
    //   bitstring 5.x 删掉了 BitStream
    // 所以装完 pdf2zh 后再把这两个钉回可用版本；若 pdf2zh 失败则跳过此步，不阻断 edge-tts。
    function runPdf2zhGroup(next) {
      if (!wantPdf2zh || timedOut || job.aborted) {
        next();
        return;
      }
      runSingleStep(
        '安装 pdf2zh',
        ['tool', 'install', '--python', '3.12', '--force', 'pdf2zh'],
        (err) => {
          if (timedOut || job.aborted) {
            if (err) pdf2zhErr = err;
            next();
            return;
          }
          if (err) {
            pdf2zhErr = err;
            pdf2zhDone = true;
            if (wantEdgeTts) {
              job.log.push('pdf2zh 安装失败，将继续安装语音引擎 edge-tts');
            }
            next();
            return;
          }
          invalidateToolCache();
          const py = findPdf2zhPython() || toolPythonPath();
          runSingleStep(
            '修正依赖版本',
            [
              'pip',
              'install',
              '--python',
              py,
              'tencentcloud-sdk-python-tmt<3.1',
              'bitstring<4.2',
            ],
            (err2) => {
              if (err2) {
                pdf2zhErr = err2;
                if (wantEdgeTts && !timedOut && !job.aborted) {
                  job.log.push('pdf2zh 依赖修正失败，将继续安装语音引擎 edge-tts');
                }
              }
              if (!timedOut && !job.aborted) {
                pdf2zhDone = true;
              }
              next();
            }
          );
        }
      );
    }

    function runEdgeTtsGroup(next) {
      if (!wantEdgeTts || timedOut || job.aborted) {
        next();
        return;
      }
      runSingleStep(
        '安装语音引擎 edge-tts',
        ['tool', 'install', '--python', '3.12', '--force', 'edge-tts'],
        (err) => {
          if (err) edgeTtsErr = err;
          if (!timedOut && !job.aborted) {
            edgeTtsDone = true;
          }
          next();
        }
      );
    }

    function finish() {
      try {
        invalidateToolCache();
        tts.resetWorkerFailures();
        const engine = engineInfo();

        if (wantPdf2zh) {
          if (!pdf2zhDone && timedOut) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr || '安装超时',
            };
          } else if (!pdf2zhDone && job.aborted) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr || '安装已终止',
            };
          } else if (pdf2zhErr) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: pdf2zhErr,
            };
          } else if (engine.available) {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: true,
              path: engine.path,
              error: '',
            };
          } else {
            job.meta.results.pdf2zh = {
              requested: true,
              ok: false,
              path: '',
              error: '安装结束，但仍未找到 pdf2zh',
            };
          }
        }

        if (wantEdgeTts) {
          if (!edgeTtsDone && timedOut) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr || '安装超时',
            };
          } else if (!edgeTtsDone && job.aborted) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr || '安装已终止',
            };
          } else if (edgeTtsErr) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: edgeTtsErr,
            };
          } else if (engine.tts && engine.tts.available) {
            job.meta.results.edgeTts = {
              requested: true,
              ok: true,
              path: engine.tts.path,
              error: '',
            };
          } else {
            job.meta.results.edgeTts = {
              requested: true,
              ok: false,
              path: '',
              error: '安装结束，但仍未找到 edge-tts',
            };
          }
        }

        job.meta.partial =
          target === 'all' &&
          job.meta.results.pdf2zh.ok !== job.meta.results.edgeTts.ok;

        if (engine.tts && engine.tts.available) {
          try {
            Promise.resolve(tts.warmTtsWorker()).catch(() => {});
          } catch (_) {}
        }

        const allOk =
          (!wantPdf2zh || job.meta.results.pdf2zh.ok) &&
          (!wantEdgeTts || job.meta.results.edgeTts.ok);

        if (allOk) {
          job.status = 'done';
          job.progress = 100;
          const donePaths = [];
          if (wantPdf2zh && job.meta.results.pdf2zh.path) donePaths.push(job.meta.results.pdf2zh.path);
          if (wantEdgeTts && job.meta.results.edgeTts.path) donePaths.push(job.meta.results.edgeTts.path);
          job.log.push('安装完成：' + (donePaths.join('；') || target));
        } else {
          const failMsgs = [];
          if (wantPdf2zh && !job.meta.results.pdf2zh.ok) {
            failMsgs.push('pdf2zh：' + job.meta.results.pdf2zh.error);
          }
          if (wantEdgeTts && !job.meta.results.edgeTts.ok) {
            failMsgs.push('edge-tts：' + job.meta.results.edgeTts.error);
          }
          let summary = failMsgs.join('；') || '安装失败';
          if (job.meta.partial) {
            const okLabel = job.meta.results.edgeTts.ok ? 'edge-tts' : 'pdf2zh';
            summary = '部分安装失败（' + okLabel + ' 已就绪）：' + summary;
          }
          job.status = 'error';
          job.error = summary + '\n' + job.log.slice(-8).join('\n');
        }
        job.endedAt = Date.now();
      } finally {
        clearTimeout(timer);
        job.child = null;
        if (activeInstallJob === job) activeInstallJob = null;
      }
    }

    try {
      runPdf2zhGroup(() => runEdgeTtsGroup(finish));
    } catch (e) {
      clearTimeout(timer);
      job.child = null;
      if (activeInstallJob === job) activeInstallJob = null;
      job.status = 'error';
      job.error = '安装调度异常：' + ((e && e.message) || String(e));
      job.endedAt = Date.now();
    }
    return { job: publicJob(job) };
  }

  return {
    startInstall,
    abortActiveInstallJob,
  };
}

module.exports = {
  createInstaller,
};
