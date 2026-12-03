# FolioPrism 1.7.0 第三方库解耦改动总结

- **日期**：2026-12-03
- **版本**：`1.7.0`
- **基线**：`main` @ `bf2d2f6`（1.6.0 发布后）
- **范围**：`src/renderer/app.js`、`src/renderer/index.html`、`src/renderer/style.css`、`src/server/index.js`、`src/translator/index.js`、`src/shared/pdf_layout.js`、配套测试与文档

> **一句话总结**：把「第三方库缺失 / 异常 → 整类文档打不开」拆成「能力探测 → 分级降级 → 局部隔离 → 自动回退」，并用 86 项单测与故障注入验证锁定。

> 本文记录这次改动的**问题模型、解耦原则、源码落点与验证结果**。审计阶段（2026-11-29 至 2026-12-02）的结论与验证摘要已并入 [CHANGELOG](CHANGELOG.md)；本文侧重说明「为什么这样改、改在哪些函数、失败时如何降级」。

---

## 一、原耦合模型与失效链

这次要解决的不是「某个库坏了导致某个功能不可用」，而是**入口硬门控、状态硬编码、安装串行、私有 API 直连**把局部故障放大成了整类文档不可用：

| 耦合点 | 原失效链 | 用户可见后果 |
| :--- | :--- | :--- |
| `highlight.js` / `DOMPurify` 被 `ensureLib()` 硬门控 | 任一增强库缺失 → Markdown / HTML / DOCX 入口直接抛错 | 文档打不开，双语、朗读、查词、目录全部连带失效 |
| `marked` 缺失 / `parse()` 异常 | 整份文档降级为 `<pre><code>`，但 `state.translatable` 仍硬编码为 `true` | 页面看似可读，双语按钮却无单元可翻或卡在「双语 ✓」 |
| `pdf2zh` 隐式捆绑 `PyMuPDF (fitz)` | 流式阅读、逐段双语、PDF 朗读都走后端 Python 抽取 | 未安装 `uv` / `pdf2zh` 时 PDF 核心阅读能力不可用 |
| `uv` + `pdf2zh` + `edge-tts` 串行安装 | 重型 `pdf2zh` 网络/依赖失败直接阻断轻量 `edge-tts` | 只想听朗读也必须先装好 PDF 引擎 |
| `PDF2ZH_WRAPPER_SCRIPT` 直接 monkey-patch 私有类 | pdf2zh 内部 API 变化、Bing 网页鉴权改版时包装器崩溃 | 默认 PDF 翻译整体失败，且没有可操作的错误指引 |
| `extractXlsxImages(wb)` 无异常隔离 | 单个损坏媒体条目或 `wb.files` 异常拖垮整张工作表 | 表格文字、页签、其他图片全部无法显示 |

---

## 二、总体解耦方案

改动遵循六条原则，避免「为了解耦而放宽安全边界」：

1. **能力探测代替存在性假设**：所有第三方库先过 `grabLib()` 的接口形状校验（如 `marked.parse`、`hljs.highlightElement`、`DOMPurify.sanitize`），破损对象按缺失处理。
2. **核心能力与可选增强分层**：渲染主链路不依赖 `highlight.js` / `DOMPurify`；`marked` 缺失时有纯 DOM 语义降级；DOCX 仍只硬依赖 `mammoth`。
3. **状态由真实 DOM / 真实落盘结果驱动**：`state.translatable` 由 `hasReadableProseBlocks()` 计算；安装结果由 `engineInfo()` 与 `meta.results` 决定，而不是「按钮点过了」。
4. **局部隔离 + 分级回退**：消毒失败退白名单实现；Markdown 失败退纯 DOM 排版；PDF 本地抽取失败退后端；包装器失败退原生 `pdf2zh.exe`；Bing 失败退 Google；`edge-tts` 失败退浏览器 `speechSynthesis`。
5. **参数化与部分成功**：安装入口接受 `target`，两个引擎独立执行、独立上报，允许「一个成功、一个失败」。
6. **安全边界不放宽**：仍然零 CDN、零构建、服务端零第三方 npm 依赖；CSP 保持 `worker-src 'self'`（1.6.0 引入），未放宽 `unsafe-eval` 或外部域；`pdf.js` 显式 `isEvalSupported: false`。

---

## 三、源码落点

### 3.1 前端可选库：形状校验、单次提示、白名单消毒

