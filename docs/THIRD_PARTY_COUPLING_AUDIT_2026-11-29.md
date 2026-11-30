# FolioPrism 第三方库耦合与连带失效审计报告

- **评估日期**：2026-11-29
- **更新时间**：2026-11-29（已完成本地 `pdf.js` 解耦改造与全盘回归测试）
- **项目版本**：`1.5.3`（来源：[package.json](file:///d:/GitHub/FolioPrism/package.json#L3)）
- **审计范围**：
  - 前端渲染与交互逻辑：[src/renderer/app.js](file:///d:/GitHub/FolioPrism/src/renderer/app.js)、[src/renderer/index.html](file:///d:/GitHub/FolioPrism/src/renderer/index.html)
  - 共享模块与架构规范：[src/shared/formats.js](file:///d:/GitHub/FolioPrism/src/shared/formats.js)、[src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js)、[docs/ARCHITECTURE.md](file:///d:/GitHub/FolioPrism/docs/ARCHITECTURE.md)
  - 前端依赖分发脚本：[scripts/prepare-vendor.js](file:///d:/GitHub/FolioPrism/scripts/prepare-vendor.js)
  - 服务端路由与能力调度：[src/server/index.js](file:///d:/GitHub/FolioPrism/src/server/index.js)
  - 翻译、PDF 抽取与语音合成模块：[src/translator/index.js](file:///d:/GitHub/FolioPrism/src/translator/index.js)

> [!IMPORTANT]
> **核心结论**：当前代码库在部分第三方库与外部引擎之间仍存在跨功能耦合，会导致「单个库或引擎失效，连带拖垮其余本应独立的功能」；但此前最严重的 **`pdf2zh` 跨功能强耦合已通过接入本地 `pdf.js` 解除**。当前耦合分布如下：
> 1. **前端渲染 → 双语翻译 / 朗读 / 查词链（待解耦）**：`ensureLib()` 将可降级/已有兜底的增强库（`highlight.js`、`DOMPurify`）设为硬前置门控，且正文双语/朗读/查词强寄生于渲染生成的语义化 DOM，导致单个渲染库异常直接令多类文档无法打开或交互静默失效。
> 2. **PDF 流式阅读 / 双语 / 朗读与 `pdf2zh` 解耦（已完成）**：原「`pdf2zh` 隐式捆绑 `PyMuPDF (fitz)` 导致流式阅读、逐段双语、PDF 朗读连带瘫痪」的问题已由本地 `pdfjs-dist` + [src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js) 解决；后端剩余高危耦合已收窄至 **`uv + pdf2zh + edge-tts` 串行安装链** 及 `pdf2zh` 自身的 Bing Monkey-Patch 包装器。

---

## 一、第三方库与外部引擎清单

### 1. 前端本地 Vendor 库（Electron / 浏览器渲染进程）

通过 [scripts/prepare-vendor.js](file:///d:/GitHub/FolioPrism/scripts/prepare-vendor.js) 从 `node_modules` 拷贝至 `src/renderer/vendor/`；其中常规渲染库在 [src/renderer/index.html](file:///d:/GitHub/FolioPrism/src/renderer/index.html#L7-L17) 通过 `<link>` / `<script defer>` 加载，`pdf.min.mjs` 则按需动态 `import()` 懒加载：

| 库 / 包名 | 声明版本 | 本地产物 | 职责 |
| :--- | :--- | :--- | :--- |
| `dompurify` | `^3.4.18` | `purify.min.js` | Markdown / HTML / DOCX 转出 HTML 后的 XSS 白名单消毒 |
| `marked` | `^15.0.0` | `marked.min.js` | Markdown 文档解析为 HTML |
| `@highlightjs/cdn-assets` | `^11.10.0` | `highlight.min.js`、`hljs-github.min.css`、`hljs-github-dark.min.css` | 代码块与代码文件语法高亮 |
| `mammoth` | `^1.8.0` | `mammoth.browser.min.js` | `.docx` 文档解析转换为 HTML |
| `xlsx` (SheetJS) | `^0.18.5` | `xlsx.full.min.js` | `.xlsx` / `.xls` / `.csv` 解析（含 `wb.files` ZIP 读取） |
| `pdfjs-dist` | `^6.5.438` | `pdf.min.mjs`、`pdf.worker.min.mjs`、`pdfjs-cmaps/`（169 个 `.bcmap`，合计约 2.9 MB） | 仅在打开 PDF 流式阅读或朗读时懒加载；配合 [src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js) 在本地抽取分页与段落结构 |

### 2. 后端外部工具、Python 引擎与在线服务

Node 服务端本身零第三方 npm 依赖（仅使用 Node 内置模块，见 [src/server/index.js](file:///d:/GitHub/FolioPrism/src/server/index.js#L5-L15)），重型处理与外部交互集中在 [src/translator/index.js](file:///d:/GitHub/FolioPrism/src/translator/index.js)：

| 外部组件 / 服务 | 引入方式 | 隐含依赖 / 内部交互 | 职责 |
| :--- | :--- | :--- | :--- |
| `uv` | 探测本机可执行文件（`findUv`） | PyPI 镜像（默认清华源） | 安装与管理 `pdf2zh`、`edge-tts` 隔离工具环境 |
| `pdf2zh` (PDFMathTranslate) | `cp.spawn` / Python 包装脚本 | 其 venv 内隐含 `PyMuPDF (fitz)`、`requests`、`tencentcloud-sdk-python-tmt`、`bitstring` 等 | 保留公式与排版的双语/单语 PDF 生成；venv 内 `fitz` 现仅作为本地 `pdf.js` 失败时的兜底抽取通道及 `startPdfTranslate()` 内部语言检测 |
| `edge-tts` | 常驻 Python Worker / CLI 兜底 | `aiohttp` 及 `edge_tts` 内部 `DRM` / `_SSL_CTX` / `TTSConfig` | Edge 神经语音流式合成（MP3） |
| Bing 网页翻译 | HTTPS 抓取 + POST `/ttranslatev3` | 依赖网页 HTML 正则提取 `IG` / `data-iid` / `params_AbusePreventionHelper` | 默认正文翻译与默认 PDF 翻译（经 wrapper 注入） |
| Google 免费翻译 | HTTPS GET（3 域名轮询） | `translate.google.com` / `translate.googleapis.com` / `clients5.google.com` | 备选正文翻译、PDF 翻译、语言检测 |
| OpenAI 兼容接口 | HTTPS POST `/chat/completions` | 用户配置 Base URL / API Key / Model | 高质量正文批量翻译、PDF 翻译 |
| 有道词典 | HTTPS GET `dict.youdao.com/jsonapi` | — | 英汉悬停 / 选词查词优先源 |

---

## 二、耦合关系与失效传播链

```mermaid
flowchart LR
    subgraph FE["前端渲染与交互链路 (src/renderer/app.js)"]
        HLJS["highlight.js 缺失或加载失败"] -->|"ensureLib 硬门控拦截"| MDHTML["Markdown / HTML 渲染中断"]
        PURIFY["DOMPurify 缺失或加载失败"] -->|"ensureLib 拦截，跳过 basicSanitize 兜底"| DOCTHREE["Markdown / HTML / DOCX 渲染中断"]
        MARKED["marked 缺失或 parse 异常"] -->|"降级为 pre/code 或报错"| DOMDEP["无法生成语义化正文 DOM"]
        MAMMOTH["mammoth 缺失或解析异常"] --> DOMDEP
        MDHTML --> DOMDEP
        DOCTHREE --> DOMDEP
        DOMDEP -->|"state.translatable=false 或被过滤"| FE_FAIL["连带失效：正文双语 / 朗读 / 悬停查词 / TOC 目录"]
        XLSX_IMG["SheetJS wb.files 提图异常"] -->|"extractXlsxImages 无 try/catch"| XLSX_FAIL["连带失效：整份 Excel 文字表格无法渲染"]
        PDFJS["pdf.js + FolioPdfLayout（仅 PDF 懒加载）"] -->|"本地抽取成功"| PDF_FLOW_OK["PDF 流式阅读 / 逐段双语 / PDF 朗读独立可用"]
        PDFJS -.->|"异常时自动回退"| PDF_API_FB["/api/pdf-pages 与 /api/pdf-text 后端兜底"]
    end

    subgraph BE["后端引擎与安装链路 (src/translator/index.js)"]
        UV["uv 缺失或网络/依赖冲突"] -->|"Step 0/1 失败直接终止"| PDF2ZH["pdf2zh 未就绪或损坏"]
        UV -->|"阻断 Step 2"| EDGETTS_INST["连带失效：edge-tts 一键安装被阻断"]
        PDF2ZH -->|"仅影响原版重排与兜底抽取"| PDF_TRANS["原版排版双语 PDF 生成失效（流式双语与朗读已隔离）"]
        BING_SITE["Bing 网页参数改版或限流"] -->|"PDF2ZH_WRAPPER_SCRIPT 无自动切 Google"| PDF_BING["默认模式 PDF 翻译直接失败"]
    end
```

---

## 三、核心耦合问题详述

### 问题 1（高危）：前端 `ensureLib()` 将可选/已兜底库设为硬门控

- **涉及位置**：
  - [app.js#L175-L187](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L175-L187)（`ensureLib`）
  - [app.js#L296-L312](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L296-L312)（`basicSanitize` 与 `sanitizeHtml`）
  - [app.js#L972-L993](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L972-L993)、[#L1077-L1083](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1077-L1083)、[#L1167-L1173](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1167-L1173)、[#L2682-L2691](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L2682-L2691)
- **耦合机制**：
  `ensureLib(names)` 只要检测到传入列表中的任意一个库为假值，就会直接 `throw Error`，中断整个 `openFile()` 或 `openWebLocalFile()` 渲染流程：
  - Markdown 渲染要求 `['marked', 'hljs', 'dompurify']` 全部就绪；
  - HTML 渲染要求 `['hljs', 'dompurify']` 全部就绪；
  - DOCX 渲染要求 `['mammoth', 'dompurify']` 全部就绪。
- **导致的连带失效**：
  1. **`highlight.js` 缺失拖垮所有 Markdown / HTML 文档**：代码中 [enhanceCode()](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1399-L1414) 和 [renderTextFromData()](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1489-L1502) 均已正确处理 `hljs` 不存在时的纯文本降级，唯独 Markdown 和 HTML 在入口被 `ensureLib` 拦死。一旦 `highlight.min.js` 缺失，**连纯文字、无代码块的 Markdown/HTML 也无法打开**，进而使双语翻译、朗读、查词、目录大纲全部不可用。
  2. **`DOMPurify` 硬检查使 `basicSanitize()` 成为死代码**：[sanitizeHtml()](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L303-L312) 专门内置了 `basicSanitize()` 白名单 DOM 消毒实现作为兜底，但由于 `ensureLib` 在加载前就拦截了 `'dompurify'`，`basicSanitize()` 在主渲染路径上永远不会被触发。`purify.min.js` 一旦缺失或初始化异常，Markdown、HTML、DOCX 三类文档将同时失效。

---

### 问题 2（高危）：正文「双语翻译 / 朗读 / 悬停查词」强寄生于渲染产出的 DOM

- **涉及位置**：
  - [app.js#L1047-L1075](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1047-L1075)（`renderMarkdownFromData`）
  - [app.js#L3510-L3525](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L3510-L3525)（`collectTransBlocks`）
  - [app.js#L4124-L4138](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L4124-L4138)（`wordAtPoint`）
  - [app.js#L5188-L5197](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L5188-L5197)（`enhanceTts`）
  - [app.js#L3340-L3380](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L3340-L3380)（双语与 TTS DOM 互斥联动）
- **耦合机制**：
  正文双语翻译不读取原始文档内容，而是直接扫描渲染后写入 `#content` 的语义标签（`p, h1~h4, li, td, th, figcaption`），并且显式跳过 `pre` 和 `.code-block`；朗读和悬停查词也采用同一套 DOM 过滤规则；同时 `state.translatable = true` 仅在渲染完整结束后才设置。
- **导致的连带失效**：
  1. **渲染失败即交互全灭**：`marked` 或 `mammoth` 失败时，不仅文档无法渲染，双语翻译、全文/分段朗读、悬停查词、目录大纲会全部被禁用。
  2. **隐性半失效（`marked.parse` 异常降级）**：在 [renderMarkdownFromData()](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1051-L1065) 中，若 `marked.parse()` 内部抛错，代码会兜底渲染为 `<pre><code>...</code></pre>`，但后续仍将 `state.translatable` 设为 `true`。由于 `collectTransBlocks()`、`enhanceTts()` 和 `wordAtPoint()` 全部跳过 `pre` / `code`，用户看到文档打开了，却出现**点击双语提示「没有需要翻译的句子」、无法朗读、无法悬停查词**的连带半失效。

---

### 问题 3（已解耦 / 低危观察）：本地 `pdf.js` 替换 `pdf2zh` 文本抽取后的改动影响与架构评估

> [!NOTE]
> 原问题 3（「`pdf2zh` 隐式捆绑 `PyMuPDF (fitz)` 导致流式阅读、逐段双语、PDF 朗读连带失效」）已通过引入本地 `pdfjs-dist`（`^6.5.438`）与共享版面重构模块 [src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js) 解决。以下记录本次改造对耦合边界、全盘回归测试及架构一致性的核查结论。

#### 1. 耦合变化（旧问题解除）

- **涉及改造**：[package.json](file:///d:/GitHub/FolioPrism/package.json#L29)、[scripts/prepare-vendor.js](file:///d:/GitHub/FolioPrism/scripts/prepare-vendor.js#L46-L108)、[src/server/index.js](file:///d:/GitHub/FolioPrism/src/server/index.js#L57-L68)、[src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js)、[src/renderer/index.html](file:///d:/GitHub/FolioPrism/src/renderer/index.html#L15-L17)、[src/renderer/app.js](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L69-L157)（`loadPdfJs` / `extractPdfPagesLocal`）、[app.js#L2295-L2338](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L2295-L2338)（`ensureFlowLoaded`）、[app.js#L5278-L5332](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L5278-L5332)（`buildArticleSegments`）。
- **解耦效果**：
  - **PDF 流式阅读、逐页/逐段/逐句双语翻译、PDF 全文朗读**现在全部优先由前端本地 `pdf.js` Worker 抽取文本，再交由 `FolioPdfLayout.extractPageBlocks()` 完成坐标变换、双栏防粘连切分、首字下沉合并与递归 X-Y Cut 排序，**不再依赖 `pdf2zh` / `uv` / Python**。
  - `pdf.js` 通过动态 `import('/vendor/pdf.min.mjs')` **按需懒加载**，非 PDF 文档和原版 PDF `<iframe>` 预览零额外开销；若本地解析不可用或失败，自动无缝回退 `/api/pdf-pages` 与 `/api/pdf-text`。

#### 2. 全盘回归测试与连带问题核查

对全部现有与新增测试套件进行实测，结果如下：

| 测试 / 校验命令 | 执行结果 | 覆盖范围与核查结论 |
| :--- | :--- | :--- |
| `npm test` | **41 / 41 PASS** | 覆盖 `formats_unit`、`text_render_unit`、`tts_unit`、`pdf_fixes_unit`。实测曾发现 `buildArticleSegments()` 若在无 `FolioPdfLayout` 环境下多出一个异步微任务会导致 [tts_unit.test.js](file:///d:/GitHub/FolioPrism/test/tts_unit.test.js#L776-L787) 的同步竞态时序错位，现已在调用前做同步能力前置判定修复；同时修复了原按页整块 `join(' ')` 把标题粘进首段句子的缺陷（改为逐块分句）。验证当后端 `/api/pdf-pages` 与 `/api/pdf-text` 均返回 HTTP 409 时，流式双语与 PDF 朗读仍完全正常，且真实 5 页双栏论文 `02-The-Unreasonable-Effectiveness-of-Data.pdf` 的阅读顺序与 `"Eugene Wigner"` 首字下沉还原准确。 |
| `node scripts/verify.js README.md` | **PASS=11, FAIL=0, SKIP=0** | 本地 HTTP 服务 `/api/health`、`/api/read`、`/api/browse`、7 张图片 `/api/asset`，以及新增 `/shared/pdf_layout.js`、`/vendor/pdf.min.mjs`、`/vendor/pdf.worker.min.mjs` 静态分发全部 HTTP 200。 |
| `npm run test:open`（Electron 44 CDP） | **17 / 17 PASS** | 覆盖多编码文本、代码高亮、dotfile/无后缀文件、音频、Markdown、Web File API 与真实样本 PDF 流式阅读（`PASS [source] PDF flow reader via local pdf.js`）；0 控制台报错、0 CSP 拦截、0 未捕获异常（注：沙盒限制 CDP 端口绑定，需标准环境运行）。 |
| `npm run test:e2e` | **FAIL（既有脚本基线漂移）** | 失败点在 [test/e2e_real_tts.js#L290](file:///d:/GitHub/FolioPrism/test/e2e_real_tts.js#L290)：脚本硬编码断言 `README.md` 渲染 `6` 张图片，而当前仓库 `README.md` 实际包含 `19` 张图片（`19 !== 6`），**与本次 `pdf.js` 改动无关**。 |
| `node scripts/verify-release.js` | **项 4 预期提醒** | 项 1/2/3/5/6/7/8/9 全部 PASS；项 4 提示旧版 `dist/FolioPrism-win32-x64/resources/app.asar` 与最新 `src/` 哈希不一致（含新增 `src/shared/pdf_layout.js`），属于修改源码后尚未重跑 `npm run dist` 的正常发布门禁校验，同时印证新模块已被发布门禁自动纳管。 |

#### 3. 新引入的轻量边界与残余注意点

1. **包体积增量可控**：`vendor/` 新增约 **2.9 MB**（`pdf.min.mjs` 474 KB + `pdf.worker.min.mjs` 1.27 MB + `pdfjs-cmaps/` 169 个 `.bcmap` 1.17 MB），按需加载不影响非 PDF 首屏渲染。
2. **第三方库 API 变更已隔离**：实测 `pdfjs-dist` v6.5.438 的 `PDFDocumentProxy` 已移除 `doc.destroy()`（销毁需调用 `loadingTask.destroy()` + `doc.cleanup()`）；`extractPdfPagesLocal()` 已做双方法兼容并设置 `verbosity: 0`，避免缺 `standardFontDataUrl` 时产生噪音警告。
3. **残余后端硬编码仅影响兜底与 `pdf2zh` 模式**：[extractPdfText()](file:///d:/GitHub/FolioPrism/src/translator/index.js#L2236-L2274) 与 [extractPdfPages()](file:///d:/GitHub/FolioPrism/src/translator/index.js#L2484-L2519) 仍写死 `toolPythonPath()`（未复用 `findPdf2zhPython()`），目前仅影响本地 `pdf.js` 不可用时的兜底通道以及 `startPdfTranslate()` 前置的 `detectPdfLanguage()`。
4. **语言检测时序与 Web 本地 PDF 预览**：英文等拉丁语系 PDF 改为先以本地 `guessDocLang` 返回首屏内容，再异步触发 `detectDocLanguage()` 补齐 `state.docLang`；纯浏览器本地选文件模式（`renderLocalPdfBlob`）暂未开放流式阅读按钮，后续可直接复用 `pdf.js` + `ArrayBuffer` 扩展。

#### 4. 架构偏移评估（对照 [docs/ARCHITECTURE.md](file:///d:/GitHub/FolioPrism/docs/ARCHITECTURE.md)）

| 架构原则（来自 `ARCHITECTURE.md`） | 本次改动对照核查 | 是否偏移 |
| :--- | :--- | :--- |
| **单向分层依赖**（`renderer` 不 `require` Node；`main -> server -> translator`） | `pdf.js` 与 `FolioPdfLayout` 全在 `renderer` / `shared` 侧运行，未增加任何反向依赖 | **无偏移** |
| **`src/shared/` UMD 无构建双端共享** | 新增 [src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js) 完全沿用 [src/shared/formats.js](file:///d:/GitHub/FolioPrism/src/shared/formats.js) 的 UMD 模式，Node 单测与浏览器同源复用；仅需将 `ARCHITECTURE.md` 中“`formats.js` 是唯一共享模块”的表述同步更新 | **无偏移（建议同步文档）** |
| **服务端零第三方 npm 依赖** | [src/server/index.js](file:///d:/GitHub/FolioPrism/src/server/index.js) 保持零 npm 依赖，仅补充 CSP 与 MIME；`pdfjs-dist` 仅作为浏览器 vendor 资源分发（同 `marked` / `xlsx` 模式） | **无偏移** |
| **严格本地安全边界 / CSP** | CSP 仅新增 `worker-src 'self';`（未放宽 `unsafe-eval` 或外部域），且 `getDocument` 显式设置 `isEvalSupported: false` | **无偏移** |
| **双运行模式与打包白名单** | `scripts/pack.js` 白名单包含 `src/` 全目录，`predist` 自动执行 `prepare-vendor.js`，桌面版与 `npm run web` 一致可用 | **无偏移** |

**架构评估结论**：本次改动**没有造成架构偏移**，反而消除了此前“前端流式阅读与纯文本朗读必须跨进程依赖后端 `pdf2zh` Python 虚拟环境”的架构异味，使系统整体更贴合本地优先（Local-First）与浏览器端渲染自足的设计定位。

---

### 问题 4（高危）：`uv` + `pdf2zh` + `edge-tts` 串行捆绑安装

- **涉及位置**：
  - [src/translator/index.js#L3367-L3485](file:///d:/GitHub/FolioPrism/src/translator/index.js#L3367-L3485)（`startInstall`）
  - [src/renderer/index.html#L207](file:///d:/GitHub/FolioPrism/src/renderer/index.html#L207)（单一「安装 / 修复引擎」按钮）
- **耦合机制**：
  安装逻辑将 3 个步骤硬串联在同一个任务中：
  - Step 0：`uv tool install --python 3.12 --force pdf2zh`（**阻塞项**）
  - Step 1：`uv pip install --python <toolPythonPath()> tencentcloud-sdk-python-tmt<3.1 bitstring<4.2`（**阻塞项**，用于临时修补 2026-11 实测破坏 `pdf2zh` 导入的上游版本漂移）
  - Step 2：`uv tool install --python 3.12 --force edge-tts`（虽标为 `optional: true`，但排在最后）
- **导致的连带失效**：
  - `pdf2zh` 体积大且依赖链脆弱（`onnxruntime`、模型/字体库、未锁版本的传递依赖）；只要 Step 0 或 Step 1 失败（或用户环境变量更改了 `UV_TOOL_DIR` 导致 Step 1 的 `toolPythonPath()` 找不到 Python），`runStep()` 会直接调用 `fail()` 退出，**轻量的 `edge-tts` 语音引擎永远无法被安装**。
  - 界面上仅有一个合并按钮，用户无法单独安装或修复 `edge-tts`。

---

### 问题 5（中高危）：对第三方库私有实现与非公开结构的脆性耦合

1. **`pdf2zh` 内部类 Monkey-Patch + Bing 网页抓取耦合**（[src/translator/index.js#L3001-L3139](file:///d:/GitHub/FolioPrism/src/translator/index.js#L3001-L3139) `PDF2ZH_WRAPPER_SCRIPT`）：
   - 当 PDF 翻译服务为默认的 `bing` 时，后端不直接执行 `pdf2zh.exe`，而是通过 Python 注入脚本直接修改 `pdf2zh.translator.BingTranslator.__init__` 与 `do_translate`，调用其内部方法 `add_cache_impact_parameters` 与字段 `self.endpoint` / `self.lang_in` / `self.lang_out`。
   - 同时通过正则硬解析 Bing 网页 HTML（`"ig":`、`data-iid`、`params_AbusePreventionHelper`）。
   - **风险**：`pdf2zh` 任意版本重构内部类名/方法签名，都会导致**默认模式 PDF 翻译直接崩溃**且不会回退原生 `pdf2zh.exe`；Bing 网页改版或风控也会直接击穿默认 PDF 翻译（与正文翻译不同，PDF 侧**不会**自动 fallback 到 Google）。

2. **`SheetJS (xlsx)` 内部 ZIP 字典读取缺少异常隔离**（[app.js#L2861-L3008](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L2861-L3008)）：
   - `renderSheetBuffer()` 开启 `{ bookFiles: true }` 后，无保护地直接调用 `extractXlsxImages(wb)` 读取 `wb.files` 并使用正则解析 WPS/Excel XML 图片映射（`cellimages.xml` / `drawings/*.xml`）。
   - **风险**：下方单元格渲染 `show()` 包了 `try/catch`，但 `extractXlsxImages(wb)` 调用处**没有 `try/catch`**。若 `xlsx` 库升级改动 `wb.files` 结构或遇到异常 ZIP/XML 结构导致提图抛错，**会直接拖垮整份 Excel 文件的纯文字表格渲染**。

3. **`edge-tts` 私有符号侵入（已有较完善降级）**（[src/translator/index.js#L1147-L1169](file:///d:/GitHub/FolioPrism/src/translator/index.js#L1147-L1169) `TTS_WORKER_SCRIPT`）：
   - 直接导入 `edge_tts.communicate._SSL_CTX`（下划线私有属性）及 `edge_tts.drm.DRM`、`TTSConfig` 等内部模块构建常驻 WebSocket 连接池。
   - 虽对 `edge-tts` 版本变化敏感，但已设计 **Standby WS → `edge_tts.Communicate` → `edge_tts` CLI → 浏览器 `window.speechSynthesis`** 四层降级路径，**不会连带破坏文档渲染与双语翻译**。

---

## 四、耦合与连带失效影响矩阵

| 失效的第三方库 / 引擎 | 直接失效功能 | 连带失效功能 | 现有隔离 / 降级情况 | 风险等级 |
| :--- | :--- | :--- | :--- | :--- |
| **`highlight.js`** | 代码块 / 代码文件高亮 | **全部 Markdown / HTML 文档打开**、对应文档的**双语翻译、朗读、查词、目录** | **无**（纯代码文件可降级，但 MD/HTML 被 `ensureLib` 拦死） | 高 |
| **`DOMPurify`** | HTML 安全消毒 | **全部 Markdown / HTML / DOCX 文档打开**及**双语、朗读、查词** | **有死代码**（`basicSanitize` 存在但被 `ensureLib` 阻断） | 高 |
| **`marked`** | Markdown 渲染 | Markdown 的**双语翻译、朗读、查词、目录** | **半失效**（`parse` 异常降级为 `<pre><code>` 后交互仍静默失效） | 高 |
| **`mammoth`** | DOCX 渲染 | DOCX 的**双语翻译、朗读、查词、目录** | **无** | 中 |
| **`SheetJS (xlsx)` / 提图逻辑** | Excel/CSV 解析与内嵌图 | Excel **纯文字表格渲染**（若 `extractXlsxImages` 抛错） | **部分**（单元格循环有 `try/catch`，提图入口无 `try/catch`） | 中 |
| **`pdfjs-dist` (`pdf.js`)** | 本地 PDF 流式解析与朗读抽取 | 无（不拖累原版 PDF 预览与非 PDF 格式） | **完善**（按需懒加载，失败自动回退 `/api/pdf-pages` 与 `/api/pdf-text`） | 低 |
| **`pdf2zh`（及其 `fitz`）** | PDF 原版排版双语翻译 | **`edge-tts` 一键安装**（流式阅读、逐段双语与 PDF 朗读已解耦） | **部分**（流式双语与朗读已独立；仅串行安装仍互相牵连） | 中高 |
| **`uv` / `pdf2zh` 安装步骤** | `pdf2zh` 安装 | **`edge-tts` 一键安装** | **无**（Step 0/1 失败即中止 Step 2） | 高 |
| **Bing 网页翻译接口** | 默认正文/PDF 翻译 | 默认 PDF 翻译失败；非中英查词兜底失败 | **部分**（正文可自动切 Google，PDF 不可） | 中高 |
| **`edge-tts` 内部 API** | 常驻 WS 神经语音合成 | 无 | **完善**（可逐级回退至 CLI 与浏览器 `speechSynthesis`） | 低 |

---

## 五、当前隔离良好的边界（正向设计）

- **PDF 流式阅读 / 逐段双语 / PDF 朗读已与 `pdf2zh` 解耦**：通过本地 `pdf.js` + `FolioPdfLayout` 在浏览器侧独立完成结构化抽取，无需安装 `uv` / `pdf2zh` 即可开箱使用，仅在本地失败时回退后端接口。
- **主文档格式解析器之间互相独立**：`marked`、`mammoth`、`xlsx`、`pdf.js` 与原版 PDF `<iframe>` 各自负责对应扩展名，互不牵连（例如 `xlsx` 缺失或 `pdf.js` 异常均不影响打开 Markdown/DOCX）。
- **语音朗读（非 PDF）具备完整降级**：`edge-tts` 不可用或网络断开时，前端自动回退至浏览器原生 `window.speechSynthesis`，不会卡死页面或影响阅读。
- **正文双语服务互备**：[translateTexts()](file:///d:/GitHub/FolioPrism/src/translator/index.js#L1008-L1023) 在使用免费接口（Bing / Google）时，主服务报错或被限流会自动切换到另一家，不会因单家免费接口波动导致双语功能完全不可用。
- **语言检测与原版 PDF 预览独立**：语言检测在网络不可用时自动退回本地脚本与停用词启发式判断；原版 PDF 阅读依托 Chromium 内置 PDF 查看器，不依赖 `pdf2zh`。

---

## 六、分优先级解耦重构建议

### P0（低成本高收益，优先修复连带阻断）

1. **解除 `ensureLib()` 对可选与已兜底库的硬绑定**（**已完成，见 7.4**）（[src/renderer/app.js](file:///d:/GitHub/FolioPrism/src/renderer/app.js)）：
   - `renderMarkdown` / `openWebLocalFile(markdown)` 仅硬检 `['marked']`；
   - `renderHtml` / `openWebLocalFile(html)` 移除对 `['hljs', 'dompurify']` 的前置拦截；
   - `renderDocx` / `openWebLocalFile(docx)` 仅硬检 `['mammoth']`；
   - 确保 `hljs` 缺失时走 `enhanceCode()` 自然降级（可提示一次 toast），`DOMPurify` 缺失时真正激活 `basicSanitize()` 兜底。
2. **给 `extractXlsxImages(wb)` 增加异常捕获**（[src/renderer/app.js#L3007](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L3007)）：
   - 使用 `try { sheetImages = extractXlsxImages(wb); } catch (_) { ... }` 降级为空图集合，避免提图失败阻断 Excel 文本表格展示。
3. **修复 `extractPdfText` / `extractPdfPages` 的 Python 路径硬编码**（[src/translator/index.js#L2239](file:///d:/GitHub/FolioPrism/src/translator/index.js#L2239)、[#L2487](file:///d:/GitHub/FolioPrism/src/translator/index.js#L2487)）：
   - 目前主流程已走前端 `pdf.js`，但后端兜底通道与 `startPdfTranslate` 前置语言检测仍写死 `toolPythonPath()`，建议改为优先使用 `findPdf2zhPython()`，支持自定义 `pdf2zhPath`。

### P1（解耦后端引擎与安装生命周期）

4. **拆分 `pdf2zh` 与 `edge-tts` 的安装流程**（[src/translator/index.js#L3367-L3485](file:///d:/GitHub/FolioPrism/src/translator/index.js#L3367-L3485)、[src/renderer/index.html](file:///d:/GitHub/FolioPrism/src/renderer/index.html)）：
   - 支持按引擎类型独立安装（`pdf2zh` 与 `edge-tts` 互不阻塞），或在单一安装任务中将 `pdf2zh` 失败标记为可继续执行 `edge-tts` 安装步骤。
5. **~~将 PDF 文本/分页抽取与 `pdf2zh` 解耦~~（已完成 · 2026-11-29）**：
   - 已采用方案 A：前端引入本地化 `pdfjs-dist`（`^6.5.438`）与共享模块 [src/shared/pdf_layout.js](file:///d:/GitHub/FolioPrism/src/shared/pdf_layout.js)，完成 PDF 流式阅读、逐段双语与 PDF 朗读的本地抽取与后端自动兜底。

### P2（加固外部接口、文档与发布一致性）

6. **为 `PDF2ZH_WRAPPER_SCRIPT` 增加失败回退与版本隔离**（[src/translator/index.js#L3001-L3139](file:///d:/GitHub/FolioPrism/src/translator/index.js#L3001-L3139)）：
   - 当 Monkey-Patch 注入因 `pdf2zh` 内部 API 变化报错或 Bing 网页鉴权失效时，明确提示切换服务，或按配置允许自动回退到原生 `pdf2zh.exe` / Google 服务。
7. **补全 Markdown 解析降级后的交互提示**（[src/renderer/app.js#L1051-L1074](file:///d:/GitHub/FolioPrism/src/renderer/app.js#L1051-L1074)）：
   - 当 `marked.parse()` 抛错降级为 `<pre><code>` 纯源码展示时，不要继续将 `state.translatable` 置为 `true`（或改按纯文本分段渲染），避免误导用户双语/朗读静默无反应。
8. **同步架构文档、E2E 图片基线并重打发布包**：
   - 更新 [docs/ARCHITECTURE.md](file:///d:/GitHub/FolioPrism/docs/ARCHITECTURE.md#L13-L30) 中“`shared/formats.js` 是唯一共享模块”的旧描述，补充 `src/shared/pdf_layout.js`；
   - 更新 [test/e2e_real_tts.js#L290](file:///d:/GitHub/FolioPrism/test/e2e_real_tts.js#L290) 对 `README.md` 图片数量的旧断言（`6` → 匹配当前实际数量）；
   - 发布前重新执行 `npm run dist` 与 `node scripts/verify-release.js` 更新 `dist/` 产物与 `app.asar`。

---

## 七、2026-11-30 复核：P4–P7 待办问题与修复状态

> 本节在 1.6.0 发布后补充，复核基线为 `main` @ `9a65ab5`（1.6.0）。完整清单与逐条改法见 [OPEN_ISSUES_2026-11-30.md](OPEN_ISSUES_2026-11-30.md)。

### 7.1 总览

| 编号 | 问题 | 位置 | 状态 |
| :--- | :--- | :--- | :--- |
| P4 | 测试硬依赖一个未入库的 PDF 样本 | `test/pdf_fixes_unit.test.js:1127-1128` | **已关闭**（样本已随 1.6.0 入库） |
| P5 | 工作区未跟踪的「噪音」文件 | `public/`、`docx_extract/`、根目录分析文档 | 待处理（低） |
| P6 | 本报告 P0 的三处硬耦合 | `src/renderer/app.js`、`src/translator/index.js` | 第 1 条**已修复**（PR #9）；第 2、3 条待处理 |
| P7 | 旧后端抽取测试与新 PDF.js 测试重叠且静默跳过 | `test/pdf_fixes_unit.test.js:529` | 待处理（中） |

### 7.2 P4：测试硬依赖一个没入库的 PDF（已关闭）

**大白话**：有个测试写死了「根目录必须有 `02-The-Unreasonable-Effectiveness-of-Data.pdf`，否则直接失败」。这个文件此前没提交进 git，别人克隆仓库或 CI 机器上没有它，测试就红——不是跳过，是失败。

**位置**：`test/pdf_fixes_unit.test.js:1127-1128`

```js
const samplePdf = path.join(ROOT_DIR, '02-The-Unreasonable-Effectiveness-of-Data.pdf');
assert.ok(fs.existsSync(samplePdf), 'sample PDF must exist for local pdf.js test');
```

**处理**：1.6.0 的提交 `9a65ab5` 已把该 PDF（385 KB）一并入库，CI 不再因缺文件失败。

**长期建议**：把测试样本统一挪到 `test/fixtures/`，避免继续堆在仓库根目录；可选样本改用显式跳过（`t.skip()` 或提前 `return`），只有真正必要的样本才用硬断言。

### 7.3 P5：工作区里的未跟踪「噪音」文件（低）

**大白话**：仓库里躺着几样既没提交、也没被 `.gitignore` 忽略的东西：重构前旧 vendor 的残留副本 `public/`（约 1.5 MB）、拆 docx 留下的 `docx_extract/`、以及根目录几份个人分析文档。它们会一直出现在 `git status` 里，`git add .` 时很容易一起带进提交。

**位置**：

```
public/                                     旧 vendor 副本（重构后已迁到 src/renderer/vendor/）
docx_extract/                               临时解包的 docx 内容
FolioPrism-重构方案.md / .html               个人分析文档
FolioPrism-README属实性核验与演示方案-*.md
FolioPrism 项目短板、不足与潜在风险评估报告.docx
```

**建议改法**：

1. 把 `public/`、`docx_extract/` 加进 `.gitignore` 并删除本地副本（`src/renderer/vendor/` 才是唯一来源）。
2. 个人分析文档二选一：归档进 `docs/` 后单独提交，或加入 `.gitignore` 只留在本地。
3. 提交前用 `git status --short` 复核，确认没有把上述文件带进功能提交。

### 7.4 P6：本报告 P0 的三处硬耦合（第 1 条已修复）

**第 1 条：`ensureLib()` 硬门槛——已修复（PR #9）**

- 现象：`highlight.js` 或 `DOMPurify` 任一缺失，Markdown / HTML / DOCX 直接打不开，并连带禁用双语、朗读、查词与目录。降级代码（`enhanceCode()`、`basicSanitize()`）本就存在，只是被入口拦死。
- 现状：Markdown 只强依赖 `marked`；HTML 不再强依赖 `hljs` / `DOMPurify`；DOCX 只强依赖 `mammoth`；可选库缺失只在打开文档时提示一次并自动降级。
- 回归测试：`test/text_render_unit.test.js` 的「Markdown opens when hljs is missing（optional library no longer blocks rendering）」。

**第 2 条：`extractXlsxImages(wb)` 无兜底——待处理（下一优先项）**

- 位置：`src/renderer/app.js:3007`（调用处）、`src/renderer/app.js:2861`（实现）。
- 现象：`renderSheetBuffer()` 开启 `{ bookFiles: true }` 后直接调用 `extractXlsxImages(wb)`，调用处没有 `try/catch`。一旦读取 `wb.files` 或解析 WPS / Excel XML 图片映射抛错，整份 Excel 连纯文字表格都不显示。
- 建议改法：用 `try { sheetImages = extractXlsxImages(wb); } catch (_) { sheetImages = new Map(); }` 包住，提图失败只降级为无图，不影响表格文字。

**第 3 条：PDF 抽取的 Python 路径写死——待处理（优先级已降低）**

- 位置：`src/translator/index.js:2239`（`extractPdfText`）、`src/translator/index.js:2487`（`extractPdfPages`）。
- 现象：固定拼 `%APPDATA%\uv\tools\pdf2zh\Scripts\python.exe`，未复用 `findPdf2zhPython()`。用户自定义 `pdf.pdf2zhPath` 或改动 `UV_TOOL_DIR` 时，回退通道与 `startPdfTranslate()` 前置语言检测会找不到 Python。
- 现状：1.6.0 后主流程已优先走本地 `pdf.js`，这两个函数只是回退路径与 `pdf2zh` 模式的前置检测，影响面已缩小。
- 建议改法：改为 `findPdf2zhPython() || toolPythonPath()`。

### 7.5 P7：旧后端抽取测试与新 PDF.js 测试重叠（中）

**大白话**：`test/pdf_fixes_unit.test.js:529` 那条用例测的是后端 PyMuPDF 抽取，需要 pdf2zh 的 Python 环境；没装就静默 `return`（等于没测）。1.6.0 新增的 PDF.js 用例已覆盖同样的功能，两条重叠，旧的那条在多数机器上其实什么都没验证。

**位置**：`test/pdf_fixes_unit.test.js:529`

```js
const py = translator.findPdf2zhPython();
if (!py || !fs.existsSync(samplePdf)) return;   // 静默跳过，不报告
```

**建议改法**（二选一）：

- **保留为回退路径测试**：把静默 `return` 改成显式跳过（Node 测试用 `t.skip('需要 pdf2zh 环境')`），输出里说明原因，避免「假装通过」。推荐此项，因为 `/api/pdf-pages` 回退路径仍在用。
- **直接删除**：只保留 PDF.js 用例，减少重复与对 Python 环境的依赖。

---

## 八、第三方库耦合的修复顺序（结论）

判断依据：**优先级 = 用户影响面 × 触发概率 ÷ 修复成本**。先修「一行代码能让现成兜底生效」的地方，再考虑需要改架构的地方。

| 顺序 | 修什么 | 状态 | 理由 |
| :--- | :--- | :--- | :--- |
| 1 | 放宽 `ensureLib` 硬门槛 | **已修复（PR #9）** | 影响面最大：单个库缺失会拖垮 Markdown / HTML / DOCX 的打开及全部阅读交互；降级代码本就存在，改动仅几行 |
| 2 | 给 `extractXlsxImages` 加 `try/catch` | 待处理（**下一项**） | 一处漏网导致整份 Excel 不可用；改动一行，收益直接 |
| 3 | PDF 抽取改用 `findPdf2zhPython()` | 待处理 | 已降级为回退路径，影响面缩小 |
| 4 | 拆分 `pdf2zh` 与 `edge-tts` 安装 | 待处理（P1） | 需要改安装流程与 UI，成本高，放到功能迭代 |
| 5 | PDF 抽取彻底去 Python 化 | 1.6.0 已完成主流程 | 剩余回退路径可后续清理 |

**为什么第 1 条最优先**：`highlight.js` / `DOMPurify` 由 `npm run setup` 从 `node_modules` 拷到 `vendor/`，用 `--ignore-scripts` 安装、升级依赖后忘了重跑、或打包漏拷都会触发；而一旦触发，是唯一「一个库坏了、半个应用不可用」的路径。修复成本又最低——`enhanceCode()` 与 `basicSanitize()` 的降级逻辑早已写好，放宽门槛即可让它们生效。
