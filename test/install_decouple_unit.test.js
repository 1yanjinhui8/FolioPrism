'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { loadRendererIntoSandbox } = require('./helpers/load_renderer');

/** uv 工具环境里的 Python 可执行文件名（Windows 带 .exe，Linux/macOS 不带） */
const PY_NAME = process.platform === 'win32' ? 'python.exe' : 'python';

const ROOT_DIR = path.resolve(__dirname, '..');
const TRANSLATOR_PATH = require.resolve('../src/translator');
const SERVER_PATH = path.join(ROOT_DIR, 'src', 'server', 'index.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

function ensureFile(filePath, content = 'stub') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 90000 + Math.floor(Math.random() * 9000);
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

async function waitForJobDone(translator, jobId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = translator.getJob(jobId);
    if (job && job.status !== 'running') return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for install job ' + jobId);
}

async function withIsolatedTranslator(options, fn) {
  const opts = typeof options === 'function' ? {} : options || {};
  const callback = typeof options === 'function' ? options : fn;

  const tmpRoot = makeTempDir('fp-install-unit-');
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });

  const prevEnv = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    PATH: process.env.PATH,
  };
  process.env.LOCALAPPDATA = localAppData;
  process.env.APPDATA = appData;
  process.env.USERPROFILE = userProfile;
  process.env.HOME = userProfile;
  process.env.PATH = pathDir;

  let uvPath = '';
  if (opts.withUv !== false) {
    uvPath = ensureFile(path.join(userProfile, '.local', 'bin', 'uv.exe'), 'fake-uv');
  }

  const origExecFileSync = cp.execFileSync;
  const origSpawn = cp.spawn;

  // 隔离 where.exe，避免命中宿主机真实安装的 uv / pdf2zh / edge-tts
  cp.execFileSync = function patchedExecFileSync(file, args) {
    if (String(file).toLowerCase().includes('where')) {
      const target = String((args && args[0]) || '').toLowerCase();
      if (target === 'uv' && uvPath && fs.existsSync(uvPath)) return uvPath + '\r\n';
      const err = new Error('INFO: Could not find files for the given pattern(s).');
      err.status = 1;
      throw err;
    }
    return origExecFileSync.apply(this, arguments);
  };

  const spawned = [];
  const workerSpawns = [];
  cp.spawn = function patchedSpawn(cmd, args, spawnOpts) {
    const cmdLower = String(cmd).toLowerCase();
    if (cmdLower.includes('taskkill')) {
      const tk = makeFakeChild();
      process.nextTick(() => {
        tk.exitCode = 0;
        tk.emit('close', 0);
      });
      return tk;
    }
    if (
      (cmdLower.endsWith('python.exe') || cmdLower.endsWith('python')) &&
      Array.isArray(args) &&
      args[0] === '-u' &&
      args[1] === '-c'
    ) {
      workerSpawns.push({ cmd, args: args.slice() });
      const workerChild = makeFakeChild();
      process.nextTick(() => {
        workerChild.stdout.write(JSON.stringify({ type: 'ready' }) + '\n');
      });
      return workerChild;
    }
    spawned.push({ cmd, args: Array.isArray(args) ? args.slice() : [], opts: spawnOpts });
    if (typeof opts.onSpawn === 'function') {
      return opts.onSpawn(cmd, args || [], {
        tmpRoot,
        localAppData,
        appData,
        userProfile,
        uvPath,
        makeFakeChild,
        ensureFile,
      });
    }
    const child = makeFakeChild();
    process.nextTick(() => {
      child.exitCode = 0;
      child.emit('close', 0);
    });
    return child;
  };

  delete require.cache[TRANSLATOR_PATH];
  const translator = require(TRANSLATOR_PATH);

  try {
    await callback({
      translator,
      tmpRoot,
      localAppData,
      appData,
      userProfile,
      uvPath,
      spawned,
      workerSpawns,
      ensureFile,
      makeFakeChild,
    });
  } finally {
    try {
      translator.killAllChildren();
    } catch (_) {}
    cp.spawn = origSpawn;
    cp.execFileSync = origExecFileSync;
    delete require.cache[TRANSLATOR_PATH];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmrf(tmpRoot);
  }
}

/* ------------------------------------------------------------------ */
/* Part A: src/translator/index.js 直接单元测试                         */
/* ------------------------------------------------------------------ */

test('startInstall throws uv-missing when uv is absent in isolated environment', async () => {
  await withIsolatedTranslator({ withUv: false }, async ({ translator }) => {
    assert.equal(translator.status().engine.uv, '');
    assert.throws(
      () => translator.startInstall(),
      (err) => err && err.code === 'uv-missing'
    );
  });
});

test('startInstall rejects invalid target and malformed opts with invalid-target without leaking active job', async () => {
  await withIsolatedTranslator({}, async ({ translator, appData, ensureFile }) => {
    const badInputs = [
      { target: 'foo' },
      { target: '' },
      { target: null },
      { target: 123 },
      'edge-tts',
      [],
    ];
    for (const bad of badInputs) {
      assert.throws(
        () => translator.startInstall(bad),
        (err) => err && err.code === 'invalid-target',
        'Expected invalid-target for ' + JSON.stringify(bad)
      );
    }

    // 确认未残留运行中的安装任务，随后合法调用可正常启动
    ensureFile(path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe'));
    const started = translator.startInstall({ target: 'edge-tts' });
    assert.equal(started.job.meta.target, 'edge-tts');
    const finished = await waitForJobDone(translator, started.job.id);
    assert.equal(finished.status, 'done');
  });
});

test('startInstall throws install-busy while running, isolates meta snapshot, and clears on finish', async () => {
  let pendingChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        pendingChild = makeFakeChild();
        return pendingChild;
      },
    },
    async ({ translator, appData, ensureFile }) => {
      const started = translator.startInstall({ target: 'edge-tts' });
      assert.equal(started.job.status, 'running');
      assert.equal(started.job.meta.target, 'edge-tts');
      assert.equal(started.job.meta.results.edgeTts.requested, true);
      assert.equal(started.job.meta.results.edgeTts.ok, false);

      assert.throws(
        () => translator.startInstall({ target: 'pdf2zh' }),
        (err) => err && err.code === 'install-busy' && err.job && err.job.id === started.job.id
      );
      assert.throws(
        () => translator.startInstall({ target: 'edge-tts' }),
        (err) => err && err.code === 'install-busy'
      );

      ensureFile(path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe'));
      pendingChild.exitCode = 0;
      pendingChild.emit('close', 0);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(finished.status, 'done');
      assert.equal(finished.meta.results.edgeTts.ok, true);
      // 初始返回的 job.meta 必须是独立快照，不会被后续 finish() 原地修改
      assert.equal(started.job.meta.results.edgeTts.ok, false);

      // 任务结束后应允许下一次安装
      const second = translator.startInstall({ target: 'edge-tts' });
      assert.equal(second.job.status, 'running');
      pendingChild.exitCode = 0;
      pendingChild.emit('close', 0);
      const secondDone = await waitForJobDone(translator, second.job.id);
      assert.equal(secondDone.status, 'done');
    }
  );
});

