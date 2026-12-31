# ROADMAP — 从原型到无 CDP 的 Playwright 子集库

> 状态更新：2026-12-31。目标与边界见 [TARGET.md](./TARGET.md)。每完成一项即 commit & push，并在本文件勾选、记录 commit。

## 当前状态总览

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 目标/路线图文档 | ✅ 完成 |
| P1 | 工程脚手架（package.json、测试、目录、清理 MV2/RequireJS） | ✅ 完成 |
| P2 | 核心：EventEmitter、错误、能力表 | ✅ 完成 |
| P3 | 执行引擎：`chrome.scripting` 封装 + 页面侧 runtime | ✅ 完成 |
| P4 | 会话与导航：attach / Page / goto / 生命周期 | ✅ 完成 |
| P5 | 求值与内容：evaluate / content / title / url / console / pageerror | ✅ 完成 |
| P6 | Locator：自动等待 + 交互动作 | ✅ 完成 |
| P7 | 网络与 cookies：只读 request/response 事件、cookies、screenshot | ✅ 完成 |
| P8 | AI 层：snapshot + ref + tools | ✅ 完成 |
| P9 | MV3 Demo 扩展（side panel 操作台、自测页） | ✅ 完成 |
| P10 | 文档收尾：README、CAPABILITIES、发布检查 | ✅ 完成 |
| P11 | 后续：DNR 规则拦截、native messaging / MCP 桥、userScripts 可选路径 | ✅ 完成 |

## P0 — 立项目标与路线图

- [x] 明确“无 CDP 的 Playwright 兼容子集库 + AI 工具层”定位
- [x] 写清最大优势与边界（低侵入/真实会话/轻权限；不是隐身、不是 CDP 等价替代）
- [x] 记录原项目审计结论：MV2 已不可用、`debugger` 权限从未使用、两个语法错误、事件系统 bug、大量空壳 API
- [x] 创建 `TARGET.md`、`ROADMAP.md`

## P1 — 工程脚手架

- [x] `package.json`（`type: module`、`npm test`、`npm run lint` 可选）
- [x] 目录：`src/`（库）、`ui/`（扩展界面）、`tests/`、`docs/`
- [x] 移除旧原型：`puppeteer/`、`static/require.js`、`background.html`、`config.js`（git 历史保留）
- [x] `.gitignore` 更新
- [x] 第一个可运行的空测试

**验收**：`npm test` 可运行；仓库只保留新结构。

## P2 — 核心基础

- [x] `src/events.js`：正确 EventEmitter（多参数、once、off、removeAllListeners、waitFor、监听器异常不影响分发）
- [x] `src/errors.js`：`TimeoutError`、`UnsupportedError`、`StaleRefError`、`TargetClosedError`
- [x] `src/capabilities.js`：能力注册表（supported/degraded/unsupported）+ 文档生成入口
- [x] 单元测试

**验收**：覆盖 `once` 多次 emit、`on`+`once` 混用、`off` 精确移除、多参数传递。

## P3 — 执行引擎

- [x] `src/injected/runtime.js`：自包含页面侧函数（查询、动作、snapshot、monitor），通过 `globalThis` 上的 Symbol 保存状态
- [x] `src/executor.js`：`chrome.scripting.executeScript({ world: 'MAIN', func })` 封装，统一超时、错误序列化、参数校验、frame 支持
- [x] 注入函数不受页面 CSP 限制的验证（真实页面测试）
- [x] 单元测试（fake chrome + jsdom）

**验收**：可注入执行并拿回可序列化结果；页面错误变成带消息的 JS Error。

## P4 — 会话与导航

- [x] 全局监听器单例（tabs / webNavigation / webRequest 按 tabId 路由）
- [x] `attach()` / `pages()` / `newPage()` / `close()`；`Browser`/`Page` 结构
- [x] `goto` / `reload` / `goBack` / `goForward`
- [x] `waitUntil: load | domcontentloaded | networkidle`（networkidle 为近似实现并标注）
- [x] `close` 事件
- [x] 单元测试

