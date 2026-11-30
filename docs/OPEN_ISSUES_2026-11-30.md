# FolioPrism 待办问题清单与解决方案（2026-11-30）

本文记录在 1.6.0 发布后仍然存在的四个已知问题、它们的具体位置、影响，以及建议的修法。每个问题都给出「大白话解释」与「具体改法」，方便后续逐项处理。

- 评估日期：2026-11-30
- 对应版本：`1.6.0`（提交 `9a65ab5`）
- 相关文档：[第三方耦合审计](THIRD_PARTY_COUPLING_AUDIT_2026-11-29.md)、[修复总结](FIX_SUMMARY_2026-11-28.md)、[更新日志](CHANGELOG.md)

---

## 总览

| 编号 | 问题 | 位置 | 影响 | 建议优先级 |
|---|---|---|---|---|
| P4 | 测试硬依赖一个未入库的 PDF 样本 | `test/pdf_fixes_unit.test.js:1127-1128` | 全新克隆 / CI 直接失败 | 已随 1.6.0 修复（样本已入库） |
| P5 | 工作区里的未跟踪「噪音」文件 | `public/`、`docx_extract/`、根目录分析文档 | 容易误提交、`git status` 混乱 | 低（提交卫生） |
| P6 | 审计报告 P0 的硬耦合尚未修 | `app.js` 的 `ensureLib` / `extractXlsxImages`；`translator` 的 `toolPythonPath` | 单个库失效会连带拖垮多个功能 | **高（用户可感知）** |
| P7 | 旧的后端抽取测试与新 PDF.js 测试重叠 | `test/pdf_fixes_unit.test.js:529` | 多数机器上静默跳过，实际没测 | 中（测试可信度） |

---

## P4：测试硬依赖一个没入库的 PDF

### 大白话

有个测试写死了「根目录必须有 `02-The-Unreasonable-Effectiveness-of-Data.pdf`，否则直接失败」。这个文件之前没提交进 git，别人克隆仓库或 CI 机器上没有它，测试就红——不是跳过，是失败。

### 位置

- `test/pdf_fixes_unit.test.js:1127-1128`

```js
const samplePdf = path.join(ROOT_DIR, '02-The-Unreasonable-Effectiveness-of-Data.pdf');
assert.ok(fs.existsSync(samplePdf), 'sample PDF must exist for local pdf.js test');
```

### 现状

已在 1.6.0 的提交 `9a65ab5` 中把该 PDF（385 KB）一并入库，CI 不再因缺文件失败。**本条已关闭。**

### 长期建议

- 把测试样本挪到 `test/fixtures/` 统一管理，避免再往仓库根目录堆文件。
- 对「可选」的样本改用显式跳过（`t.skip()` 或提前 `return`），只有真正必要的样本才用硬断言。

---

## P5：工作区里的未跟踪「噪音」文件

### 大白话

仓库里躺着几样既没提交、也没被 `.gitignore` 忽略的东西：重构前旧 vendor 的残留副本 `public/`（约 1.5 MB）、拆 docx 留下的 `docx_extract/`、以及根目录几份个人分析文档。它们会一直出现在 `git status` 里，`git add .` 时很容易一起带进提交。

### 位置

```
public/                                     旧 vendor 副本（重构后已迁到 src/renderer/vendor/）
docx_extract/                               临时解包的 docx 内容
FolioPrism-重构方案.md / .html               个人分析文档
FolioPrism-README属实性核验与演示方案-*.md
FolioPrism 项目短板、不足与潜在风险评估报告.docx
```

### 建议改法

1. 把 `public/`、`docx_extract/` 加进 `.gitignore` 并删除本地副本（`src/renderer/vendor/` 才是唯一来源）。
2. 个人分析文档二选一：归档进 `docs/` 后单独提交，或加入 `.gitignore` 只留在本地。
3. 提交前用 `git status --short` 复核，确认没有把上述文件带进 1.6.0 的提交（本次提交已排除）。

---

## P6：审计报告里的 P0 硬耦合尚未修

> **2026-11-30 更新**：第 1 条（`ensureLib` 硬门槛）已修复——Markdown 只强依赖 `marked`，HTML 不再强依赖 `hljs` / `DOMPurify`，DOCX 只强依赖 `mammoth`；缺失的可选库只会给出一次性提示并自动降级。回归测试见 `test/text_render_unit.test.js` 的「Markdown opens when hljs is missing」。

这是四个问题里**唯一会被用户直接感知**的一条，建议优先处理。

### 大白话

你那份耦合审计报告点了三处「一坏连累一片」的地方，目前一处都没改：

1. **渲染库被设成硬门槛**（`app.js` 的 `ensureLib`）
   - 高亮库 `highlight.js` 和消毒库 `DOMPurify` 其实都有降级方案，但代码把它们设成「缺了就直接报错、整篇文档打不开」。
   - 结果：只要 `highlight.min.js` 或 `purify.min.js` 缺失/加载失败，**连纯文字的 Markdown、HTML、DOCX 都打不开**，双语翻译、朗读、查词、目录也随之全灭。