test('target=all: pdf2zh step-0 exit 1 skips dep-patch and still installs edge-tts and warms worker', async () => {
  let expectedEdgePath = '';
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            child.stderr.write('pdf2zh build failed\n');
            child.exitCode = 1;
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            expectedEdgePath = ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe')
            );
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', PY_NAME)
            );
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'all' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(
        spawned.some((s) => s.args[0] === 'pip'),
        false,
        'dep-patch (uv pip install) must be skipped when pdf2zh install fails'
      );
      assert.equal(
        spawned.some((s) => s.args.includes('edge-tts')),
        true,
        'edge-tts install must still run when pdf2zh fails'
      );
      assert.equal(finished.status, 'error');
      assert.ok(finished.error.length > 0);
      assert.equal(finished.meta.target, 'all');
      assert.equal(finished.meta.partial, true);
      assert.deepEqual(finished.meta.results.pdf2zh.requested, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.pdf2zh.path, '');
      assert.ok(finished.meta.results.pdf2zh.error.length > 0);
      assert.equal(finished.meta.results.edgeTts.requested, true);
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(finished.meta.results.edgeTts.path, expectedEdgePath);
      assert.equal(finished.meta.results.edgeTts.error, '');
      assert.equal(translator.status().engine.tts.available, true);
      assert.equal(translator.status().engine.available, false);
      assert.ok(workerSpawns.length >= 1, 'warmTtsWorker must be invoked when tts is available');
    }
  );
});

test('target=all: pdf2zh child error event skips dep-patch, settles once, and still installs edge-tts', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            // 先触发 error 再触发 close，验证 stepSettled 防重入
            child.emit('error', new Error('spawn EACCES'));
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe')
            );
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', PY_NAME)
            );
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall();
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.filter((s) => s.args.includes('edge-tts')).length, 1);
      assert.equal(spawned.some((s) => s.args[0] === 'pip'), false);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.target, 'all');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.ok(finished.meta.results.pdf2zh.error.includes('EACCES'));
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.ok(workerSpawns.length >= 1);
    }
  );
});

test('target=all: pdf2zh ok + dep-patch fail still installs edge-tts and marks results.pdf2zh.ok=false', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'pdf2zh.exe')
            );
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'pdf2zh', 'Scripts', PY_NAME)
            );
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          if (args[0] === 'pip') {
            child.stderr.write('bitstring conflict\n');
            child.exitCode = 1;
            child.emit('close', 1);
            return;
          }
          if (args.includes('edge-tts')) {
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe')
            );
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', PY_NAME)
            );
            child.exitCode = 0;
            child.emit('close', 0);
            return;
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'all' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.some((s) => s.args[0] === 'pip'), true);
      assert.equal(spawned.some((s) => s.args.includes('edge-tts')), true);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.ok(finished.meta.results.pdf2zh.error.includes('修正依赖版本'));
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.ok(workerSpawns.length >= 1);
    }
  );
});

test('target=edge-tts installs only edge-tts, never invokes pdf2zh or pip, and warms worker', async () => {
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('edge-tts')) {
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe')
            );
            ctx.ensureFile(
              path.join(ctx.appData, 'uv', 'tools', 'edge-tts', 'Scripts', PY_NAME)
            );
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned, workerSpawns }) => {
      const started = translator.startInstall({ target: 'edge-tts' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.length, 1);
      assert.deepEqual(spawned[0].args, ['tool', 'install', '--python', '3.12', '--force', 'edge-tts']);
      assert.equal(finished.status, 'done');
      assert.equal(finished.progress, 100);
      assert.equal(finished.meta.target, 'edge-tts');
      assert.equal(finished.meta.partial, false);
      assert.equal(finished.meta.results.pdf2zh.requested, false);
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.edgeTts.requested, true);
      assert.equal(finished.meta.results.edgeTts.ok, true);
      assert.equal(translator.status().engine.tts.available, true);
      assert.ok(workerSpawns.length >= 1);
    }
  );
});

test('target=pdf2zh runs only pdf2zh + dynamic findPdf2zhPython() dep-patch despite prior empty toolCache', async () => {
  let customPythonPath = '';
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            // 安装到非默认目录（%USERPROFILE%\.local\bin），且在 step 0 之前不存在
            ctx.ensureFile(path.join(ctx.userProfile, '.local', 'bin', 'pdf2zh.exe'));
            customPythonPath = ctx.ensureFile(
              path.join(ctx.userProfile, '.local', 'bin', PY_NAME)
            );
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator, spawned }) => {
      // 安装前先探测一次，让 toolCache.pdf2zh 写入空值缓存（10s TTL）
      const before = translator.status();
      assert.equal(before.engine.available, false);

      const started = translator.startInstall({ target: 'pdf2zh' });
      const finished = await waitForJobDone(translator, started.job.id);

      assert.equal(spawned.length, 2);
      assert.equal(spawned.some((s) => s.args.includes('edge-tts')), false);
      const pipCall = spawned.find((s) => s.args[0] === 'pip');
      assert.ok(pipCall, 'dep-patch pip call should run');
      const pyIdx = pipCall.args.indexOf('--python');
      assert.ok(pyIdx >= 0);
      assert.equal(
        pipCall.args[pyIdx + 1],
        customPythonPath,
        'dep-patch must use dynamically resolved findPdf2zhPython() after step 0'
      );

      assert.equal(finished.status, 'done');
      assert.equal(finished.meta.target, 'pdf2zh');
      assert.equal(finished.meta.partial, false);
      assert.equal(finished.meta.results.pdf2zh.requested, true);
      assert.equal(finished.meta.results.pdf2zh.ok, true);
      assert.equal(finished.meta.results.edgeTts.requested, false);
    }
  );
});

test('killAllChildren aborts active install job and prevents subsequent edge-tts launch', async () => {
  let activeChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: () => {
        activeChild = makeFakeChild();
        return activeChild;
      },
    },
    async ({ translator, spawned }) => {
      const started = translator.startInstall({ target: 'all' });
      assert.equal(spawned.length, 1);

      translator.killAllChildren();
      activeChild.exitCode = 1;
      activeChild.emit('close', 1);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(spawned.length, 1, 'aborted install must not spawn dep-patch or edge-tts');
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.results.pdf2zh.ok, false);
      assert.equal(finished.meta.results.edgeTts.ok, false);
    }
  );
});

