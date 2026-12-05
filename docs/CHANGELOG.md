# 更新日志

FolioPrism（棱阅）的版本改动记录。每个版本对应一个 GitHub Release。

## 1.8.0（2026-12-05）

安全加固与核心模块化重构；对外 HTTP API、Electron IPC 与用户可见行为保持不变。

### 安全与依赖

- 渲染进程启用 Chromium 沙箱（`webPreferences.sandbox: true`），preload 仅使用 `contextBridge` / `ipcRenderer` / `webUtils`，无 Node API 依赖。
- `xlsx` 从停止维护且存在已知 Prototype Pollution / ReDoS 风险的 `0.18.5` 迁移至 SheetJS 官方 `0.20.3` tarball；多 Sheet、合并单元格、CSV、旧版 `.xls`、WPS `=DISPIMG(...)` 与浮动图片回归全部通过。
- OpenAI 兼容接口 API Key 在桌面端改用 Electron `safeStorage` 系统级加密落盘，旧明文配置自动迁移；纯 Web 模式降级明文存储并在设置面板明确提示，桌面端密文在 Web 模式只读不覆盖。
- 加固 DOMPurify 不可用时的 `basicSanitize()` 兜底（原生原型 getter 与 `<form>` DOM Clobbering 防御、非 HTML 命名空间拦截、危险标签与 URL 协议白名单收紧），并补齐 XSS / mXSS 矩阵与真实 Chromium 冒烟测试。

### 模块化拆分（零构建、零新增运行时依赖）

- 渲染层：`src/renderer/app.js` 从 6,770 行降至 516 行，按 `core/` / `renderers/` / `features/` 拆为 22 个原生 ES Module，全部 ≤ 800 行，保持 `window.__reader` 公共契约。
- 翻译层：`src/translator/index.js` 从 4,149 行降至 89 行，拆为 `http` / `config` / `runtime` / `engines` / `tts` / `pdf` / `installer` 模块；内嵌 Python 抽离为 `src/translator/python/` 下 3 个独立脚本，CI 增加 `py_compile` 语法门禁。
- 服务层：`src/server/index.js` 从 1,609 行降至 329 行，拆为 `http_utils` / `auth` / `files` 与 `routes/`，保持零第三方依赖；同时修复 `/api/raw` 在同时携带 `path` 与伪造 `ticket` 时可绕过令牌校验的鉴权边界。
- 新增架构守卫与安全边界测试：前端/后端模块零循环依赖、严格单向分层、单文件 ≤ 800 行、磁盘无孤立模块，以及 DNS 重绑定 / 跨站 Origin / 未授权 / 一次性票据 / Range / `safeJoin` 实时 HTTP 用例。

### 验证

- `npm test` 全部通过、`npm run verify` 8/8、源码版与打包版冒烟 21/21；打包版 `verify:dist` 逐个校验 `app.asar` 内核心源码 SHA256 一致。

## 1.7.1（2026-12-04）

降低第三方库耦合导致的连带失效，并修复 v1.7.0 空环境测试报告中的问题。

- 放宽渲染库硬门槛：Markdown 只强依赖 `marked`，HTML 不再强依赖 `highlight.js` / `DOMPurify`，DOCX 只强依赖 `mammoth`。
- `highlight.js` 缺失时代码块按纯文本渲染；`DOMPurify` 缺失时真正启用已有的 `basicSanitize()` 白名单兜底（此前被入口拦截，属死代码）。
- 可选库缺失只在打开文档时提示一次，不再阻断 Markdown / HTML / DOCX 的打开，也不再连带禁用双语、朗读、查词与目录。
- 新增回归测试：`test/text_render_unit.test.js` 覆盖「缺少 highlight.js 时 Markdown 仍可打开」。
- Google（clients5）译文不再带源语言代码尾巴（`大家早上好en` → `大家早上好`），`parseGoogleBody` 在多行响应里同样按语言代码裁剪；默认 Bing 不变。
- `/api/read` 对 docx / xlsx / pdf / 图片 / 音视频 / 压缩包等二进制返回 `415`（`code: "binary-file"`）并提示改用 `/api/raw`；未知扩展名按前 8 KB 是否含 NUL 字节判定，不再返回 200 + 乱码。
- `/api/dict` 空词或超长查询返回 `400`（`code: "bad-request"`），错误信息点明参数名 `word`。
- 静态 404 不再回传本机绝对路径；未授权提示与注释里的 `node server.js` 改为 `npm run web`。
- 翻译数据目录在非 Windows 平台改用 XDG（macOS 用 `~/Library/Application Support`），单测依赖 Python 时优先探测 `python3`。
- 版本号同步至 `1.7.1`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`（`AppVersion` / `VersionInfoVersion`）与 `llms.txt`。
- 仓库门面：README / CONTRIBUTING / llms.txt 与安装包内链接统一指向 `https://github.com/Folio-io/FolioPrism`，并补充 GitHub topics。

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

### 文档

- 新增 `docs/THIRD_PARTY_COUPLING_AUDIT_2026-11-29.md`：第三方库与外部引擎的耦合 / 连带失效审计，并据此推进了本次 PDF.js 解耦。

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
