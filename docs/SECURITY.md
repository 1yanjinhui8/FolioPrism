# 安全模型

## 威胁模型

FolioPrism 在本机跑一个 HTTP 服务来给界面提供内容。它面对的不是「外网攻击者」，而是**同机的其他程序**和**浏览器里打开的任意网页**：

- 任何本地进程都能访问 `127.0.0.1` 上的任意端口；
- 浏览器里的恶意页面可以通过 DNS 重绑定把请求发到本机端口；
- 服务端的 `/api/raw` 能读取用户有权限读取的任意文件，一旦被利用后果严重。

因此不能把「只监听回环地址」当成安全措施。

## 现有防护

| 风险 | 措施 |
|---|---|
| 其他程序直接调接口 | 除 `/api/health` 外全部要求 128 位随机令牌，`timingSafeEqual` 比对 |
| 令牌泄漏到地址栏 / 历史 | 首次 `?token=` 访问后 302 到无令牌地址，令牌写进 `HttpOnly; SameSite=Strict` Cookie |
| DNS 重绑定 | `isLocalHostHeader()` 只接受 `127.0.0.1` / `localhost` |
| 跨站请求 | `isCrossSiteRequest()` 拒绝跨站 `Origin` 与 `Sec-Fetch-Site` |
| 路径遍历 | `safeJoin()` 目录前缀校验；`/api/asset` 先 `realpath` 再卡扩展名白名单 |
| 任意文件当 HTML 执行 | `/api/raw` 对非白名单类型强制 `Content-Disposition: attachment` 并加 sandbox CSP |
| 渲染进程提权 | `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，preload 仅使用 `contextBridge` / `ipcRenderer` / `webUtils`（无 Node API 依赖） |
| API 密钥落盘 | 桌面端在 `app.whenReady()` 后通过 Electron `safeStorage` 加密存储 OpenAI `apiKey`（自动迁移旧明文配置）；纯浏览器 `npm run web` 模式降级明文存储并在设置页显式提示 |
| Markdown 里的原始 HTML | 优先使用 DOMPurify 消毒后再进 DOM，文档侧 `style` 属性统一剥离；DOMPurify 不可用时退回加固版白名单 `basicSanitize()` |
| 外链在应用窗口打开 | `setWindowOpenHandler` / `will-navigate` 一律交给系统浏览器 |

## 已知边界

- 纯浏览器模式（`npm run web`）脱离 Electron 主进程运行，无法调用系统级 `safeStorage`，若在该模式下保存 OpenAI `apiKey` 将以明文写入本机 `config.json`（设置面板会显式提示）。
- Linux 无系统密钥环环境（`safeStorage.getSelectedStorageBackend() === 'basic_text'`）下不视为真实加密后端，同样按明文降级并提示。

## 报告问题

发现安全问题请通过 GitHub Issue 私密报告（Security → Report a vulnerability），不要在公开 Issue 里贴可利用细节。