| 改动 | 源码位置 | 做法 |
| :--- | :--- | :--- |
| 统一能力探测 | `src/renderer/app.js:62-88` | `grabLib()` 对 `marked` / `hljs` / `mammoth` / `XLSX` / `DOMPurify` / `pdfjs` 做可调用接口校验，破损全局对象返回 `null` |
| 可选库缺失只提示一次 | `src/renderer/app.js:218-229` | `warnOptionalLibsOnce()` 用 `optionalLibWarned` 去重；代码文件分支也复用同一标志（`app.js:1751-1754`，R1-C2） |
| 消毒分级兜底 | `src/renderer/app.js:338-365` | `sanitizeHtml()` 优先 `DOMPurify.sanitize()`；缺失、抛错或返回非字符串时退 `basicSanitize()` 白名单 DOM 消毒；`DOMParser` 不可用/抛错时退 `escapeHtml` |
| 入口解除硬门控 | `src/renderer/app.js:986`、`1275-1322`、`1336-1416`、`2925-2961` | Markdown / HTML 不再 `ensureLib(['hljs','dompurify'])`；DOCX 仅保留 `ensureLib(['mammoth'])`，且 mammoth 输出同样过 `sanitizeHtml()` |

### 3.2 Markdown 降级与真实 DOM 能力判定

| 改动 | 源码位置 | 做法 |
| :--- | :--- | :--- |
| 纯 DOM 语义降级 | `src/renderer/app.js:1143-1271` | `renderMarkdownFallback()` 只用 `createElement` + `textContent`，提取 ATX 标题（h1–h4）、列表、围栏代码块、分隔线与段落，零 `innerHTML` |
| 降级触发与提示 | `src/renderer/app.js:1275-1322` | `marked` 缺失、`parse()` 抛错或返回非字符串时挂 `.doc-fallback-notice` 并追加降级 DOM；HTML / DOCX 空正文也有提示 |
| 降级提示样式 | `src/renderer/style.css:568-578` | `#content .doc-fallback-notice` 使用警示色左边框，不抢正文 |
| 真实可交互判定 | `src/renderer/app.js:1098-1115`、`1320`、`1414`、`2949` | `DOM_NON_PROSE_*` 排除译文、代码、表格、卡片等非正文；`state.translatable = hasReadableProseBlocks()` |
| 0 译文回退 | `src/renderer/app.js:4007-4024` | `translateCurrent()` 在 `units.length === 0` 时把 `bi.mode`、body class 与 `#btn-bilingual` 回退到 `off`，并区分「无正文」与「已是目标语言」 |
| 朗读前置拦截 | `src/renderer/app.js:5949-5953` | `startArticle()` 对非 PDF 且无可读段落的文档直接 `stopTts()` + 提示，避免空 `#tts-bar` |
| 单文档错误隔离 | `src/renderer/app.js:862`、`905-911`、`3553-3574` | 打开文件失败统一由 `renderError()` 渲染 `.err-card`，`state.translatable` 先复位，不污染后续文档 |
| 查找排除非正文 | `src/renderer/app.js:6474` | `collectFindRanges()` 排除 `.doc-fallback-notice`、`.err-card`、`.welcome`、`.img-error`、`.media-error`、`.pdf-flow-loading` 等占位节点（R1-C4） |

### 3.3 PDF：本地抽取优先，后端兜底

| 改动 | 源码位置 | 做法 |
| :--- | :--- | :--- |
| 按需加载本地 pdf.js | `src/renderer/app.js:93-126` | 动态 `import('/vendor/pdf.min.mjs')`；模块为空或缺少 `getDocument` 时重置 `pdfjsLoadPromise` 允许重试；配置本地 worker |
| 本地分页抽取 | `src/renderer/app.js:129-189` | `extractPdfPagesLocal()` 用 `pdf.js` 取 `TextContent`，交给 `FolioPdfLayout.extractPageBlocks()`；`isEvalSupported:false`、`verbosity:0`，兼容 `task.destroy()` / `doc.cleanup()` |
| 共享版面引擎 | `src/shared/pdf_layout.js:1-13`、`204`、`504` | UMD 双端共享；`extractPageBlocks()` 完成坐标变换、双栏防粘连、首字下沉、递归 X-Y Cut 排序 |
| 后端兜底 | `src/renderer/app.js:2548-2592`、`5687-5749` | `ensureFlowLoaded()` 与 `buildArticleSegments()` 优先本地抽取，失败分别回退 `GET /api/pdf-pages` 与 `GET /api/pdf-text` |
| 静态分发与 CSP | `src/server/index.js:58`、`721-728` | `/shared/*` 分发 UMD 模块；CSP 保持 `worker-src 'self'`，未放宽 `unsafe-eval` 或外部域 |
| Python 路径统一 | `src/translator/index.js:365-387`、`2240`、`2488` | `findPdf2zhPython()` 支持自定义 `pdf2zhPath` 的同级 Python；`extractPdfText()` / `extractPdfPages()` 使用 `findPdf2zhPython() || toolPythonPath()`，`engineInfo().toolPython` 使用 `findPdf2zhPython()`（R1-C1） |