**验收**：真实 tab 上 `goto` 等到正确状态再 resolve；超时抛 `TimeoutError`。

## P5 — 求值与页面信息

- [x] `evaluate(fn, arg)`（MAIN world，支持 Promise、可序列化参数/返回值）
- [x] `url()` / `title()` / `content()`
- [x] `console` / `pageerror` 事件（监控注入 + 轮询缓冲；注明可能丢页面最早日志）
- [x] 单元测试

**验收**：evaluate 可读写页面变量；console/pageerror 可收到。

## P6 — Locator

- [x] 选择器：CSS、`text=`、`role=`、`ref=`（aria ref）、`:has-text()`、`:visible`（由注入 runtime 解析）
- [x] 自动等待（可见/可操作/超时重试，参考 Playwright 的 actionability 近似）
- [x] 动作：`click`、`fill`、`type`/`pressSequentially`、`press`、`hover`、`check`/`uncheck`、`selectOption`、`focus`、`scrollIntoViewIfNeeded`
- [x] 读取：`textContent`、`innerText`、`innerHTML`、`getAttribute`、`inputValue`、`isVisible`、`isEnabled`、`isChecked`、`count`、`boundingBox`
- [x] `first` / `last` / `nth`、`waitFor`
- [x] 合成事件说明与返回/日志提示（`isTrusted=false`）
- [x] jsdom 单元测试

**验收**：在真实 DOM 上 fill 能触发 React/Vue 的受控输入（native setter + input 事件）；click 触发业务 handler。

## P7 — 网络、cookies、截图

- [x] `request` / `response` / `requestfailed` 只读事件（webRequest 元数据包装为 Request/Response 对象）
- [x] `page.cookies()` / `addCookies()` / `clearCookies()`（`chrome.cookies`）
- [x] `screenshot()`（`tabs.captureVisibleTab`，仅可见区域，降级说明）
- [x] 单元测试

**验收**：事件载荷具备 `url()/method()/headers()/status()` 等；screenshot 返回 data URL。

## P8 — AI 工具层

- [x] `page.snapshot()`：可访问性语义树（role/name/state/level）+ ref，token 可控、可裁剪
- [x] `page.ref('e5')` / `locator('ref=e5')` 动作
- [x] `src/ai/tools.js`：`listTools()` + `callTool(name, args)`，JSON Schema，对齐 MCP 工具形态
- [x] 工具集：导航、snapshot、click、fill、type、press、wait、evaluate、screenshot、tab 管理、前进/后退/刷新
- [x] stale ref / hidden / timeout 的明确错误信息
- [x] 单元测试（snapshot 树 + 工具分发）

**验收**：仅凭 snapshot 文本 + ref 即可完成“打开页面 → 填表 → 点击 → 读结果”的 Agent 循环。

## P9 — MV3 Demo 扩展

- [x] `manifest.json`（MV3，无 `debugger`，权限最小化）
- [x] `background.js`（service worker，import 库；`chrome.sidePanel` 打开）
- [x] side panel 操作台：当前 tab 信息、goto、snapshot 展示、点 ref、fill、evaluate、事件日志、工具调用面板
- [x] 自测页：真实 Chrome 中一键跑核心用例并展示结果
- [x] 加载说明

**验收**：Chrome 159 加载 unpacked 成功；无调试提示条；自测通过。

## P10 — 文档收尾

- [x] README 重写：定位、为什么不用 CDP、快速开始、API 示例、限制、AI 用法、目录结构
- [x] `CAPABILITIES.md` 与 `src/capabilities.js` 一致
- [x] 示例脚本
- [ ] 版本 0.1.0 tag（可选）

## P11 — 未来（不阻塞 v0.1）