test('R1-C5: target=all preserves results.pdf2zh.ok=true when group 1 completes before group 2 is aborted', async () => {
  let edgeChild = null;
  await withIsolatedTranslator(
    {
      onSpawn: (_cmd, args, ctx) => {
        const child = makeFakeChild();
        if (args.includes('edge-tts')) {
          edgeChild = child;
          return child;
        }
        process.nextTick(() => {
          if (args.includes('pdf2zh')) {
            ctx.ensureFile(path.join(ctx.appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'pdf2zh.exe'));
            ctx.ensureFile(path.join(ctx.appData, 'uv', 'tools', 'pdf2zh', 'Scripts', PY_NAME));
          }
          child.exitCode = 0;
          child.emit('close', 0);
        });
        return child;
      },
    },
    async ({ translator }) => {
      const started = translator.startInstall({ target: 'all' });
      const deadline = Date.now() + 3000;
      while (!edgeChild && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(edgeChild, 'edge-tts step should have started after pdf2zh group completed');

      translator.killAllChildren();
      edgeChild.exitCode = 1;
      edgeChild.emit('close', 1);

      const finished = await waitForJobDone(translator, started.job.id);
      assert.equal(finished.status, 'error');
      assert.equal(finished.meta.partial, true);
      assert.equal(finished.meta.results.pdf2zh.ok, true);
      assert.equal(finished.meta.results.pdf2zh.error, '');
      assert.equal(finished.meta.results.edgeTts.ok, false);
      assert.ok(finished.meta.results.edgeTts.error.length > 0);
    }
  );
});

/* ------------------------------------------------------------------ */
/* Part B: src/server/index.js 真实 HTTP 接口集成测试                   */
/* ------------------------------------------------------------------ */

function httpJsonRequest(port, token, method, urlPath, rawBody) {
  return new Promise((resolve, reject) => {
    const headers = {
      'x-reader-token': token,
    };
    let payload = null;
    if (rawBody !== undefined && rawBody !== null) {
      payload = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, text, json });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function withServerHarness(options, fn) {
  const opts = options || {};
  const tmpRoot = makeTempDir('fp-install-http-');
  const localAppData = path.join(tmpRoot, 'local');
  const appData = path.join(tmpRoot, 'roaming');
  const userProfile = path.join(tmpRoot, 'home');
  const pathDir = path.join(tmpRoot, 'bin');
  const docsDir = path.join(tmpRoot, 'docs');
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(userProfile, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'hello.md'), '# Hello\n', 'utf8');

  let uvPath = '';
  if (opts.withUv !== false) {
    uvPath = ensureFile(path.join(userProfile, '.local', 'bin', 'uv.exe'), 'fake-uv');
  }

  const token = 'test-install-token-2026';
  const scenario = opts.scenario || 'default';
  const harnessPath = path.join(tmpRoot, 'server_harness.js');
  fs.writeFileSync(
    harnessPath,
    [
      `'use strict';`,
      `const cp = require('node:child_process');`,
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const { EventEmitter } = require('node:events');`,
      `const { PassThrough } = require('node:stream');`,
      `const uvPath = ${JSON.stringify(uvPath)};`,
      `const appData = ${JSON.stringify(appData)};`,
      `const scenario = ${JSON.stringify(scenario)};`,
      `function ensureFile(p) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'stub', 'utf8'); return p; }`,
      `function fakeChild() {`,
      `  const c = new EventEmitter();`,
      `  c.pid = 95000 + Math.floor(Math.random() * 4000);`,
      `  c.killed = false;`,
      `  c.exitCode = null;`,
      `  c.stdin = new PassThrough();`,
      `  c.stdout = new PassThrough();`,
      `  c.stderr = new PassThrough();`,
      `  c.kill = () => { c.killed = true; return true; };`,
      `  return c;`,
      `}`,
      `const origExecFileSync = cp.execFileSync;`,
      `cp.execFileSync = function (file, args) {`,
      `  if (String(file).toLowerCase().includes('where')) {`,
      `    const t = String((args && args[0]) || '').toLowerCase();`,
      `    if (t === 'uv' && uvPath && fs.existsSync(uvPath)) return uvPath + '\\r\\n';`,
      `    const err = new Error('not found'); err.status = 1; throw err;`,
      `  }`,
      `  return origExecFileSync.apply(this, arguments);`,
      `};`,
      `cp.spawn = function (cmd, args) {`,
      `  const cmdLower = String(cmd).toLowerCase();`,
      `  const a = Array.isArray(args) ? args : [];`,
      `  if (cmdLower.includes('taskkill')) {`,
      `    const tk = fakeChild(); process.nextTick(() => { tk.exitCode = 0; tk.emit('close', 0); }); return tk;`,
      `  }`,
      `  if (cmdLower.endsWith('python.exe') && a[0] === '-u' && a[1] === '-c') {`,
      `    const wc = fakeChild(); process.nextTick(() => wc.stdout.write('{"type":"ready"}\\n')); return wc;`,
      `  }`,
      `  const c = fakeChild();`,
      `  const delay = scenario === 'slow-edge' && a.includes('edge-tts') ? 350 : 20;`,
      `  setTimeout(() => {`,
      `    if (a.includes('pdf2zh')) {`,
      `      if (scenario === 'pdf2zh-fail-edge-ok') {`,
      `        c.stderr.write('simulated pdf2zh failure\\n');`,
      `        c.exitCode = 1; c.emit('close', 1); return;`,
      `      }`,
      `      ensureFile(path.join(appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'pdf2zh.exe'));`,
      `      ensureFile(path.join(appData, 'uv', 'tools', 'pdf2zh', 'Scripts', 'python.exe'));`,
      `    }`,
      `    if (a.includes('edge-tts')) {`,
      `      ensureFile(path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'edge-tts.exe'));`,
      `      ensureFile(path.join(appData, 'uv', 'tools', 'edge-tts', 'Scripts', 'python.exe'));`,
      `    }`,
      `    c.exitCode = 0; c.emit('close', 0);`,
      `  }, delay);`,
      `  return c;`,
      `};`,
      `process.argv.push('--token=${token}', '--no-open');`,
      `const server = require(${JSON.stringify(SERVER_PATH)});`,
      `server.start({ port: 0, root: ${JSON.stringify(docsDir)}, openBrowser: false }).then((p) => {`,
      `  process.stdout.write(JSON.stringify({ ready: true, port: p, token: server.getToken() }) + '\\n');`,
      `});`,
      `process.stdin.setEncoding('utf8');`,
      `process.stdin.on('data', (d) => { if (d.includes('shutdown')) { server.shutdown(); setTimeout(() => process.exit(0), 50); } });`,
    ].join('\n'),
    'utf8'
  );

  const srv = cp.spawn(process.execPath, [harnessPath], {
    cwd: ROOT_DIR,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      LOCALAPPDATA: localAppData,
      APPDATA: appData,
      USERPROFILE: userProfile,
      HOME: userProfile,
      PATH: pathDir,
    }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  srv.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  try {
    const info = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
      srv.stdout.on('data', (d) => {
        buf += d.toString();
        const line = buf.split(/\r?\n/).find((l) => l.includes('"ready":true'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
      srv.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error('server exited early code=' + code + ' stderr=' + stderr));
      });
    });

    assert.ok(Number.isInteger(info.port) && info.port > 0, 'ephemeral port:0 must bind >0 port');
    await fn({ port: info.port, token: info.token });
  } finally {
    try {
      srv.stdin.write('shutdown\n');
    } catch (_) {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          srv.kill();
        } catch (_) {}
        resolve();
      }, 1500);
      srv.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmrf(tmpRoot);
  }
}

async function pollHttpJob(port, token, jobId, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await httpJsonRequest(
      port,
      token,
      'GET',
      '/api/pdf-translate/status?id=' + encodeURIComponent(jobId)
    );
    assert.equal(res.status, 200);
    if (res.json && res.json.job && res.json.job.status !== 'running') {
      return res.json.job;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('HTTP job poll timeout for ' + jobId);
}

test('HTTP POST /api/pdf-engine/install validates JSON, targets, empty body default, and uv-missing', async () => {
  await withServerHarness({ withUv: false }, async ({ port, token }) => {
    const badJson = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', '{bad');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.code, 'invalid-json');

    for (const nonObj of ['[]', 'null', '123']) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', nonObj);
      assert.equal(r.status, 400, 'Expected 400 for body ' + nonObj);
      assert.equal(r.json.code, 'invalid-json');
    }

    for (const badTarget of [
      { target: 'bogus' },
      { target: '' },
      { target: null },
      { target: 123 },
    ]) {
      const r = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', badTarget);
      assert.equal(r.status, 400, 'Expected 400 for ' + JSON.stringify(badTarget));
      assert.equal(r.json.code, 'invalid-target');
    }

    // 空请求体应默认 target='all' 并触发 uv-missing（而非 invalid-target / invalid-json）
    const noUv = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', null);
    assert.equal(noUv.status, 400);
    assert.equal(noUv.json.code, 'uv-missing');
  });
});

test('HTTP POST /api/pdf-engine/install supports empty body default=all, edge-tts target, and 409 install-busy', async () => {
  await withServerHarness({ scenario: 'slow-edge' }, async ({ port, token }) => {
    const startEdge = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {
      target: 'edge-tts',
    });
    assert.equal(startEdge.status, 200);
    assert.equal(startEdge.json.ok, true);
    assert.equal(startEdge.json.job.meta.target, 'edge-tts');

    // 并发安装返回 409 install-busy
    const busy = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {
      target: 'pdf2zh',
    });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, 'install-busy');

    const edgeDone = await pollHttpJob(port, token, startEdge.json.job.id);
    assert.equal(edgeDone.status, 'done');
    assert.equal(edgeDone.meta.target, 'edge-tts');
    assert.equal(edgeDone.meta.results.edgeTts.ok, true);
    assert.equal(edgeDone.meta.results.pdf2zh.requested, false);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.tts.available, true);
    assert.equal(st.json.engine.available, false);

    // 空 HTTP body（Content-Length: 0）默认 target='all'
    const startDefault = await httpJsonRequest(
      port,
      token,
      'POST',
      '/api/pdf-engine/install',
      null
    );
    assert.equal(startDefault.status, 200);
    assert.equal(startDefault.json.ok, true);
    assert.equal(startDefault.json.job.meta.target, 'all');
    const allDone = await pollHttpJob(port, token, startDefault.json.job.id);
    assert.equal(allDone.status, 'done');
  });
});

test('HTTP POST /api/pdf-engine/install with {} reports partial success when pdf2zh fails and edge-tts succeeds', async () => {
  await withServerHarness({ scenario: 'pdf2zh-fail-edge-ok' }, async ({ port, token }) => {
    const started = await httpJsonRequest(port, token, 'POST', '/api/pdf-engine/install', {});
    assert.equal(started.status, 200);
    assert.equal(started.json.ok, true);
    assert.equal(started.json.job.meta.target, 'all');

    const doneJob = await pollHttpJob(port, token, started.json.job.id);
    assert.equal(doneJob.status, 'error');
    assert.equal(doneJob.meta.partial, true);
    assert.equal(doneJob.meta.results.pdf2zh.requested, true);
    assert.equal(doneJob.meta.results.pdf2zh.ok, false);
    assert.equal(doneJob.meta.results.edgeTts.requested, true);
    assert.equal(doneJob.meta.results.edgeTts.ok, true);

    const st = await httpJsonRequest(port, token, 'GET', '/api/translate/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.engine.available, false);
    assert.equal(st.json.engine.tts.available, true);
  });
});

// =============================================================================
// Part C: Frontend #trans-modal & installer UI decoupling unit tests (M3)
// =============================================================================

const vm = require('node:vm');

function createModalDomHarness(opts) {
  const o = opts || {};
  const formatsCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'shared', 'formats.js'), 'utf8');
  const appCode = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'app.js'), 'utf8');

  class MockElement {
    constructor(tag, id) {
      this.tagName = String(tag || 'DIV').toUpperCase();
      this.id = id || '';
      this.parentNode = null;
      this.childNodes = [];
      this._text = '';
      this._classSet = new Set();
      this.style = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.value = '';
      this.title = '';
      this.disabled = false;
      this.options = [];
      this.attributes = {};
      this.src = '';
      this.scrollTop = 0;
      this.scrollHeight = 100;
      this.classList = {
        add: (...cls) => cls.forEach((c) => c && this._classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => c && this._classSet.delete(c)),
        contains: (c) => this._classSet.has(c),
        toggle: (c, f) => {
          if (f === undefined) {
            if (this._classSet.has(c)) this._classSet.delete(c);
            else this._classSet.add(c);
          } else if (f) this._classSet.add(c);
          else this._classSet.delete(c);
        },
      };
    }
    get className() {
      return Array.from(this._classSet).join(' ');
    }
    set className(val) {
      this._classSet = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get children() { return this.childNodes; }
    get parentElement() { return this.parentNode; }
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v == null ? '' : v);
    }
    get innerHTML() {
      return this.childNodes
        .map((c) => `<${c.tagName.toLowerCase()} class="${c.className}">${c.textContent}</${c.tagName.toLowerCase()}>`)
        .join('') || this._text;
    }
    set innerHTML(html) {
      this.childNodes = [];
      this._text = '';
      // Minimal option parser for fillLangSelects()
      const optRe = /<option\s+value="([^"]*)">([^<]*)<\/option>/g;
      let m;
      this.options = [];
      while ((m = optRe.exec(String(html || ''))) !== null) {
        const opt = new MockElement('OPTION');
        opt.value = m[1];
        opt.textContent = m[2];
        this.appendChild(opt);
        this.options.push(opt);
      }
      if (!this.options.length) this._text = String(html || '');
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    }
    dispatchEvent(ev) {
      (this.listeners[ev.type] || []).forEach((fn) => fn(ev));
    }
    click() {
      // Simulate real browser PointerEvent being passed to click listener
      this.dispatchEvent({
        type: 'click',
        pointerType: 'mouse',
        target: this,
        preventDefault() {},
        stopPropagation() {},
      });
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
      else if (k === 'class') this.className = String(v);
      else if (k === 'src') this.src = String(v);
      else if (k === 'hidden') this.hidden = true;
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) { return this.getAttribute(k) !== null; }
    closest() { return null; }
    querySelectorAll(selList) {
      const out = [];
      const walk = (root, fn) => {
        for (const ch of root.childNodes) {
          fn(ch);
          walk(ch, fn);
        }
      };
      const parts = String(selList).split(',').map((s) => s.trim()).filter(Boolean);
      for (const part of parts) {
        if (part.startsWith('#')) {
          const wantId = part.slice(1);
          walk(this, (n) => { if (n.id === wantId) out.push(n); });
        } else if (part.startsWith('.')) {
          const wantCls = part.slice(1);
          walk(this, (n) => { if (n._classSet.has(wantCls)) out.push(n); });
        }
      }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const rootDoc = new MockElement('HTML');
  const body = new MockElement('BODY');
  rootDoc.appendChild(body);
  const fixedIds = {
    content: new MockElement('ARTICLE', 'content'),
    toc: new MockElement('NAV', 'toc'),
    crumb: new MockElement('SPAN', 'crumb'),
    toast: new MockElement('DIV', 'toast'),
    progress: new MockElement('DIV', 'progress'),
    continue: new MockElement('DIV', 'continue'),
    'btn-bilingual': new MockElement('BUTTON', 'btn-bilingual'),
    'btn-read': new MockElement('BUTTON', 'btn-read'),
    'tts-bar': new MockElement('DIV', 'tts-bar'),
    'tts-caption': new MockElement('SPAN', 'tts-caption'),
    'tts-count': new MockElement('SPAN', 'tts-count'),
    'tts-play': new MockElement('BUTTON', 'tts-play'),
    'tts-rate': new MockElement('SELECT', 'tts-rate'),
    'trans-modal': new MockElement('DIV', 'trans-modal'),
    'tm-service': new MockElement('SELECT', 'tm-service'),
    'tm-base': new MockElement('INPUT', 'tm-base'),
    'tm-key': new MockElement('INPUT', 'tm-key'),
    'tm-key-state': new MockElement('SPAN', 'tm-key-state'),
    'tm-key-clear': new MockElement('BUTTON', 'tm-key-clear'),
    'tm-model': new MockElement('INPUT', 'tm-model'),
    'tm-src-lang': new MockElement('SELECT', 'tm-src-lang'),
    'tm-tgt-lang': new MockElement('SELECT', 'tm-tgt-lang'),
    'tm-voice-en': new MockElement('SELECT', 'tm-voice-en'),
    'tm-voice-zh': new MockElement('SELECT', 'tm-voice-zh'),
    'tm-datadir': new MockElement('CODE', 'tm-datadir'),
    'tm-engine-status': new MockElement('SPAN', 'tm-engine-status'),
    'tm-tts-status': new MockElement('SPAN', 'tm-tts-status'),
    'tm-engine-path': new MockElement('SPAN', 'tm-engine-path'),
    'tm-log': new MockElement('PRE', 'tm-log'),
    'tm-install': new MockElement('BUTTON', 'tm-install'),
    'tm-install-tts': new MockElement('BUTTON', 'tm-install-tts'),
    'tm-save': new MockElement('BUTTON', 'tm-save'),
  };
  fixedIds['trans-modal'].hidden = true;
  fixedIds['tm-log'].hidden = true;
  fixedIds.progress.appendChild(new MockElement('I'));
  const lightbox = new MockElement('DIV', 'lightbox');
  lightbox.hidden = true;
  ['lb-backdrop', 'lb-close', 'lb-prev', 'lb-next'].forEach((cls) => {
    const ch = new MockElement('DIV');
    ch.className = cls;
    lightbox.appendChild(ch);
  });
  lightbox.appendChild(new MockElement('IMG', 'lb-img'));
  fixedIds.lightbox = lightbox;
  Object.values(fixedIds).forEach((el) => body.appendChild(el));

  const fallbackBySelector = new Map();
  function queryInDoc(selList) {
    const first = rootDoc.querySelector(selList);
    if (first) return first;
    if (!fallbackBySelector.has(selList)) fallbackBySelector.set(selList, new MockElement('DIV'));
    return fallbackBySelector.get(selList);
  }

  const postCalls = [];
  const getCalls = [];
  const engineState = {
    available: !!o.pdfAvailable,
    path: o.pdfPath || '',
    tts: {
      available: !!o.ttsAvailable,
      path: o.ttsPath || '',
    },
  };

  const sandbox = {
    console,
    // Compress only the 1500ms install poll timer so toast() 2400/2800ms timers stay intact
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms === 1500 ? 15 : ms, ...args),
    clearTimeout,
    URL,
    TextDecoder,
    Uint8Array,
    performance: { now: () => Date.now() },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
    location: { origin: 'http://127.0.0.1:7788', reload() {} },
    document: {
      readyState: 'complete',
      body,
      documentElement: {
        scrollHeight: 1000,
        clientHeight: 800,
        style: { setProperty() {} },
      },
      querySelector: (sel) => queryInDoc(sel),
      querySelectorAll: (sel) => rootDoc.querySelectorAll(sel),
      getElementById: (id) => fixedIds[id] || null,
      createElement: (t) => new MockElement(t),
      createTreeWalker: () => ({ nextNode: () => null }),
      addEventListener: () => {},
    },
    fetch: async (url, init) => {
      const u = new URL(String(url));
      const method = (init && init.method) || 'GET';
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      if (method === 'POST') postCalls.push({ pathname: u.pathname, body: bodyObj });
      else getCalls.push(u.pathname + u.search);

      if (typeof o.onFetch === 'function') {
        const custom = await o.onFetch({ pathname: u.pathname, searchParams: u.searchParams, method, body: bodyObj, engineState });
        if (custom) return custom;
      }

      if (u.pathname === '/api/config') {
        return { ok: true, status: 200, json: async () => ({ defaultRoot: ROOT_DIR, defaultFile: '' }) };
      }
      if (u.pathname === '/api/translate/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            engine: {
              available: engineState.available,
              path: engineState.path,
              tts: { available: engineState.tts.available, path: engineState.tts.path },
            },
            config: { service: 'bing', sourceLang: 'auto', targetLang: 'zh-CN', openai: {}, tts: {} },
          }),
        };
      }
      if (u.pathname === '/api/pdf-translate/current') {
        return { ok: true, status: 200, json: async () => ({ job: null, output: null }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    },
    NodeFilter: { SHOW_TEXT: 4 },
    getSelection: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    Audio: function MockAudio() {
      return {
        preload: '',
        play: () => Promise.reject(new Error('no audio')),
        pause: () => {},
      };
    },
  };

  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  sandbox.window.scrollTo = () => {};
  sandbox.DOMPurify = { sanitize: (html) => html };

  vm.runInNewContext(formatsCode, sandbox, { filename: 'src/shared/formats.js' });
  loadRendererIntoSandbox(sandbox);

  function getToasts() {
    return fixedIds.toast.childNodes.map((n) => ({
      text: n.textContent,
      className: n.className,
    }));
  }

  return { sandbox, ids: fixedIds, postCalls, getCalls, engineState, getToasts };
}

async function waitForCondition(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('HTML contract: #trans-modal exposes independent #tm-install and #tm-install-tts controls', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'src', 'renderer', 'index.html'), 'utf8');
  for (const id of [
    'id="trans-modal"',
    'id="tm-engine-status"',
    'id="tm-tts-status"',
    'id="tm-install"',
    'id="tm-install-tts"',
    'id="tm-engine-path"',
    'id="tm-log"',
  ]) {
    assert.ok(html.includes(id), 'index.html missing ' + id);
  }
  assert.ok(html.includes('安装 / 修复 PDF 引擎'), '#tm-install button label must identify PDF engine');
  assert.ok(html.includes('安装 / 修复语音引擎'), '#tm-install-tts button label must identify voice engine');
  assert.ok(html.includes('独立安装/修复'), 'modal hint must describe independent installation');
});

test('Modal UI: clicking #tm-install-tts sends { target: "edge-tts" }, disables both buttons, and leaves #tm-engine-status untouched', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-tts-1', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollCount++;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'inst-tts-1',
                status: 'running',
                log: ['installing edge-tts...'],
                meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-tts-1',
              status: 'done',
              log: ['installing edge-tts...', 'edge-tts ready'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');

  h.ids['tm-install-tts'].click();
  // Immediately after click: both buttons disabled, only #tm-tts-status shows 安装中…
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');

  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.equal(h.postCalls[0].pathname, '/api/pdf-engine/install');
  assert.deepEqual(h.postCalls[0].body, { target: 'edge-tts' });
  assert.equal(h.ids['tm-install'].disabled, false);
  assert.equal(h.ids['tm-install-tts'].disabled, false);
  assert.equal(h.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(h.ids['tm-engine-status'].textContent, '未安装');
  assert.ok(h.getToasts().some((t) => t.text.includes('语音朗读引擎安装完成')));
});

test('Modal UI: clicking #tm-install sends { target: "pdf2zh" } (no PointerEvent leakage) and updates only #tm-engine-status while running', async () => {
  let pollCount = 0;
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-pdf-1', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollCount++;
        if (pollCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'inst-pdf-1',
                status: 'running',
                log: ['installing pdf2zh...'],
                meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: false }, edgeTts: { requested: false, ok: false } } },
              },
            }),
          };
        }
        engineState.available = true;
        engineState.path = 'C:\\tools\\pdf2zh.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-pdf-1',
              status: 'done',
              log: ['installing pdf2zh...', 'pdf2zh ready'],
              meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install'].click();

  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);
  assert.equal(h.ids['tm-engine-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');

  await waitForCondition(() => !h.ids['tm-install'].disabled && pollCount >= 2);
  assert.equal(h.postCalls.length, 1);
  assert.deepEqual(h.postCalls[0].body, { target: 'pdf2zh' });
  assert.equal(h.ids['tm-engine-status'].textContent, '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '未安装');
  assert.ok(h.getToasts().some((t) => t.text.includes('PDF 翻译引擎安装完成')));
});

test('Modal UI: openTranslateSettings(true) selects target "all" or "pdf2zh" and partial failure refreshes #tm-tts-status to 已安装', async () => {
  // Case 1: both missing -> autoInstall=true sends target='all', partial failure still refreshes edge-tts
  let statusChecksAfterInstall = 0;
  let installStarted = false;
  const h1 = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        installStarted = true;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-all-partial', status: 'running', meta: { target: 'all' } } }),
        };
      }
      if (pathname === '/api/translate/status' && installStarted) {
        statusChecksAfterInstall++;
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.available = false;
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-all-partial',
              status: 'error',
              error: 'pdf2zh failed',
              log: ['pdf2zh failed', 'edge-tts succeeded'],
              meta: {
                target: 'all',
                partial: true,
                results: {
                  pdf2zh: { requested: true, ok: false, error: 'boom' },
                  edgeTts: { requested: true, ok: true, path: 'C:\\tools\\edge-tts.exe' },
                },
              },
            },
          }),
        };
      }
      return null;
    },
  });

  await h1.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => statusChecksAfterInstall >= 1 && !h1.ids['tm-install'].disabled);
  assert.deepEqual(h1.postCalls[0].body, { target: 'all' });
  assert.equal(h1.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(h1.ids['tm-tts-status'].textContent, '已安装');
  assert.ok(h1.getToasts().some((t) => t.className.includes('warn') && t.text.includes('语音引擎已安装就绪')));

  // Case 2: tts already available, pdf missing -> openTranslateSettings(true) sends target='pdf2zh'
  const h2 = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-pdf-only', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.available = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-pdf-only',
              status: 'done',
              log: ['pdf2zh ok'],
              meta: {
                target: 'pdf2zh',
                partial: false,
                results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } },
              },
            },
          }),
        };
      }
      return null;
    },
  });

  await h2.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => !h2.ids['tm-install'].disabled && h2.ids['tm-engine-status'].textContent === '已安装');
  assert.deepEqual(h2.postCalls[0].body, { target: 'pdf2zh' });
});

test('Modal UI: handles 409 install-busy, 400 uv-missing, reopen mid-install, and poll error recovery', async () => {
  // 1) 409 install-busy keeps live status via refreshEngineStatus and emits warn toast
  const hBusy = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: false,
          status: 409,
          text: async () => JSON.stringify({ error: '已有安装任务正在运行，请等待完成', code: 'install-busy' }),
        };
      }
      return null;
    },
  });

  await hBusy.sandbox.__reader.openTranslateSettings(false);
  hBusy.ids['tm-install'].click();
  await waitForCondition(() => !hBusy.ids['tm-install'].disabled && hBusy.getToasts().length > 0);
  assert.equal(hBusy.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hBusy.ids['tm-tts-status'].textContent, '已安装');
  assert.ok(hBusy.getToasts().some((t) => t.className.includes('warn') && t.text.includes('正在运行')));

  // 2) 400 uv-missing marks only targeted badge as 安装失败 and logs error
  const hUv = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: '没有找到 uv。请先安装 uv', code: 'uv-missing' }),
        };
      }
      return null;
    },
  });

  await hUv.sandbox.__reader.openTranslateSettings(false);
  hUv.ids['tm-install-tts'].click();
  await waitForCondition(() => !hUv.ids['tm-install-tts'].disabled && hUv.getToasts().length > 0);
  assert.equal(hUv.ids['tm-tts-status'].textContent, '安装失败');
  assert.equal(hUv.ids['tm-engine-status'].textContent, '未安装');
  assert.ok(hUv.ids['tm-log'].textContent.includes('uv'));
  assert.ok(hUv.getToasts().some((t) => t.className.includes('err')));

  // 3) Reopening modal mid-install preserves #tm-log & disabled buttons; poll fetch error resets lock and refreshes status
  let pollTicks = 0;
  let releaseSecondPoll;
  const secondPollGate = new Promise((r) => { releaseSecondPoll = r; });
  const hMid = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
    onFetch: async ({ pathname, method }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-mid', status: 'running', meta: { target: 'pdf2zh' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        pollTicks++;
        if (pollTicks === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ job: { id: 'inst-mid', status: 'running', log: ['step 1'], meta: { target: 'pdf2zh' } } }),
          };
        }
        await secondPollGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status boom' }) };
      }
      return null;
    },
  });

  await hMid.sandbox.__reader.openTranslateSettings(false);
  hMid.ids['tm-install'].click();
  await waitForCondition(() => pollTicks >= 1);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');

  // Reopen settings while install is still in flight
  await hMid.sandbox.__reader.openTranslateSettings(true);
  assert.equal(hMid.postCalls.length, 1, 'reopening mid-install must not start duplicate install');
  assert.equal(hMid.ids['tm-install'].disabled, true);
  assert.equal(hMid.ids['tm-install-tts'].disabled, true);
  assert.equal(hMid.ids['tm-log'].hidden, false);
  assert.equal(hMid.ids['tm-log'].textContent, 'step 1');
  assert.equal(hMid.ids['tm-engine-status'].textContent, '安装中…');

  releaseSecondPoll();
  await waitForCondition(() => !hMid.ids['tm-install'].disabled && hMid.getToasts().some((t) => t.text.includes('安装状态获取失败')));
  assert.equal(hMid.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hMid.ids['tm-tts-status'].textContent, '已安装');
});

test('PDF startArticle() 409 hint and TTS fallback hint reference independent engine buttons', async () => {
  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname }) => {
      if (pathname === '/api/pdf-text') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'PDF 引擎未安装', code: 'engine-missing' }),
        };
      }
      return null;
    },
  });

  h.sandbox.__reader.state.currentFile = 'D:\\papers\\demo.pdf';
  await h.sandbox.__reader.tts.start();
  assert.ok(
    h.getToasts().some((t) => t.text.includes('安装 / 修复 PDF 引擎') && t.text.includes('独立安装语音引擎')),
    'startArticle 409 toast must reference 安装 / 修复 PDF 引擎 and independent voice engine'
  );

  await h.sandbox.__reader.tts.speak('Hello world', null);
  assert.ok(
    h.getToasts().some((t) => t.text.includes('安装 / 修复语音引擎')),
    'TTS fallback toast must reference 安装 / 修复语音引擎'
  );
});

test('Modal UI: openTranslateSettings("edge-tts") installs only edge-tts when missing and is a no-op when tts is already available', async () => {
  // Case 1: tts already available, pdf missing -> zero POST /api/pdf-engine/install requests
  const hNoop = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: true,
  });

  await hNoop.sandbox.__reader.openTranslateSettings('edge-tts');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hNoop.postCalls.length, 0, 'openTranslateSettings("edge-tts") must not fall through to pdf2zh when tts is already available');
  assert.equal(hNoop.ids['tm-engine-status'].textContent, '未安装');
  assert.equal(hNoop.ids['tm-tts-status'].textContent, '已安装');
  assert.equal(hNoop.ids['tm-install'].disabled, false);
  assert.equal(hNoop.ids['tm-install-tts'].disabled, false);

  // Case 2: tts missing, pdf missing -> sends { target: "edge-tts" }
  const hInstall = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: 'inst-edge-only', status: 'running', meta: { target: 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'inst-edge-only',
              status: 'done',
              log: ['edge-tts ok'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      return null;
    },
  });

  await hInstall.sandbox.__reader.openTranslateSettings('edge-tts');
  await waitForCondition(() => !hInstall.ids['tm-install-tts'].disabled && hInstall.ids['tm-tts-status'].textContent === '已安装');
  assert.equal(hInstall.postCalls.length, 1);
  assert.deepEqual(hInstall.postCalls[0].body, { target: 'edge-tts' });
  assert.equal(hInstall.ids['tm-engine-status'].textContent, '未安装');
});

test('Modal UI: starting #tm-install-tts while previous poll refreshEngineStatus() is in flight preserves #tm-tts-status as 安装中…', async () => {
  // Case 1: stale GET /api/translate/status resolves with tts.available = false while #tm-install-tts is in flight
  let pdfPollDone = false;
  let staleStatusStarted = false;
  let releaseStaleStatus;
  const staleStatusGate = new Promise((r) => { releaseStaleStatus = r; });
  let releaseTtsPoll;
  const ttsPollGate = new Promise((r) => { releaseTtsPoll = r; });

  const h = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        const jobId = h.postCalls.length === 1 ? 'job-pdf-1' : 'job-tts-2';
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: jobId, status: 'running', meta: { target: h.postCalls.length === 1 ? 'pdf2zh' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        const id = searchParams.get('id');
        if (id === 'job-pdf-1') {
          pdfPollDone = true;
          engineState.available = true;
          engineState.path = 'C:\\tools\\pdf2zh.exe';
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-pdf-1',
                status: 'done',
                log: ['pdf2zh done'],
                meta: { target: 'pdf2zh', partial: false, results: { pdf2zh: { requested: true, ok: true }, edgeTts: { requested: false, ok: false } } },
              },
            }),
          };
        }
        await ttsPollGate;
        engineState.tts.available = true;
        engineState.tts.path = 'C:\\tools\\edge-tts.exe';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'job-tts-2',
              status: 'done',
              log: ['edge-tts done'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && pdfPollDone && !staleStatusStarted) {
        staleStatusStarted = true;
        await staleStatusGate;
        // Return default snapshot where engineState.available=true and tts.available=false
        return null;
      }
      return null;
    },
  });

  await h.sandbox.__reader.openTranslateSettings(false);
  h.ids['tm-install'].click();
  await waitForCondition(() => staleStatusStarted && !h.ids['tm-install-tts'].disabled);

  // User starts #tm-install-tts while pollInstall's refreshEngineStatus() is still in flight
  h.ids['tm-install-tts'].click();
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…');
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);

  // Stale refreshEngineStatus() now resolves
  releaseStaleStatus();
  await waitForCondition(() => h.ids['tm-engine-status'].textContent === '已安装');
  assert.equal(h.ids['tm-tts-status'].textContent, '安装中…', 'stale refreshEngineStatus must not clobber active 安装中… badge');
  assert.equal(h.ids['tm-install'].disabled, true);
  assert.equal(h.ids['tm-install-tts'].disabled, true);

  // Finish the edge-tts poll cleanly
  releaseTtsPoll();
  await waitForCondition(() => !h.ids['tm-install-tts'].disabled && h.ids['tm-tts-status'].textContent === '已安装');
  assert.equal(h.ids['tm-engine-status'].textContent, '已安装');

  // Case 2: stale refreshEngineStatus() fails (returns 500 -> null) after target='all' failure while #tm-install-tts is in flight
  let pdfFailPollDone = false;
  let staleFailStarted = false;
  let releaseStaleFail;
  const staleFailGate = new Promise((r) => { releaseStaleFail = r; });
  let releaseTtsFailPoll;
  const ttsFailPollGate = new Promise((r) => { releaseTtsFailPoll = r; });

  const hFail = createModalDomHarness({
    pdfAvailable: false,
    ttsAvailable: false,
    onFetch: async ({ pathname, searchParams, method, engineState }) => {
      if (pathname === '/api/pdf-engine/install' && method === 'POST') {
        const isFirst = hFail.postCalls.length === 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ job: { id: isFirst ? 'job-all-fail' : 'job-tts-next', status: 'running', meta: { target: isFirst ? 'all' : 'edge-tts' } } }),
        };
      }
      if (pathname === '/api/pdf-translate/status') {
        const id = searchParams.get('id');
        if (id === 'job-all-fail') {
          pdfFailPollDone = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              job: {
                id: 'job-all-fail',
                status: 'error',
                log: ['all failed'],
                meta: { target: 'all', partial: false, results: { pdf2zh: { requested: true, ok: false }, edgeTts: { requested: true, ok: false } } },
              },
            }),
          };
        }
        await ttsFailPollGate;
        engineState.tts.available = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            job: {
              id: 'job-tts-next',
              status: 'done',
              log: ['edge-tts ok'],
              meta: { target: 'edge-tts', partial: false, results: { pdf2zh: { requested: false, ok: false }, edgeTts: { requested: true, ok: true } } },
            },
          }),
        };
      }
      if (pathname === '/api/translate/status' && pdfFailPollDone && !staleFailStarted) {
        staleFailStarted = true;
        await staleFailGate;
        return { ok: false, status: 500, json: async () => ({ error: 'status error' }) };
      }
      return null;
    },
  });

  await hFail.sandbox.__reader.openTranslateSettings(true);
  await waitForCondition(() => staleFailStarted && !hFail.ids['tm-install-tts'].disabled);

  hFail.ids['tm-install-tts'].click();
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…');

  releaseStaleFail();
  await waitForCondition(() => hFail.getToasts().some((t) => t.text.includes('安装失败，详情见日志')));
  assert.equal(hFail.ids['tm-tts-status'].textContent, '安装中…', 'failed stale refreshEngineStatus must not clobber active 安装中… badge');

  releaseTtsFailPoll();
  await waitForCondition(() => !hFail.ids['tm-install-tts'].disabled && hFail.ids['tm-tts-status'].textContent === '已安装');
});

test('P0-3 UI: translation settings modal surfaces encrypted, pure-Web plaintext, and locked key storage hints', async () => {
  const cases = [
    {
      label: 'desktop encrypted',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true, keyStorage: 'encrypted', encryptionAvailable: true },
      expectHint: '系统级加密',
      expectClearDisabled: false,
    },
    {
      label: 'pure web empty key warns plaintext',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: false, keyStorage: 'none', encryptionAvailable: false },
      expectHint: '明文写入本机 config.json',
      expectClearDisabled: true,
    },
    {
      label: 'pure web reading desktop ciphertext shows locked & allows clear',
      openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: false, keyStorage: 'locked', encryptionAvailable: false },
      expectHint: '桌面端系统加密保存的 Key',
      expectClearDisabled: false,
    },
  ];

  for (const tc of cases) {
    const h = createModalDomHarness({
      pdfAvailable: true,
      ttsAvailable: true,
      onFetch: async ({ pathname }) => {
        if (pathname === '/api/translate/status') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              config: {
                service: 'openai',
                sourceLang: 'auto',
                targetLang: 'zh-CN',
                openai: tc.openai,
                tts: { voiceEn: 'en-US-AriaNeural', voiceZh: 'zh-CN-XiaoxiaoNeural', rate: 0 },
                dataDir: 'C:\\Users\\test\\AppData\\Local\\folioprism',
              },
              engine: { available: true, path: 'pdf2zh.exe', tts: { available: true, path: 'edge-tts.exe' } },
            }),
          };
        }
        return null;
      },
    });
    await h.sandbox.__reader.openTranslateSettings(false);
    assert.ok(
      h.ids['tm-key-state'].textContent.includes(tc.expectHint),
      `[${tc.label}] expected #tm-key-state to include ${JSON.stringify(tc.expectHint)}, got ${JSON.stringify(h.ids['tm-key-state'].textContent)}`
    );
    assert.equal(h.ids['tm-key-clear'].disabled, tc.expectClearDisabled, `[${tc.label}] #tm-key-clear disabled mismatch`);
  }
});
