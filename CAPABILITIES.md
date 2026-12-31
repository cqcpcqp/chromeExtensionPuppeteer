# CAPABILITIES — 能力矩阵

> 本文件描述无 CDP（`chrome.debugger`）约束下，本库对 Playwright / Puppeteer 常见 API 的支持程度。
> 图例：✅ 支持 · ◐ 降级/近似（行为与官方不同，文档标明） · ⬜ 后续路线 · ❌ 不支持（显式报错）。
> 实现状态以 `src/capabilities.js` 为准；下表在 v0.1 交付时与实际实现对齐。

## 底层手段对照

| 能力 | 本库使用的扩展 API | 备注 |
|---|---|---|
| 执行页面 JS | `chrome.scripting.executeScript({ world: 'MAIN' })` | 函数可序列化；不能传闭包；返回值须可序列化 |
| 打开/关闭/切换 tab | `chrome.tabs` | |
| 等待导航 | `chrome.webNavigation` + `chrome.tabs.onUpdated` | `networkidle` 用 webRequest 计数近似 |
| 网络事件 | `chrome.webRequest`（只读） | 无 body、无 blocking |
| 请求拦截 | `declarativeNetRequest`（后续） | 声明式，非 `page.route()` 语义 |
| Cookie | `chrome.cookies` | |
| 截图 | `chrome.tabs.captureVisibleTab` | 仅可见区域；需窗口在前台；约 2 次/秒 |
| 模拟输入 | 页面内合成事件（native setter + `dispatchEvent`） | `event.isTrusted === false` |
| 控制台/页面错误 | 注入 monitor + 轮询缓冲 | 可能丢失注入前产生的日志 |

## 会话 / Browser

| API | 状态 | 说明 |
|---|---|---|
| `attach()` 连接当前浏览器 | ✅ | 不需要 `debugger` 权限 |
| `pages()` / `newPage()` / `newTab()` | ✅ | 基于 `chrome.tabs` |
| `page.close()` | ✅ | `chrome.tabs.remove` |
| `browser.close()` | ❌ | 不关闭用户浏览器；只断开库内连接 |
| `browser.newContext()` / 隔离 profile | ❌ | 扩展只有一个浏览器 profile；后续可用 tab 分组近似 |
| `browser.version()` | ✅ | `navigator.userAgent` / 扩展信息 |

## Page

| API | 状态 | 说明 |
|---|---|---|
| `goto(url, { waitUntil, timeout })` | ✅ | `load` / `domcontentloaded` / `networkidle`（近似） |
| `reload` / `goBack` / `goForward` | ✅ | |
| `url()` / `title()` / `content()` | ✅ | |
| `evaluate(fn, arg)` | ✅ | 函数形式始终可用 |
| `evaluate(string)` | ◐（可选） | 走 `chrome.userScripts.execute`（Chrome 135+）；需 manifest 声明 `userScripts` 且用户在扩展详情页开启“允许用户脚本”；未开启时抛 `UnsupportedError` 并给出指引；`canEvaluateString()` 可查询可用性 |
| `waitForSelector` / `waitForLoadState` / `waitForTimeout` | ✅ | |
| `locator()` / `$()` / `$$()` | ✅ | |
| `screenshot()` | ◐ | 仅可见区域、需前台 |
| `screenshot({ fullPage: true })` | ◐（实验） | 滚动分块 + `captureVisibleTab` + canvas 拼接；fixed/sticky 会重复、慢（约 2 次/秒）、仅 PNG、需在扩展页面运行（SW 无 canvas） |
| `cookies()` / `addCookies()` / `clearCookies()` | ✅ | |
| `on('close' / 'load' / 'domcontentloaded' / 'console' / 'pageerror' / 'request' / 'response' / 'requestfailed')` | ✅/◐ | 网络事件只读元数据；console 可能丢注入前日志 |
| `setRequestInterception()` / `route()` / `unroute()` | ❌ | 无 CDP Fetch 域；用 `requestRules()` 做**规则级**拦截 |
| `requestRules().block/redirect/modifyHeaders()` | ✅ | DNR 会话规则，按 tab 限定；**声明式**，不是动态回调；Chrome 可修改 header 白名单限制 |
| `pdf()` | ❌ | 扩展 API 无等价能力 |
| `emulateMedia` / 设备模拟 / 地理位置 / 时区 | ❌ | 需 CDP Emulation 域 |
| `dialog` 处理 | ❌/后续 | 无 CDP Page.javascriptDialogOpening；`alert/confirm` 可被页面脚本覆盖但不可靠 |
| 下载 / file chooser | ❌/后续 | 无可靠扩展等价物 |
| `bringToFront` | ✅ | `chrome.tabs.update({active:true})` + `windows.update` |

