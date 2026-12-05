# 架构说明

FolioPrism 是一个本地优先的桌面阅读器：Electron 只负责窗口与系统集成，真正的界面是跑在 `127.0.0.1` 上的一个零依赖 Node HTTP 服务提供的网页。因此同一份前端既能在桌面窗口里跑，也能用 `npm run web` 在普通浏览器里跑。

## 分层

```text
src/
  main/index.js        Electron 主进程：窗口、菜单、单实例、文件关联、IPC
  preload/index.js     contextBridge 暴露给页面的最小接口（window.readerNative）
  server/              本地 HTTP 服务（零第三方依赖，严格单向分层）
    index.js           薄总装入口：CLI 参数、HTTP 服务生命周期与总装配
    http_utils.js      JSON/纯文本响应、请求体解析、并发限流与批量异步日志
    auth.js            本机访问令牌、HttpOnly Cookie、一次性票据、DNS 重绑定与 CSRF 防护
    files.js           safeJoin 路径校验、MIME 策略、Range 传输、编码探测与递归找图
    routes/            按业务域拆分的路由处理器（static.js / files.js / translate.js）
  translator/          服务端翻译、查词、语音与 PDF 引擎（工厂装配，严格单向分层）
    index.js           薄总装入口，对外统一导出全部 37 个接口
    http.js            无状态 HTTP 请求、重试、重定向跟踪与并发限流
    config.js          数据目录迁移、语言表、配置持久化与 safeStorage 加密管理
    runtime.js         外部工具探测缓存、子进程生命周期、任务进度表与过期缓存清理
    engines.js         Bing/Google/OpenAI 文本翻译、缓存、有道查词与语言检测
    tts.js             Edge TTS 常驻 Worker 守护、CLI 回退与流式音频缓存
    pdf.js             PDF 文本/分栏抽取与 pdf2zh 翻译三段自动回退
    installer.js       uv 独立解耦安装 pdf2zh / edge-tts 与依赖版本修正
    python/            独立 Python 脚本（tts_worker.py / pdf2zh_wrapper.py / pdf_pages_extract.py）
  shared/formats.js    前后端共享的格式注册表（UMD：Node require 与浏览器 <script> 同一份）
  shared/pdf_layout.js PDF 版面重构引擎（UMD：多栏 X-Y Cut、首字下沉、断词拼接，供前端流式阅读与单测复用）
  renderer/            纯前端，无构建步骤
    index.html
    app.js             六种渲染器 + 双语引擎 + 朗读 + 查找 + 灯箱
    style.css
    vendor/            npm run setup 从 node_modules 复制，不入库
```

依赖方向是单向的，不要反向引入：

```text
main ──▶ server ──▶ translator
  │         │
  └─────────┴──▶ shared/formats
renderer ──(HTTP / IPC)──▶ server / main
  │
  └──(/shared/*.js)──▶ shared/formats, shared/pdf_layout
```

`renderer` 不 `require` 任何 Node 模块，只通过 HTTP 接口和 `window.readerNative` 与后端通信；`shared/` 下的共享模块（`shared/formats.js`、`shared/pdf_layout.js`）均刻意写成 UMD，Node 侧通过 `require` 加载（如主进程、服务端与单元测试），浏览器侧由服务端 `/shared/<path>` 路由提供并经 `<script>` 加载。

## 运行方式

- **桌面**：`npm start` → `src/main/index.js` 调 `server.start()` 拿到端口，窗口指向 `http://127.0.0.1:<port>/?token=…`。
- **纯浏览器**：`npm run web`（或双击 `start.bat`）直接运行 `src/server/index.js`，服务自己打开系统浏览器。
- **打包**：`npm run dist` → `scripts/pack.js` 用 `@electron/packager` 产出 `dist/FolioPrism-win32-x64/`，再用 `installer/FolioPrism.iss` 做安装包。

## 安全边界

服务只监听 `127.0.0.1`，但「本机」不等于「本应用」，所以：

- 除 `/api/health` 外都要求 128 位随机令牌；首次带 `?token=` 的访问会 302 并换成 `HttpOnly` Cookie。
- `isLocalHostHeader()` 只接受 `127.0.0.1` / `localhost`，`isCrossSiteRequest()` 拒绝跨站 `Origin` 与 `Sec-Fetch-Site`，抵御 DNS 重绑定。
- `safeJoin()` 做目录前缀校验；`/api/asset` 先 `realpath` 解开符号链接再卡扩展名白名单；`/api/raw` 对非白名单类型强制下载并加 sandbox CSP。

## 打包白名单

`scripts/pack.js` 用白名单而不是黑名单：只有 `package.json`、`src/`、`build/` 会进包。新增的调试脚本、`.env`、临时笔记默认进不去；如果漏掉了 `src/` 里的运行时代码，打包版启动会立刻报错，而不是悄悄发布一个坏包。

## 发布门禁

`scripts/verify-release.js` 在打 tag 前跑，检查版本号同步、`app.asar` 与源码的 SHA256 一致（遍历 `src/` 全部文件，不写死清单）、旧崩溃代码不存在、文件对话框筛选器覆盖全部可打开扩展名，以及 `dist/release/` 里安装包与 SHA256SUMS 的一致性。

`.github/workflows/ci.yml` 在每次 PR / push 时跑 Windows 的完整测试与 `npm run verify`，以及 Ubuntu 的单元测试。
