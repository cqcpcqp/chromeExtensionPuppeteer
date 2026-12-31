# TARGET — 项目目标

> 状态：v0.1 立项（2026-12-31）。路线图见 [ROADMAP.md](./ROADMAP.md)，能力矩阵见 [CAPABILITIES.md](./CAPABILITIES.md)。

## 一句话定位

**一个不依赖 `chrome.debugger`（CDP）的 Playwright 兼容子集库，运行在 Chrome 扩展（Manifest V3）里，并自带一层面向 AI Agent 的工具接口。**

- 包名：`chrome-pw`（仓库仍叫 `chromeExtensionPuppeteer`，历史见 git）。
- 运行环境：Chrome 扩展的 service worker / side panel / 任意扩展页面，纯浏览器 ES Module，**零 Node 依赖、零打包器要求**。
- 底层只用扩展 API：`chrome.tabs`、`chrome.scripting`、`chrome.webNavigation`、`chrome.webRequest`、`chrome.cookies`、`declarativeNetRequest`（仅用于规则式拦截）、`chrome.storage`。

## 为什么是这条路

1. **官方已经做了 CDP 路线**：Puppeteer 的 `ExtensionTransport`、Playwright 官方的 Extension / MCP Bridge、`playwright-crx`、BrowserMCP、mcp-chrome、Midscene 等，扩展只是外壳，底层全是 `chrome.debugger`。继续拼 CDP 没有差异化。
2. **原项目是“非 CDP 路线”的雏形**：旧代码只用了 `tabs` + `webRequest` + `executeScript`，虽然绝大多数 API 是空壳，但方向本身成立，而且库很小、好改。
3. **存在真实生态位**：目前“无 CDP、无调试条、复用真实登录态、可作为库被复用”的 Playwright 子集基本没有成熟竞品；现有非 CDP 工具（Automa 等）更多是面向用户的成品，而不是开发者可依赖的库。
4. **AI 浏览器代理是当下增长最快的方向**，但几乎所有实现都绑定 CDP。一个“零调试器附着”的执行层 + 为模型设计的 snapshot/ref 工具协议，可以服务“不想看到调试条、不想和 DevTools 冲突、只想复用当前登录态”的场景。

## 最大优势（以及不是什么）

**是**：

- **低侵入**：没有 `chrome.debugger.attach` 带来的“正在调试此浏览器”提示条；不会因为用户打开 DevTools 而无法 attach；不会和其他调试器/密码管理器扩展抢附着（attach）权；没有 CDP 会话的 attach/detach 生命周期问题。
- **开箱即用**：不需要启动调试端口、不需要单独/profile、不需要重启浏览器；直接操作用户正在用的 tab，天然复用登录态和已安装扩展。
- **权限更轻**：不需要 `debugger` 这种“可读取所有站点数据”的重权限；只需 `scripting`、`tabs`、host 权限、`webRequest` 等。
- **库形态可复用**：可被任意扩展、side panel、甚至本地 MCP 桥（native messaging）作为执行层复用。

**不是**：

- **不是“隐身/反检测工具”**。无 CDP 不代表不会被识别：合成点击的 `isTrusted === false`，`navigator.webdriver`、行为特征、框架痕迹等仍可被站点检测。README、文档、工具返回值都必须诚实说明。
- **不是 CDP 的等价替代**。拿不到可信输入、响应体、Fetch 拦截、主世界闭包、精确生命周期，这些能力必须明确标注“不支持/降级”。
- **不是完整 Playwright**。不实现 `@playwright/test`、Test Runner、codegen、trace、多 BrowserContext（隔离 profile）等。

## 目标用户与典型用法

1. **扩展开发者**：在自己的 MV3 扩展里 `import { attach, chromium } from 'chrome-pw'`，用 Playwright 风格的 `page.goto()`、`page.locator().click()` 操作当前 tab。
2. **AI Agent / MCP 客户端**：通过 `chrome-pw/tools` 暴露的 `snapshot` + `ref` 工具协议操作页面；后续通过 native messaging 提供 MCP stdio 桥（见 ROADMAP）。
3. **自己动手的自动化玩家**：`npm run ext:prepare` 后加载 `examples/extension` 为 unpacked 扩展，在 side panel 里试工具、跑自测（self-test），无需写代码。

## 范围（v0.1）

### 做