## Frame / iframe

| API | 状态 | 说明 |
|---|---|---|
| `page.frames()` / `page.frame({frameId|url|name})` / `page.mainFrame()` | ✅ | frame 拓扑来自 `webNavigation`；`name` 为尽力匹配 |
| `frame.locator()/$(...)/waitForSelector()` | ✅ | 通过 `executeScript` 的 `frameIds` 在该 frame 执行 |
| `frame.evaluate()` / `frame.snapshot()` | ✅ | 目标 frame 的 MAIN world |
| `page.waitForFrame({url})` | ✅ | 等待匹配的 frame 出现/更新 |
| `page.frameLocator(selector)` | ◐ | 单独子 frame 可直接解析；多个/嵌套 iframe 按“最后出现的子 frame”近似，建议改用 `frame({url})` |
| `frame.goto()` | ◐ | 通过 frame 内 `location.href` 赋值并等待下一次 commit |
| OOPIF / 跨进程 iframe 独立事件流 | ❌ | 无 CDP Target 级 attach；以 frameId 注入为主 |

## Locator / 元素交互

| API | 状态 | 说明 |
|---|---|---|
| CSS 选择器、`text=`、`role=`、`ref=`、`:has-text()`、`:visible` | ✅ | 由注入 runtime 解析 |
| `click` / `dblclick` / `hover` / `focus` / `scrollIntoViewIfNeeded` | ◐ | 合成事件，`isTrusted=false` |
| `fill` | ◐ | native setter + `input`/`change` 事件，适配受控组件 |
| `type` / `pressSequentially` / `press` | ◐ | 逐字符合成 KeyboardEvent |
| `check` / `uncheck` / `selectOption` | ◐ | 合成事件 |
| `textContent` / `innerText` / `innerHTML` / `getAttribute` / `inputValue` | ✅ | |
| `isVisible` / `isEnabled` / `isChecked` / `count` / `boundingBox` | ✅ | |
| `first` / `last` / `nth` / `waitFor` | ✅ | |
| 拖拽 / 文件上传 | ❌/后续 | 无 CDP `Input.dispatchDragEvent` / `DOM.setFileInputFiles`；后续需另寻扩展 API 方案 |

## 请求 / 响应

| API | 状态 | 说明 |
|---|---|---|
| `request.url()/method()/headers()`、`response.status()/headers()` | ✅ | 来自 webRequest details |
| `response.text()/json()/body()` | ❌ | webRequest 不提供响应体 |
| `request.abort()/continue()/respond()` | ❌ | 无 blocking；用 `requestRules().block()` 等规则替代 |
| `requestfinished` 事件 | ✅ | 由 webRequest onCompleted 映射；无响应体 |

## AI 工具层

| 能力 | 状态 | 说明 |
|---|---|---|
| `page.snapshot()` 语义树 + ref | ✅ | 基于可访问性角色/名称/状态的简化计算 |
| `listTools()` / `callTool()` | ✅ | JSON Schema，对齐 MCP 工具形态 |
| MCP stdio Server | ⬜ 后续（P11） | 需 native messaging 桥，非 v0.1 范围 |

## 明确不做的事

- 不申请 `debugger` 权限；不要求调试端口；不启动独立浏览器。
- 不承诺“隐身/绕过反爬”；合成事件与普通自动化同样可被检测。
- 不实现 Playwright Test Runner / trace / codegen / `expect` 断言库。
- 不支持字符串 `evaluate`（除非未来接入 `chrome.userScripts` 且用户手动开启）。

## 能力表（capability ids）

实现侧以 `src/capabilities.js` 的 id 为准，`npm run check` 会核对文档是否覆盖：

- 网络响应体：`network.responseBody` — ❌ webRequest 不提供响应体
- 请求中止：`network.requestAbort` — ❌ MV3 已移除 webRequest blocking；DNR 仅规则式