### 3.4 引擎安装：目标参数化、分组非阻塞、部分成功

| 改动 | 源码位置 | 做法 |
| :--- | :--- | :--- |
| 安装目标校验 | `src/translator/index.js:3577-3607` | `startInstall({ target })` 支持 `all` / `pdf2zh` / `edge-tts`；非法目标 `invalid-target`，并发任务 `install-busy`，缺 `uv` 为 `uv-missing` |
| 两条独立安装组 | `src/translator/index.js:3676-3744` | `runPdf2zhGroup()` 失败只跳过依赖修补并记录 `pdf2zhErr`，`runEdgeTtsGroup()` 继续执行 |
| 组完成状态保护 | `src/translator/index.js:3631-3632`、`3746-3833` | `pdf2zhDone` / `edgeTtsDone` 防止 `target=all` 时后一组中止/超时覆盖已完成组的成功状态（R1-C5） |
| 结果与 Worker 解耦 | `src/translator/index.js:3831-3839` | 按 `engineInfo()` 真实落盘结果填 `meta.results`、`meta.partial`；只要 `tts.available` 就 `warmTtsWorker()` |
| HTTP 路由 | `src/server/index.js:1335-1372` | `POST /api/pdf-engine/install` 校验 JSON 对象与 target，空 body 默认 `all`，`install-busy` 返回 409 |
| 双按钮 UI | `src/renderer/index.html:208-209` | `#tm-install`（`pdf2zh`）与 `#tm-install-tts`（`edge-tts`）独立入口，两个状态徽标分别刷新 |
| 前端安装状态机 | `src/renderer/app.js:4302-4426` | `startEngineInstall(target)`、`pollInstall(jobId,target)` 按 `meta.target` 恢复目标；结束后无条件 `refreshEngineStatus()`；部分失败给出区分提示 |

### 3.5 私有 API 与外部服务：标记化、双回退、结构化错误

| 改动 | 源码位置 | 做法 |
| :--- | :--- | :--- |
| 包装器导入/接口隔离 | `src/translator/index.js:3009-3211` | 导入 `requests` / `pdf2zh` 均 `try/except`；`_patch_bing()` 先查 `requests is None`，再校验 `BingTranslator`、`__init__`、`do_translate`、`add_cache_impact_parameters` 与实例字段；不兼容时输出 `[FolioPrism][wrapper-patch-skipped]`，顶层异常或属性缺失回退原生 main / `orig_do` |
| Bing 失败标记 | `src/translator/index.js:3122-3126`、`3176-3182`、`3193-3210` | 输出 `[FolioPrism][bing-auth-failed]` / `[bing-translate-failed]`；外层捕获到已打标异常时不再重复打印 `[wrapper-failed]` |
| 闭包调用修复 | `src/translator/index.js:3102`、`3128` | 修正原脚本把 `_fp_get_auth` / `_fp_session` 当方法调用导致的 `AttributeError` |
| 包装器失败回退原生 | `src/translator/index.js:3398-3414`、`3509-3520` | `isWrapperFailureText()` 先判断显式 Bing 标记；包装器不兼容时自动 `spawnPdfChild(exe, args, 'bing-native')`，只回退一次 |
| Bing → Google 回退 | `src/translator/index.js:3372-3388`、`3522-3533` | Bing 鉴权/限流失败自动切 `-s google`；`buildGoogleFallbackArgs()` 剥离所有 `-s` / `--service` 变体后追加 `-s google` |
| 结构化错误 | `src/translator/index.js:3540-3550` | 回退仍失败时给出「切换 Google 或 OpenAI」的可操作中文指引，并明确不影响正文翻译 / TTS / 其他文档 |
| Excel 提图隔离 | `src/renderer/app.js:3236-3265`、`3274-3281` | `getUrl()` 单图解码失败缓存空串并降级 `.sheet-img-fallback`；`renderSheetBuffer()` 对 `extractXlsxImages()` 整体 `try/catch`，退空图映射 + `warn` toast |
| edge-tts 降级 | `src/translator/index.js:1148` | 既有私有符号侵入保留四层兜底：Standby WS → `edge_tts.Communicate` → CLI → 浏览器 `speechSynthesis` |

