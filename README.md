# chrome-pw

**不依赖 Chrome DevTools Protocol（`chrome.debugger`）的 Playwright 兼容子集库，运行在 Chrome 扩展里，并自带一层面向 AI Agent 的工具接口。**

[![tests](https://img.shields.io/badge/tests-168%20passing-brightgreen)](#测试)
[![real chrome](https://img.shields.io/badge/real%20Chrome%20159-14%2F14%20selftest-brightgreen)](#真实-browser-smoke-测试)
[![no debugger](https://img.shields.io/badge/chrome.debugger-not%20used-blue)](#为什么不用-cdp)

---

## 这是什么

`chrome-pw` 是一个可以直接 `import` 的小库（无 Node 依赖、无打包器要求），用在 Chrome MV3 扩展的 service worker、side panel 或任意扩展页面里：

```js
import { attach } from './src/index.js';

const browser = await attach();
const page = await browser.newPage('https://example.com');
await page.locator('input[name="q"]').fill('chrome-pw');
await page.locator('button[type="submit"]').click();
console.log(await page.locator('#result').innerText());
```

它用**扩展 API**实现 Playwright 的 Page / Locator 常用能力：

| 能力 | 底层手段 |
|---|---|
| 执行页面 JS | `chrome.scripting.executeScript({ world: 'MAIN' })` |
| 标签页 | `chrome.tabs` |
| 等待导航 | `chrome.webNavigation` + webRequest 在途计数 |
| 网络事件 | `chrome.webRequest`（**只读元数据**） |
| Cookie | `chrome.cookies` |
| 截图 | `chrome.tabs.captureVisibleTab` |

**它不申请 `chrome.debugger` 权限，不启动调试端口，不调起独立浏览器，也不注入任何 CDP。**

## 为什么不用 CDP

官方已经做了 CDP 路线（Puppeteer 的 `ExtensionTransport`、Playwright 官方的 Extension / MCP Bridge），`playwright-crx`、BrowserMCP、mcp-chrome 等扩展形态的工具底层也都是 `chrome.debugger`。这个库要占的是另一个位置：

**无 CDP 路线最大的优势：**

1. **没有“正在调试此浏览器”提示条**，不会和 DevTools 抢占标签页（已开 F12 的 tab 无法 attach），也不受密码管理器等扩展的 debugger 冲突影响。
2. **零调试器生命周期**：不用 attach/detach、不用处理会话残留、不用重启浏览器。
3. **直接复用你日常 Chrome 的登录态和已安装扩展**，装好扩展即可用。
4. **权限更轻**：不需要 `debugger` 这种可以读取所有站点数据的重权限。
5. **可作为库被复用**：扩展、side panel，或未来的本地 MCP 桥（native messaging）都可以把它当执行层。

**它不是：**

- ❌ **不是隐身 / 反检测工具。** 合成点击的 `isTrusted === false`，站点依然可以通过各种信号识别自动化；不要用它做绕过风控的承诺。
- ❌ **不是 CDP 的等价替代。** 拿不到可信输入、响应体、动态请求拦截、主世界闭包、精确生命周期、PDF、设备模拟。
- ❌ **不是完整 Playwright。** 不实现 Test Runner、`expect`、trace、codegen、多隔离 BrowserContext。

能力边界的完整清单：[CAPABILITIES.md](./CAPABILITIES.md)。项目目标与路线：[TARGET.md](./TARGET.md)、[ROADMAP.md](./ROADMAP.md)。

## 安装与加载

```bash
# 克隆后即可直接加载为 unpacked 扩展（无需构建）
# 1. 打开 chrome://extensions → 开启“开发者模式” → “加载已解压的扩展程序”
# 2. 选择本仓库根目录
# 3. 点击扩展图标打开 side panel 操作台
```

自测页需要通过本地 HTTP 提供（扩展页面 `chrome-extension://` 不允许被脚本注入）：

```bash
npm install          # 仅测试需要（jsdom、puppeteer-core）
npm run serve        # http://127.0.0.1:8899/ui/selftest.html
```

在 side panel 的「自测」页点“运行自测”，会用真实 Chrome 走一遍核心链路。

## 使用方式

### 1. 作为库

```js
import { Browser, attach, chromium } from './src/index.js';
import { listTools, callTool, createToolContext } from './src/ai/tools.js';

const browser = await attach();          // 或 Browser.attach()
const [page] = await browser.pages();
await page.goto('https://example.test/', { waitUntil: 'load' });

// Playwright 风格
await page.locator('text=登录').click();
await page.locator('role=textbox[name="用户名"]').fill('ada');
await page.locator('#agree').check();
await page.locator('#pick').selectOption('b');
console.log(await page.locator('#result').textContent());
const snap = await page.snapshot();      // AI 友好的语义快照

await browser.disconnect();
```

### 2. 作为 AI Agent 的工具层

工具定义遵循 MCP 的 `{ name, description, inputSchema }` 形状，返回 MCP 风格的 `{ content, isError }`，后续可机械地包成 MCP stdio server（见 ROADMAP P11）。

```js
const ctx = createToolContext({ page, browser });

const { content } = await ctx.callTool('snapshot', {});
// url: https://example.test/
// title: Todo App
// - heading "Todos" [ref=e1] [level=1]
// - textbox "What needs to be done?" [ref=e2]
// - button "Add" [ref=e3]
// - text: Buy milk

await ctx.callTool('fill', { ref: 'e2', text: 'Buy milk' });
await ctx.callTool('click', { ref: 'e3' });
await ctx.callTool('snapshot', {});   // 重新取快照，ref 会重新分配
```

可用工具：`snapshot`、`navigate`、`click`、`fill`、`type`、`press`、`select`、`wait`、`wait_for_text`、`read_text`、`evaluate`、`screenshot`、`tabs`、`history`、`get_url`。

**给 AI 的几个约定：**

- 先 `snapshot` 拿 ref，再 `click/fill/...`；动作后（尤其导航、DOM 变化后）重新 `snapshot`。
- ref 是**当次快照**的临时句柄，导航或新快照后会重新分配；失效时工具返回 `ERROR[NOT_ACTIONABLE]`，不会挂起。
- 点击/输入是**合成事件**（`isTrusted=false`）。遇到拒绝合成事件的站点，应在结果里说明，而不是盲目重试。
- `evaluate` 只接受**函数表达式**（如 `() => document.title`），不支持字符串 `eval`。

## API 速览

### Browser

| 方法 | 说明 |
|---|---|
| `attach(options?)` / `Browser.attach()` | 连接当前浏览器（幂等，按 `chrome` 对象缓存） |
| `pages()` | 返回所有 tab 对应的 `Page` |
| `newPage(url?, {active?})` / `newTab()` | 新建标签页并返回 Page |
| `disconnect()` | 停止路由事件、丢弃 Page 包装；**不关闭用户浏览器** |
| `close()` | ❌ 抛 `UnsupportedError`（不关闭用户浏览器） |
| `newContext()` | ❌ 抛 `UnsupportedError`（扩展只有一个 profile） |

### Page

| 方法 | 状态 | 备注 |
|---|---|---|
| `goto(url, {waitUntil, timeout})` | ✅ | `load`/`domcontentloaded`/`networkidle`（近似）/`commit` |
| `reload` / `goBack` / `goForward` | ✅ | 无历史记录时按“无导航”处理，不会挂起 |
| `url()` / `title()` / `content()` | ✅ | |
| `evaluate(fn, ...args)` | ✅ | 仅函数形式；字符串形式抛 `UnsupportedError` |
| `locator(selector)` | ✅ | 见下 |
| `$(sel)` / `$$(sel)` | ✅ | 返回轻量 ElementHandle |
| `waitForSelector` / `waitForLoadState` | ✅ | |
| `snapshot({maxElements})` | ✅ | 语义树 + ref |
| `cookies()` / `addCookies()` / `clearCookies()` | ✅ | `chrome.cookies` |
| `screenshot()` | ◐ | 仅可见区域；需前台；约 2 次/秒 |
| `screenshot({fullPage:true})` | ◐（实验） | 滚动分块 + canvas 拼接；fixed/sticky 重复、慢、PNG only、需扩展页面 |
| `on('console' / 'pageerror')` | ◐ | 监控注入 + 轮询，可能丢注入前的日志 |
| `on('request' / 'response' / 'requestfinished' / 'requestfailed')` | ✅ | 只读元数据；`response.text()` 等抛 `UnsupportedError` |
| `on('close')` | ✅ | |
| `setRequestInterception` / `route` / `pdf` | ❌ | 抛 `UnsupportedError` |

### Locator

选择器：CSS、`text=...`、`role=button[name="..."]`、`ref=e5`，以及 `:has-text("...")`、`:visible` 后缀；支持 `first()` / `last()` / `nth(i)` / `filter({hasText})` / `locator()` 链式。

动作：`click`、`dblclick`、`hover`、`focus`、`scrollIntoViewIfNeeded`、`fill`、`type` / `pressSequentially`、`press`、`check`、`uncheck`、`selectOption`。

读取：`textContent`、`innerText`、`innerHTML`、`inputValue`、`getAttribute`、`isVisible`、`isEnabled`、`isChecked`、`count`、`boundingBox`、`waitFor`、`elementHandle`。

动作带自动等待：元素出现 → 可见 → 可用 → 位置稳定（连续两次探测 boundingBox 一致），超时抛 `ActionabilityError`/`TimeoutError`，不会静默失败。

### 事件与错误

- `EventEmitter`：`on` / `once` / `off` / `emit` / `waitFor`，多参数、`once` 只触发一次、监听器异常隔离。
- 错误带稳定 `code`：`TIMEOUT`、`UNSUPPORTED`、`STALE_REF`、`TARGET_CLOSED`、`NOT_ACTIONABLE`。
- 事件系统与错误类型见 [src/events.js](./src/events.js)、[src/errors.js](./src/errors.js)。

## 目录结构

```
src/
  index.js            公共入口（attach / chromium / 导出）
  browser.js          Browser：attach、pages、newPage、事件路由
  page.js             Page：导航、求值、快照、cookies、截图、事件
  locator.js          Locator / ElementHandle：自动等待 + 动作 + 读取
  executor.js         唯一接触 chrome.scripting 的执行层
  injected/runtime.js 自包含页面侧 runtime（查询/交互/快照/监视）
  network.js          webRequest 跟踪 + networkidle 近似
  network-models.js   HTTPRequest / HTTPResponse 元数据包装
  events.js           事件系统
  errors.js           错误类型
  capabilities.js     能力注册表（supported/degraded/planned/unsupported）
  ai/tools.js         AI 工具层（listTools / callTool / createToolContext）
ui/
  panel.html/css/js   side panel 操作台（API 操作台 / AI 工具 / 自测 / 日志）
  selftest.html       自测页（通过 HTTP 访问）
background.js         MV3 service worker（仅负责打开 side panel）
manifest.json         MV3，无 debugger 权限
scripts/
  check-capabilities.js  校验 CAPABILITIES.md 与能力注册表一致
  smoke-real-chrome.mjs  真实 Chrome 自测（可选）
tests/                Node 内置测试 + jsdom + fake chrome
```

## 能力矩阵

完整矩阵见 [CAPABILITIES.md](./CAPABILITIES.md)；`npm run check` 会校验文档与 [src/capabilities.js](./src/capabilities.js) 一致。

## 测试

```bash
npm test        # 168 个单元/集成测试（Node test runner + jsdom + fake chrome）
npm run check   # 能力表与文档一致性
```

真实浏览器 smoke 测试（可选，需要 Chrome for Testing；正式版 Chrome 已禁用 `--load-extension`）：

```bash
npx @puppeteer/browsers install chrome@stable --path /tmp/cft
npm run serve &   # 提供自测页
CHROME_PATH="/tmp/cft/chrome/mac_arm-*/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
  node scripts/smoke-real-chrome.mjs
```

在 Chrome 159 上实测：**14/14**（title/content/fill/check/selectOption/click+textContent/text=/role=/pageerror 事件/snapshot+ref/AI ref 填写/screenshot/evaluate/UnsupportedError）。

## 已知限制（请务必阅读）

- **合成输入**：`isTrusted === false`；部分站点/框架会拒绝。React/Vue 受控输入通过 native setter + `input` 事件适配，多数能工作。
- **仅可见区截图**：非整页，需窗口前台，约 2 次/秒。
- **无响应体**：`webRequest` 只给元数据；DNR 规则拦截在后续路线图（P11）。
- **无动态请求拦截**：`page.route()` / `setRequestInterception()` 不支持。
- **网络事件只读**：`request.abort/continue/respond` 抛 `UnsupportedError`。
- **页面主世界限制**：注入脚本是无闭包的序列化函数；只能传可序列化参数；返回值必须可序列化。
- **iframe**：runtime 支持 `frameId`（Executor），但目前 `Page` 尚未暴露完整的 frame API（后续）。
- **`evaluate(string)` 不支持**：MV3 禁止 `unsafe-eval`。
- **扩展页面不能被注入**：`chrome-extension://` 页面、`chrome://` 页面、Web Store 页面不可操作；自测页因此走 HTTP。
- **Service worker 生命周期**：库不会在 SW 里常驻；在 side panel / 扩展页面运行是推荐用法。

## 从旧原型迁移

原仓库是一个 2019–2020 年的“照抄 Puppeteer 接口”的非 CDP 原型（MV2 + RequireJS + `chrome.tabs.executeScript` + `webRequest`），存在 MV2 早已停用、`debugger` 权限从未使用、多个语法错误和空壳 API 等问题。本次改动保留仓库与方向，废弃旧实现，重写为当前 MV3 + 原生 ES Module 结构（历史保留在 git 中，旧代码可从 `0c8f6b4` 查看）。

## License

MIT