2. **Excel 提图没有兜底**（`app.js:3007` 的 `extractXlsxImages(wb)`）
   - 读取 Excel 内嵌图片的调用外面没有 `try/catch`。一旦图片解析抛错，**整份 Excel 连文字表格都不显示**。
3. **PDF 抽取的 Python 路径写死**（`translator/index.js:2239`、`:2487`）
   - `extractPdfText` / `extractPdfPages` 固定拼 `%APPDATA%\uv\tools\pdf2zh\Scripts\python.exe`，不走 `findPdf2zhPython()`。用户自定义了 pdf2zh 路径、或 uv 目录被改过，这两个功能就找不到 Python。

### 位置

| 子问题 | 文件与行 | 现状 |
|---|---|---|
| `ensureLib` 硬门控 | `src/renderer/app.js:973,978,987,992,1078,1168,2693,3174` | 全部库都硬性要求 |
| `extractXlsxImages` 无兜底 | `src/renderer/app.js:3007` | 无 `try/catch` |
| Python 路径写死 | `src/translator/index.js:2239,2487` | 用 `toolPythonPath()`，未用 `findPdf2zhPython()` |

### 建议改法（按收益/成本排序）

1. **放宽 `ensureLib` 的硬门槛**（已修复）
   - Markdown 只硬性要求 `marked`；HTML 不再硬性要求 `hljs` / `dompurify`；DOCX 只硬性要求 `mammoth`。
   - 让 `hljs` 缺失时走已有的 `enhanceCode()` 纯文本降级，`DOMPurify` 缺失时真正启用已有的 `basicSanitize()` 兜底（目前它是死代码）。
2. **给 `extractXlsxImages(wb)` 包一层 `try/catch`**
   - 提图失败时降级为空图集合，保证表格文字照常渲染。
3. **PDF 抽取优先用 `findPdf2zhPython()`**
   - 把写死的 `toolPythonPath()` 改成 `findPdf2zhPython() || toolPythonPath()`，兼容自定义路径。
   - 注意：1.6.0 之后前端已优先用 PDF.js，这两个后端函数只是回退路径，优先级可低于第 1、2 条。

### 为什么这条最优先

见下一节「第三方库耦合该先解决哪个」——它的修复成本最低，而能消除的连带失效面最大。

---

## P7：旧的后端抽取测试与新 PDF.js 测试重叠

### 大白话

`test/pdf_fixes_unit.test.js:529` 那条用例测的是后端 PyMuPDF 抽取，需要 pdf2zh 的 Python 环境；没装就静默 `return`（等于没测）。而 1.6.0 新增的 PDF.js 用例已经覆盖了同样的功能。两条重叠，旧的那条在多数机器上其实什么都没验证。

### 位置

- `test/pdf_fixes_unit.test.js:529`

```js
const py = translator.findPdf2zhPython();
if (!py || !fs.existsSync(samplePdf)) return;   // 静默跳过，不报告
```

### 建议改法

二选一：

- **保留为回退路径测试**：把静默 `return` 改成显式跳过（Node 测试用 `t.skip('需要 pdf2zh 环境')`），并在输出里说明原因，避免「假装通过」。推荐此项，因为 `/api/pdf-pages` 回退路径仍在用。
- **直接删除**：只保留 PDF.js 用例，减少重复与对 Python 环境的依赖。

---

## 附：第三方库耦合该先解决哪个

结论：**先修 P6 的第 1 条——放宽 `ensureLib` 的硬门槛。**（该条已于 2026-11-30 修复，下一优先项是 P6 第 2 条：给 `extractXlsxImages` 加兜底。）

判断依据（优先级 = 用户影响面 × 触发概率 ÷ 修复成本）：

1. **影响面最大**：`highlight.js` / `DOMPurify` 缺失会连带拖垮 Markdown、HTML、DOCX 三类文档的**打开**，以及其上的双语、朗读、查词、目录。这是唯一「一个库坏了，半个应用不可用」的路径。
2. **触发概率不低**：这两个库由 `npm run setup` 从 `node_modules` 拷贝到 `vendor/`。用户用 `--ignore-scripts` 安装、升级依赖后忘了重跑、或打包漏拷，都会触发。
3. **修复成本最低**：降级逻辑（`enhanceCode()`、`basicSanitize()`）代码里**已经写好**，只是被入口的硬门槛挡住了。放宽门槛等于让现成的兜底生效，改动量是几行。

紧随其后的顺序：

| 顺序 | 修什么 | 理由 |
|---|---|---|
| 1 | 放宽 `ensureLib` | 影响面最大、成本最低、兜底已存在 |
| 2 | `extractXlsxImages` 加 `try/catch` | 一处漏网导致整份 Excel 不可用，改动一行 |
| 3 | PDF 抽取用 `findPdf2zhPython()` | 已降级为回退路径，影响缩小 |
| 4 | 拆分 `pdf2zh` 与 `edge-tts` 安装（审计 P1） | 需要改安装流程与 UI，成本高，放到功能迭代 |
| 5 | PDF 抽取彻底去 Python 化 | 1.6.0 已用 PDF.js 完成大半，剩余回退路径可后续清理 |

一句话原则：**先修「一行代码能让现成兜底生效」的地方，再考虑需要改架构的地方。**