- **Browser / 会话层**：`attach()`（连接现有 tabs）、`pages()`、`newPage()`、`newTab()`、`close()`、tab 列表/切换。
- **Page 层**：`goto` / `reload` / `goBack` / `goForward`、`url` / `title` / `content`、`evaluate`（函数形式）、`waitForLoadState` / `waitForSelector`、`screenshot`（可见区域，降级）、cookies、事件（close/load/domcontentloaded/console/pageerror/request/response/requestfailed）。
- **Locator 层**：Playwright 风格的定位与自动等待：`click`、`fill`、`type` / `pressSequentially`、`press`、`hover`、`check` / `uncheck`、`selectOption`、`textContent` / `innerText` / `innerHTML`、`getAttribute`、`inputValue`、`isVisible` / `isEnabled` / `isChecked`、`count`、`first` / `last` / `nth`、`waitFor`、`boundingBox`、`scrollIntoViewIfNeeded`、`focus`。
- **AI 工具层**：`snapshot()`（可访问性语义树 + 稳定 ref）、`ref` 定位、工具定义（JSON Schema，对齐 MCP `tools/list` 的 `{name, description, inputSchema}` 形态）与分发器 `callTool`。
- **Demo 扩展**：`examples/extension/`（MV3 side panel 操作台 + 自测页）；参考宿主，用于加载、自测与真实浏览器验证；不属于库本体。

> 交付物划分：**两个库**（`src/` 自动化库、`src/ai/tools.js` + `mcp/` 的 AI 工具层/MCP 桥）+ 一个参考扩展（`examples/extension/`）。库无界面，需要运行在某个扩展宿主里。
- **测试与文档**：Node 内置测试运行器 + jsdom 覆盖核心逻辑；可选真实 Chrome headless 自测；`CAPABILITIES.md` 由能力表生成/核对。

### 不做（明确非目标）

- 字符串 `evaluate('...')`（MV3 禁 `unsafe-eval`；`userScripts` 需用户开关，列为可选后续）。
- 请求/响应 body 读取、`page.route()` 动态拦截、`request.respond()`；仅提供只读网络元数据与 DNR 规则式拦截（后续）。
- 可信输入（`isTrusted === true`）、`page.pdf()`、设备/地理模拟、file chooser、原生 dialog 接管、覆盖层交互。
- `@playwright/test`、expect 断言库、trace/viewer、codegen。
- Firefox / Safari 扩展。

## 设计原则

1. **诚实优先**：每个 API 在 `src/capabilities.js` 注册 `supported` / `degraded` / `unsupported`。不支持的 API 显式抛 `UnsupportedError`，**绝不留永不 resolve 的 Promise 或 `noApi()` 空壳**。
2. **Playwright 命名与手感**：`page.locator(sel).click()`、自动等待、超时抛 `TimeoutError`；行为差异写进文档，不假装完全一致。
3. **协议零依赖**：不申请 `debugger` 权限；不引入 CDP、WebSocket 调试端口、native 端口为必需依赖。
4. **事件系统正确**：自研 EventEmitter 必须支持多参数、`once` 只触发一次、`off` 精确移除、监听器异常隔离，并移除无用的 lodash 依赖。
5. **单例全局监听**：`tabs` / `webNavigation` / `webRequest` 的监听器在库内全局注册一次，按 tabId 路由，避免每个 Page 重复挂监听。
6. **执行层可替换**：`Executor` 是唯一接触 `chrome.scripting` 的地方；页面侧逻辑放在自包含的注入函数里（不依赖打包器/外部文件），便于测试和后续替换。
7. **AI 可读**：工具返回结构化、token 可控；snapshot 使用 `ref`，动作失败给出明确原因（stale ref、hidden、timeout、synthetic event 提示）。
8. **小步提交**：每完成一个独立模块即 commit & push；文档与实现同步更新。

## 成功标准（v0.1）

- [ ] 能在当前 Chrome（159）以 unpacked MV3 扩展加载，无 `debugger` 权限、无控制台报错。
- [ ] `attach()` → `newPage()` → `goto()` → `locator().fill()/click()` → `textContent()` 全链路在真实页面可用。
- [ ] `page.snapshot()` 输出带 ref 的语义树，并能通过 ref 完成 click/fill。
- [ ] `console` / `pageerror` / `request` / `response` 事件可订阅并收到合理载荷。
- [ ] `npm test` 通过；`CAPABILITIES.md` 与实际实现一致。
- [ ] README 清楚说明“能做什么、降级什么、不能做什么、为什么不用 CDP”。
- [ ] 每个模块都有独立 commit 并推送到 `origin/master`。
