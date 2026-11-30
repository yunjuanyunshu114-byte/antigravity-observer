# Gemini 猫娘观察台 · macOS 无损原生版（`GeminiNekoObserver.app`）

## 为什么 macOS 版不修改 `app.asar`？

macOS 版 `/Applications/Antigravity.app` 在 `Info.plist` 中启用了 `ElectronAsarIntegrity` 与 Apple Silicon 代码签名校验，直接改写 `Resources/app.asar` 会导致校验失败或无法启动。

因此 macOS 版采用 **100% 无损外置浮层架构**：
- **完全不修改 `Antigravity.app`**，自动更新、公证签名与权限不受任何影响；
- **完整复用上游核心逻辑**：直接加载原仓库 [`hud/main_bridge.js`](../hud/main_bridge.js)、[`hud/preload_hud.js`](../hud/preload_hud.js) 与 [`sidecars/neko-cockpit/server.cjs`](../sidecars/neko-cockpit/server.cjs)，7 套皮肤（35 帧 WebP）、8 个音效、三段式思考气泡、每轮额度播报、审查确认提醒、上下文观察窗、18 周每日 Token 热力图、自定义形象/音效/台词全部可用；
- **零系统授权**：仅通过 `CGWindowListCopyWindowInfo` 读取 Antigravity 主窗口位置与大小（不读标题或屏幕内容），无需辅助功能或录屏权限；
- **精确点击穿透 + 原生交互**：猫娘、气泡、卡片与弹窗以外的所有空白区域 100% 穿透到底层应用；支持 `NSOpenPanel` 原生选图/选音频、`⌘C / ⌘V / ⌘A` 与中文输入法输入；
- **三种显示模式**（顶部菜单栏 **🐱 → 显示模式** 随时切换）：
  1. **智能跟随（默认）**：Antigravity 正常显示时紧贴其窗口；最小化（`⌘M`）、隐藏（`⌘H`）或退出后自动停靠桌面右下角，还原时无缝贴回窗口；
  2. **仅限 Antigravity 窗口**：严格跟随窗口并随其他应用切到前台自动退后，最小化时隐藏；
  3. **始终常驻桌面（跨桌面）**：全桌面悬浮置顶；
- **多插件兼容**：使用独立非激活浮动面板（`NSPanel`）与层级隔离，可与开机动画等其他浮层插件共存不闪烁。

---

## 环境要求

- **macOS 13+**（默认打包为 `arm64 + x86_64` Universal Binary，Apple Silicon 与 Intel 均适用）
- **Node.js 18+**（`node -v`）
- **Xcode 命令行工具**（首次若未安装可运行 `xcode-select --install`）

---

## 安装 / 更新 / 卸载

```bash
# 安装或更新（部署 Sidecar + 编译通用包到 ~/Applications/GeminiNekoObserver.app + 配置登录自启）
zsh macos/install.sh

# 仅编译本地测试包（默认通用二进制，加 --native 只编当前架构）
zsh macos/build.sh

# 卸载浮层与登录自启（保留个人配置与 Sidecar）
zsh macos/uninstall.sh

# 彻底卸载（含 ~/.gemini/config/plugins/gemini-neko-cockpit 个人配置与 Sidecar）
zsh macos/uninstall.sh --all
```

也可直接点击顶部菜单栏 **🐱 → 卸载 Gemini 猫娘观察台…** 完成卸载。日志位于 `~/Library/Logs/GeminiNekoObserver.log`。