### 3.6 R1 审查连带问题

| 编号 | 位置 | 处置 |
| :--- | :--- | :--- |
| R1-C1 | `src/translator/index.js:365-387`、`2240`、`2488` | 后端 PDF 兜底统一 `findPdf2zhPython() || toolPythonPath()`，`engineInfo().toolPython` 改用 `findPdf2zhPython()`，提示文案改为「安装 / 修复 PDF 引擎」 |
| R1-C2 | `src/renderer/app.js:1751-1754` | 代码文件 hljs 缺失提示复用 `optionalLibWarned`，避免与 Markdown 重复弹窗 |
| R1-C3a | `src/renderer/app.js:62-88`、`93-126` | `loadPdfJs()` 失败/空模块重置 promise；预检改用 `grabLib('pdfjs')` |
| R1-C4 | `src/renderer/app.js:6474` | 查找排除 `.welcome`、`.img-error`、`.media-error`、`.pdf-flow-loading` 等占位节点 |
| R1-C5 | `src/translator/index.js:3631-3632`、`3746-3833` | `pdf2zhDone` / `edgeTtsDone` 保护已完成组状态不被后续中止覆盖 |

---

## 四、验证结果

### 4.1 本次提交前复核（2026-12-03）

| 命令 | 结果 | 说明 |
| :--- | :--- | :--- |
| `npm test` | **86 / 86 PASS，0 fail / 0 skip** | 5 个套件：`tts_unit` 19、`text_render_unit` 24、`formats_unit` 5、`pdf_fixes_unit` 17、`install_decouple_unit` 21；耗时约 20.1 s |
| `package.json` 测试入口 | **5 个套件全部纳入** | `package.json:19` 已包含 `test/install_decouple_unit.test.js` |
| `node scripts/verify.js README.md` | **PASS=11 / FAIL=0 / SKIP=0** | 本地 HTTP 服务、7 张图片、`/shared/formats.js`、`/shared/pdf_layout.js`、`/vendor/*`、`/api/browse` 全部 200 |

> 说明：`pdf_fixes_unit` 中有 2 项依赖 `pdf2zh` Python 环境的用例，未安装时按既有逻辑直接 `return`，`node:test` 仍计为 pass；本次环境未安装 `pdf2zh`，因此这两项属于条件性空跑，其余 84 项为真实执行。

### 4.2 审计阶段记录（2026-12-02）

| 验证 | 结果 |
| :--- | :--- |
| `node scripts/verify.js README.md` | PASS=11 / FAIL=0 / SKIP=0（`/api/health`、`/api/read`、7 张图片、`/shared/*`、`/vendor/*`、`/api/browse`） |
| `npm run test:open`（Electron 44 CDP） | 17 / 17 PASS（多编码、代码、dotfile、无后缀、音频、Markdown、Web File API、PDF 本地流式阅读） |
| `npm run test:e2e` | PASS；`README.md` 渲染 19 张图片、0 破图；真实 Edge TTS 首包与缓存复播均通过 |
| `npm run dist` + Inno Setup | EXIT 0；生成 1.6.0 绿色包与安装包并校验 SHA256（审计阶段版本；本次未重建 1.7.0 产物） |
| `node scripts/verify-release.js --require-release` | 9 / 9 PASS |
| `node test/open_file_smoke.js --packaged` | 17 / 17 PASS |
| 隔离无环境静默安装 | PASS（stripped `PATH` + 独立 `LOCALAPPDATA` / `APPDATA` / `USERPROFILE`，安装、启动、打开 Markdown / PDF、卸载清理） |

> 本次提交重新执行了单元测试与本地 HTTP 验收；Electron CDP、E2E 与打包验证沿用审计阶段记录。版本已升至 `1.7.0`，在重新执行 `npm run dist` 之前，`npm run verify:dist` 会因 `dist/` 仍是 1.6.0 产物而提示版本/哈希不一致，这是预期的发布门禁状态。

---

## 五、架构影响

