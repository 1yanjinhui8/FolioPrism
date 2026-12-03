# 更新日志

FolioPrism（棱阅）的版本改动记录。每个版本对应一个 GitHub Release。

## 1.7.0（2026-12-03）

第三方库与外部引擎解耦：把「单个库 / 引擎失败 → 文档打不开或交互全失效」改为「能力探测 → 分级降级 → 局部隔离 → 自动回退」，并保持零 CDN、零构建与 Electron / Web 双端一致。

### 渲染与交互

- `highlight.js`、`DOMPurify` 不再硬门控 Markdown / HTML / DOCX 打开；`hljs` 缺失时按纯文本显示代码，`DOMPurify` 缺失或抛错时改用 `basicSanitize()` 白名单消毒。
- `marked` 缺失或 `parse()` 异常时使用纯 DOM `renderMarkdownFallback()` 语义排版（标题 / 列表 / 代码块 / 分隔线 / 段落），保留目录、双语、朗读与查词。
- `state.translatable` 改为按真实 DOM 计算；空文档、纯代码文档与 0 译文目标语言文档会自动关闭双语按钮，不再卡在「双语 ✓」。
- DOCX 解析失败按单文档 `.err-card` 隔离；Excel 提图失败只降级为空图 / 单图占位，不影响表格文字。

### PDF

- 本地 `pdf.js` + `src/shared/pdf_layout.js` 继续承担流式阅读、逐段双语与 PDF 朗读；`loadPdfJs()` 失败会清空缓存 promise 以允许重试，本地失败自动回退 `/api/pdf-pages` 与 `/api/pdf-text`。
- 后端 `extractPdfText()`、`extractPdfPages()` 与 `engineInfo().toolPython` 统一使用 `findPdf2zhPython()`，支持自定义 `pdf2zhPath` 的同级 Python，不再写死 `%APPDATA%\uv\tools\pdf2zh`。

### 引擎安装

- `POST /api/pdf-engine/install` 与 `startInstall({ target })` 支持 `all` / `pdf2zh` / `edge-tts`；设置弹窗新增独立「安装 / 修复语音引擎」按钮。
- `pdf2zh` 安装或其依赖修补失败时不再阻断 `edge-tts`；`target=all` 部分失败通过 `meta.partial` 与 `meta.results` 上报，两个状态徽标分别刷新。
- 组完成标志 `pdf2zhDone` / `edgeTtsDone` 防止后一组中止覆盖已完成组的成功状态。

### PDF 翻译与外部接口

- `PDF2ZH_WRAPPER_SCRIPT` 增加导入保护、BingTranslator API 形状校验与 `[FolioPrism][...]` 标记；包装器不兼容时自动回退原生 `pdf2zh.exe`。
- 默认 Bing 因鉴权 / 限流失败时自动切换 `-s google` 重试；`buildGoogleFallbackArgs()` 会剥离重复 `-s` / `--service`，失败时给出结构化中文指引。
- `edge-tts` 私有符号继续保留 Standby WS → Communicate → CLI → `speechSynthesis` 四层降级。

### 测试与文档

- 新增 `test/install_decouple_unit.test.js`（21 项），覆盖安装目标隔离、部分成功、HTTP 路由与设置弹窗状态；`npm test` 共 5 个套件 86 项全部通过。
- 补充 CDP / 故障注入回归、`README.md` 19 张图片基线，并在 `docs/ARCHITECTURE.md` 记录 `src/shared/pdf_layout.js` 与 `/shared/*` UMD 双端加载。
- 版本号同步至 `1.7.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`（`AppVersion` / `VersionInfoVersion`）与 `llms.txt`。

## 未发布 · 仓库结构重构

只调整目录与构建脚本，不改任何业务逻辑；对外 HTTP 接口、Electron IPC 接口、渲染行为、安装包内容均保持不变。

- 目录改为 `src/` 分层：`main/`（Electron 主进程）、`preload/`、`server/`、`translator/`、`shared/`（前后端共用）、`renderer/`（原 `public/`，仍是零构建的原生前端）。
- `public/formats.js` → `src/shared/formats.js`：它是唯一一份前后端共用的模块，搬出「静态资源」目录。浏览器端改由服务端 `/shared/` 路由提供，`index.html` 的引用同步改为 `/shared/formats.js`。
- 构建脚本移入 `scripts/`：`pack.js`、`prepare-vendor.js`、`verify.js`、`verify-release.js`，每个脚本自行把仓库根定位到上一级。
- `pack.js` 的打包规则从**黑名单**（`IGNORE` 默认放行）改成**白名单**（只放行 `package.json`、`src/`、`build/`）。新增的调试脚本、`.env`、笔记等文件不会再被悄悄打进安装包；漏掉运行时代码则会在打包版启动时立刻报错。
- `verify-release.js` 不再写死 8 个文件路径，改为遍历 `src/` 全部运行时代码比对 SHA256，以后拆文件不用再同步这份清单。
- `@electron/asar` 补进 `devDependencies`（此前靠传递依赖提升，换机器可能找不到）。
- 新增 `.github/workflows/ci.yml`：Windows 跑 `npm ci → npm run setup → npm test → npm run verify`，Ubuntu 跑单元测试，提前暴露跨平台路径问题。
- 三份「改动总结」合并进 `docs/CHANGELOG.md`。

## 1.6.0

PDF 流式阅读、译文朗读，以及把 PDF 文本抽取从 `pdf2zh` 解耦到本地 PDF.js。

### 新增：PDF 流式阅读器