- [x] DNR 规则式请求拦截（block/redirect/改请求头），明确不是 `page.route()` 语义
- [x] native messaging + MCP stdio 桥（`mcp/server.js` + `mcp/native-host.js` + `npm run install-mcp`），把 tools 暴露给 Claude/Cursor 等客户端
- [x] `chrome.userScripts` 可选路径（用户开启后支持字符串求值）
  - 实现：`page.evaluate(string)` → `chrome.userScripts.execute({world:'USER_SCRIPT'})`；`page.canEvaluateString()` 查询可用性；未开启时抛 `UnsupportedError` 并给出“允许用户脚本”指引。
  - 说明：`chrome.userScripts` 需要 manifest 声明 `userScripts`（Chrome 135+ 可用 `execute()`）；Chrome 138+ 用户在扩展详情页开启“允许用户脚本”开关（138 以下为全局开发者模式）。真实 Chrome 159 已验证。
- [x] iframe 更深支持（frame 级 snapshot/actions）
- [x] 多 tab 编排与并发测试
- [x] 完整（滚动拼接）截图实验
- [x] 无障碍快照更精细的 role/name 计算（对齐 ARIA 规范）

## 决策记录

| 日期 | 决策 | 理由 |
|---|---|---|
| 2026-12-31 | 不续用 RequireJS，改为原生 ES Module | MV3 service worker 原生支持；去掉 2,137 行 vendored 依赖 |
| 2026-12-31 | 废弃原 `puppeteer/` 各模块，重写为 `src/` | 原实现多为空壳/语法错误，接口名照搬但无实现；历史保留在 git |
| 2026-12-31 | 保留仓库名，包名用 `chrome-pw` | 尊重历史，同时给库一个清晰身份 |
| 2026-12-31 | 不申请 `debugger` 权限 | 这是项目差异化的核心约束 |
| 2026-12-31 | 能力不假装支持：显式 `UnsupportedError` + CAPABILITIES 表 | 防止再次出现“README 说支持、实际空壳” |
| 2026-12-31 | 网络拦截只做只读事件，DNR 留到后续 | MV3 无 blocking；先保证事件可靠 |
| 2026-12-31 | MCP 端口只由 service worker 持有，side panel 用消息控制 | 避免多端口争抢导致请求/回包错位 |
| 2026-12-31 | `mcp/framing.js` 不依赖 Node Buffer | 它同时被扩展 SW 加载；`Buffer` 在扩展环境不存在 |
| 2026-12-31 | native host 安装用真实路径（realpath）算扩展 id | Chrome 用解析 symlink 后的路径哈希 |
| 2026-12-31 | 整页截图走滚动+canvas 拼接，标注为实验 | 无 CDP 只有 captureVisibleTab，无法整页 |
| 2026-12-31 | Demo 扩展拆到 `examples/extension/`，库留在 `src/` | 明确交付物是“库 + AI 工具层”，扩展只是参考宿主；宿主通过 `npm run ext:prepare` 同步库到 `vendor/` |

## P11 交付摘要（v0.2 候选）

- DNR 规则式拦截：`page.requestRules()`（block / redirect / modifyHeaders / list / remove / clear）。
- iframe 支持：`FrameManager` + `Frame`（frames / frame / mainFrame / waitForFrame / frameLocator / frame 级 locator / evaluate / snapshot / goto）。
- MCP 桥：`mcp/server.js`（stdio JSON-RPC 2.0）、`mcp/native-host.js`、`src/ai/bridge.js`、`npm run install-mcp`、结束到结束验证脚本。
- 快照无障碍：更完整的 implicit role、name 计算与状态标志（expanded/pressed/selected/progressbar…）。
- 多 tab 编排与并发测试。
- 实验性整页截图（scroll + captureVisibleTab + canvas 拼接）。
- 真实 Chrome 159 验证：扩展自测 14/14；MCP 端到端 `initialize → tools/list → snapshot → fill → click → read_text`。