| 架构原则 | 本次改动对照 | 结论 |
| :--- | :--- | :--- |
| 单向分层依赖（`renderer` 不 `require` Node；`main → server → translator`） | 前端 PDF 与降级逻辑全部在 `renderer` / `shared`；安装仍走 HTTP API，未新增 IPC | 无偏移 |
| `src/shared/` UMD 双端共享 | `pdf_layout.js` 沿用 `formats.js` 的 UMD 模式，Node 单测与浏览器同源复用 | 无偏移 |
| 服务端零第三方 npm 依赖 | `src/server/index.js` 仍只使用 Node 内置模块；`pdfjs-dist` 仅作为浏览器 vendor 资源 | 无偏移 |
| 严格本地安全边界 / CSP | 保持 `worker-src 'self'`；`getDocument` 显式 `isEvalSupported:false`；消毒仍走白名单 | 无偏移 |
| 双运行模式与打包白名单 | 桌面版与 `npm run web` 行为一致；`src/` 全目录仍被 `pack.js` 白名单覆盖 | 无偏移 |

**结论**：本次改动消除了「前端流式阅读与朗读必须跨进程依赖 pdf2zh Python 虚拟环境」「增强库缺失拖垮整个文档入口」等架构异味，没有引入反向依赖或放宽安全边界。

---

## 六、1.7.0 版本同步清单

| 文件 | 改动 |
| :--- | :--- |
| `package.json` | `version` → `1.7.0`；`test` 脚本纳入 `install_decouple_unit` |
| `package-lock.json` | 根包与 `packages[""]` 版本 → `1.7.0` |
| `installer/FolioPrism.iss` | `AppVersion` → `1.7.0`；`VersionInfoVersion` → `1.7.0.0` |
| `llms.txt` | 最新版本 → `1.7.0`，补充 1.7.0 版本历史 |
| `docs/CHANGELOG.md` | 原「1.6.1（未发布）」改为「1.7.0（2026-12-03）」并补全解耦条目 |
| `docs/CHANGE_SUMMARY_1.7.0.md` | 本文 |

发布时仍需执行：

```bash
npm run dist
"D:\Claude\Inno Setup 6\ISCC.exe" installer\FolioPrism.iss
node scripts/verify-release.js --require-release
```

发布前还需在 `dist/release/` 下生成 `RELEASE_NOTES_1.7.0.md`，写入安装包与便携包的 SHA256；否则 `verify-release.js` 的第 7/9 项会按门禁规则 FAIL。

---

## 七、残余观察项

1. **`pdfPagesCache` 仍只按路径 + 30 分钟 TTL 缓存**，未校验 `mtime`（R1-C3b）；文件被原地改写时可能短暂命中旧结构。
2. **Web 本地 File 的 PDF 尚未接入流式阅读按钮**（R1-C3c）；后续可直接复用 `pdf.js + ArrayBuffer` 扩展。
3. **`renderMarkdownFallback()` 定位为轻量安全兜底**，刻意不解析复杂嵌套表格、脚注与内嵌原始 HTML；原始 HTML 会以纯文本显示。
4. **仅含表格单元格的文档**点击全文朗读时会短暂进入 `startArticle()`，随后由 `segs.length === 0` 分支调用 `stopTts()` 提示无可读段落，行为安全且无残留状态。
5. **DOCX 仍硬依赖 `mammoth`**（没有第二套纯 JS `.docx` 解析器）；但其后续消毒已与 `DOMPurify` 解耦，解析失败被单文档 `.err-card` 严格隔离。
6. **`pdf2zh` 私有 API 耦合在性质上无法彻底消除**；当前策略是版本隔离、原生回退、Bing → Google 回退与结构化错误，把失败限制在「原版重排 PDF」这一条能力上。
7. **四层 TTS 降级按可用性分级**：`HAS_STANDBY_WS` 可用时只走 Standby WS，运行期该层抛错由 Node 侧 `failJob` 处理；`Communicate` 仅在私有符号导入失败时启用，CLI 仅在 worker 不可用 / 预就绪失败达阈值后启用。若 `edge_tts` 完全缺失，`TTS_WORKER_SCRIPT` 顶层导入即失败，由 Node 侧转 CLI 兜底。
8. **`DOM_NON_PROSE_BASE` 未包含 `.media-error`**：`collectFindRanges()` 已通过 R1-C4 显式排除，但 `wordAtPoint()` 仍可能在音频错误框文字上触发查词；影响极小，后续可把 `.media-error` 并入基础选择器。