- PDF 工具栏新增「流式阅读」按钮，与原来的原版 iframe 阅读可随时互切。
- 按页渲染结构化正文：页内导航（上一页 / 页码下拉 / 下一页）、每页「翻译本页」「🔊 朗读本页」。
- 支持三种显示模式（原文 / 双语 / 仅译文）与两种翻译粒度（逐段 / 逐句）；每段可单独点「译」。
- 顶栏「双语」按钮在流式模式下改为循环切换视图；`Ctrl+F` 页内查找自动排除工具栏、页头与朗读按钮等非正文文本。
- 译文与正文共用同一份翻译缓存；切换翻译服务 / 语言后自动清空流式阅读的旧译文。

### 新增：译文朗读

- 译文段落与译文句子都挂上独立朗读按钮，并按目标语言选择音色（如日语用 ja 音色、繁中用 zh-TW）。
- 整篇朗读在「仅译文」模式下朗读译文本身，在「双语」模式下朗读原文。

### 改进：PDF 文本抽取改用本地 PDF.js

- 新增依赖 `pdfjs-dist`（`pdf.min.mjs`、`pdf.worker.min.mjs` 与 `pdfjs-cmaps/` 由 `npm run setup` 从 `node_modules` 拷贝到 `src/renderer/vendor/`）。
- 新增前后端共享模块 `src/shared/pdf_layout.js`（UMD，浏览器与服务端同一份），负责多栏 XY-Cut 排序、去页眉页脚、修复首字下沉、英文断词与中日韩无空格拼接。
- PDF 流式阅读与 PDF 朗读优先在本地用 PDF.js 抽取；抽取失败才回退到后端 `GET /api/pdf-pages`（PyMuPDF）。因此**未安装 `pdf2zh` 也能使用流式阅读与 PDF 朗读**。
- 后端保留 `/api/pdf-pages` 与 `extractPdfPages` 作为回退路径。

### 修复：测试与构建环境

- 单元测试不再硬依赖 `src/renderer/vendor/xlsx.full.min.js`，缺失时回退到 `node_modules/xlsx`。
- `package.json` 增加 `postinstall` / `pretest` / `preverify` 钩子，自动准备 vendor 资源（含新增的 PDF.js 文件与 cMap）。
- 纯 Node.js 环境下加载 `src/main` 不再隐式 `require('electron')`，避免并行测试触发 Electron 二进制下载 / 解压冲突。
- `npm run verify` 增加对 `/shared/pdf_layout.js`、`/vendor/pdf.min.mjs`、`/vendor/pdf.worker.min.mjs` 的静态资源检查。

## 1.5.3

PDF 阅读体验与翻译稳定性修复。

- PDF 视图改为铺满窗口，顶栏新增 A- / A+ 缩放（75%–200%，快捷键沿用「视图 → 增大/减小字号」），并跟随 Windows「文本大小」辅助功能缩放。
- 「重新翻译」会真正强制重跑（`force` + `--ignore-cache`）；切换翻译服务 / 语言后自动刷新 PDF 状态。
- Bing 翻译长段落自动分块（≤900 字符、保护 `{vN}` 占位符）；原文与译文语言相同时给出明确提示，而不是静默失败。
- 界面字号改用 `--font-size-base × --text-scale` 计算。

## 1.5.2

修复 Excel 表格内嵌图片无法显示。

- 支持 WPS `=DISPIMG("ID_...",1)` 嵌入式单元格图片（解析 `xl/cellimages.xml` 与关系映射）。
- 支持标准 Excel 浮动图片（`oneCellAnchor` / `twoCellAnchor` 锚点落到对应单元格）。
- 自动隐藏 `WpsReserved_CellImgList` 等 veryHidden 保留表。
- 图片以 `Blob URL` 渲染并接入灯箱放大，切换文件时统一回收；外链与 SVG 等非位图媒体被安全拦截。

变更规模：7 个文件，`+717 / -24` 行（核心渲染器 `+413 / -15`）。

## 1.5.1

界面与导航重构。

- 顶栏移除「打开文件夹 / 打开文件」、路径框、字号 / 宽度 / 目录 / 翻译设置按钮，桌面端统一收口到原生菜单栏（「文件 → 打开文件…」`Ctrl+O`，「视图」内含 A+ / A- / 阅读宽度 / 翻译设置）。
- 移除全盘文件夹树、最近文件夹与右侧目录栏，改为两栏布局；左侧边栏保留「继续阅读」与可收起 / 展开的文档目录。
- 纯浏览器 Web 模式提供顶栏「打开文件」与「视图 ▾」下拉，替代原生菜单。

变更规模：7 个代码 / 文档文件，`+321 / -609` 行，净精简 288 行。

## 1.5.0

- 新增统一格式注册表 `formats.js`（现位于 `src/shared/`），成为主进程、服务端、渲染器与测试的唯一格式真相源。
- 补齐音频（mp3 / wav / m4a / flac / ogg）与 mkv / ogv 视频、点文件（`.gitignore`、`.env` 等）及无扩展名文件（`Makefile`、`Dockerfile`、`LICENSE`、`README`）支持。
- 侧栏新增隐藏项 / 依赖目录开关与不可读占位行；顶栏新增「打开文件」按钮并支持 Web 模式本地 File API 预览。
- 安装包支持注册 Windows「打开方式」与默认应用关联。

## 1.4.1

修复直接打开文本 / 代码文件时的渲染崩溃，补齐发布门禁。

## 1.4.0

朗读改为流式合成与流式播放（常驻 worker + HTTP 分块 + Web Audio 边解边播），新增安装包脚本与三层测试。

## 1.3.0

首个公开发行版，更名 FolioPrism 棱阅，支持命令行 / 拖拽 / 打开方式打开文件，MIT 许可。
