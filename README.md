# LA Timezone Guard

A lightweight Chrome Manifest V3 extension that enforces `America/Los_Angeles` consistently across web pages, iframes (including cross-origin, `srcdoc`, and `about:blank`), and background threads (**Classic Worker**, **Module Worker**, **SharedWorker**, and **Service Worker**) while preserving real UTC timestamps and automatic DST transitions — without changing your OS system timezone.

一款轻量级 Chrome MV3 扩展，在不修改操作系统时区的前提下，让网页从首段脚本（`t=0ms`）、跨源 iframe 到四类独立后台线程（Classic Worker、Module Worker、SharedWorker、Service Worker）统一使用 `America/Los_Angeles`，保持真实 UTC 时间戳与自动夏令时切换。

---

## Why This Exists / 解决什么问题

- **Windows Chrome 限制**：与 Linux/macOS 不同，Windows 版 Chromium 不读取 `TZ` 环境变量，而是直接读取系统时区。
- **普通 JS 扩展的盲区**：仅靠内容脚本覆写 `Date` / `Intl` 无法覆盖 Chrome MV3 下的独立 URL Worker、Module Worker、SharedWorker 与 Service Worker（Chrome 没有 Firefox 的 `webRequest.filterResponseData`），且常在页面加载前 0–50ms 存在异步配置窗口期泄露。
- **旧式 UTC 日期字符串兼容**：部分常见扩展在处理偏移位于年份前的旧式字符串（例如 `Mon Dec 28 00:04:56 +0000 2026`）时会出现 15–16 小时偏差，本扩展同时提供全局规范化保护。

---

## Architecture / 实现原理

1. **CDP Engine Layer (`background.js`)**：
   - 使用 `chrome.debugger`（协议 `1.3`）向 HTTP/HTTPS 标签页发送 `Emulation.setTimezoneOverride({ timezoneId: "America/Los_Angeles" })`；
   - 开启无 `iframe` 过滤的 `Target.setAutoAttach({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })`，覆盖跨源 iframe、Dedicated Worker、SharedWorker 与 Service Worker，同时避免 `waitForDebuggerOnStart: true` 在 Service Worker 生命周期及页面刷新时造成的死锁卡顿；
   - 对同源已存在的独立 `shared_worker` / `service_worker` 目标做补充扫描覆写。
2. **Synchronous `t = 0 ms` Main-World Guard (`main-guard.js` + `content-ping.js`)**：
   - `main-guard.js` 以 `world: "MAIN"`、`run_at: "document_start"`、`all_frames: true`、`match_about_blank: true`、`match_origin_as_fallback: true` 注入；
   - 在新标签页冷启动、CDP 尚未落地的几十毫秒窗口期内，同步覆写 `Date`、`Intl.DateTimeFormat`、`Temporal.Now`、`about:blank` iframe，并协调冷启动瞬间创建的 `Worker` / `SharedWorker`（通过原生 `MessageChannel` 桥接等待引擎就绪，不破坏跨标签共享与严格 CSP）/ `navigator.serviceWorker.register()`；
   - 一旦检测到原生引擎时区已切换为 `America/Los_Angeles`，自动透明放行，避免双重偏移；
   - 全局规范化偏移位于年份前的 RFC2822 / 旧式 UTC 日期字符串。

---

## Permissions / 所需权限说明

- `debugger`：通过 Chrome DevTools Protocol 在 V8/ICU 引擎层设置时区覆写，覆盖所有后台线程与跨源子帧。
- `webNavigation`、`tabs`：尽早监听新标签页与导航提交事件，缩短冷启动窗口。
- `<all_urls>`：在所有 HTTP/HTTPS 页面与子帧中应用一致时区。

所有逻辑均在本地浏览器内运行，**无任何网络请求、遥测或数据上报**。

---

## Installation / 安装步骤

1. 解压本压缩包到任意固定目录（请勿删除该目录）。
2. 打开 Chrome，地址栏访问 `chrome://extensions/`，开启右上角 **开发者模式（Developer mode）**。
3. 点击左上角 **加载已解压的扩展程序（Load unpacked）**，选择解压后的 `LA-Timezone-Guard` 目录。
4. 打开任意 HTTP/HTTPS 网页，工具栏图标显示绿色 `LA` 角标即表示引擎层覆写已生效。

> **共存提示**：如果同时安装了其他提供“引擎级调试时区覆写”的扩展（如 GeoSpoof 的 *Engine-level Spoofing*），请保持另一扩展的调试模式关闭，避免争抢同一标签页的 `chrome.debugger`（其定位、WebRTC 等其他功能可照常使用）。

---

## Optional: Hide Chrome's Debugging Infobar / 可选：隐藏顶部调试提示栏

由于 Chrome 安全策略，扩展使用 `chrome.debugger` 时会在窗口顶部显示 *“LA Timezone Guard started debugging this browser”* 提示栏。**请勿点击提示栏上的“取消”**（点击取消会断开引擎层，退回纯 JS 兜底）。

如需隐藏提示栏，可使用 Chrome 官方启动参数 `--silent-debugger-extension-api`：

- **方式 A（快捷脚本）**：先在 Chrome 地址栏输入 `chrome://quit` 彻底退出所有 Chrome 进程，再双击本目录中的 `Launch-Chrome-Silent-Debugger.cmd` 启动。
- **方式 B（修改常用快捷方式）**：右键桌面或任务栏的 Chrome 快捷方式 →「属性」→ 在「目标(T)」末尾加一个空格后追加 `--silent-debugger-extension-api` 并保存，完全退出 Chrome 后重新打开即可。

---

## Known Limitations / 已知边界

- 点击顶部调试提示栏「取消」后，当前标签页会退回纯 JS 兜底层，此时 **Service Worker、SharedWorker 及严格 CSP 禁止 `blob:` 的站点 Worker** 将无法保持覆写；点击扩展图标可重新附着。
- 没有任何对应网页标签页打开时，由后台推送（Web Push / Background Sync）独立唤醒的 Service Worker，在被扫描附着前可能短暂读到系统时区。
- 浏览器内置特权页（`chrome://`、`chrome-extension://`、Chrome Web Store 等）受浏览器安全边界限制，无法注入或附着。

---

## Customizing the Timezone / 自定义目标时区

如需改成其他 IANA 时区（如 `America/New_York`、`Asia/Tokyo`、`UTC`），只需将 `background.js` 和 `main-guard.js` 顶部的 `TARGET_TZ = "America/Los_Angeles"` 替换为目标 IANA 时区 ID，并在 `chrome://extensions/` 点击刷新扩展即可。

---

## Uninstall & Rollback / 卸载与回退

在 `chrome://extensions/` 关闭或移除 **LA Timezone Guard** 即可完全回退；如修改过快捷方式参数，删去 `--silent-debugger-extension-api` 即可恢复原状。

## License

MIT License — see [LICENSE](./LICENSE).
