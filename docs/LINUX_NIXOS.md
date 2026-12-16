# 🐧 Linux / NixOS（niri）使用指南

基米奈桌宠在保留全部核心功能与 Windows 行为不变的基础上，现已支持 **通用 Linux** 与 **NixOS Flake**，并针对 **niri** Wayland 合成器做了深度适配。

---

## 一、快速启动

### 1. NixOS（Flake，推荐）

直接体验运行：

```bash
nix run github:Sz-Tirami/Kiminet-Pet
```

或在本地仓库根目录构建与运行：

```bash
nix build
./result/bin/kiminet-pet
```

本地开发 / 跑单测：

```bash
nix develop
cd hakimi-pet
node --test test/unit/*.test.js
```

也可以添加到你的系统 / Home Manager Flake `inputs` 中：

```nix
{
  inputs.kiminet-pet.url = "github:Sz-Tirami/Kiminet-Pet";
  # 在 environment.systemPackages 或 home.packages 中加入：
  # inputs.kiminet-pet.packages.${pkgs.stdenv.hostPlatform.system}.default
}
```

### 2. 通用 Linux（源码运行）

需要 Node.js 18+，然后：

```bash
cd hakimi-pet
npm install
./scripts/start-linux.sh
```

> 所有个人数据默认保存到 `${XDG_DATA_HOME:-~/.local/share}/kiminet-pet`（可通过 `HAKIMI_PET_DATA_DIR` 覆盖）；在可写的本地开发目录且未设置环境变量时也兼容直接写本地路径。

---

## 二、niri 推荐配置（`~/.config/niri/config.kdl`）

niri 是滚动平铺合成器，建议加上如下 `window-rule`，让桌宠与聊天小窗自动悬浮、无系统边框并固定到右下角：

```kdl
window-rule {
    match app-id=r#"^kiminet-pet$"# title=r#"^(Hakimi 桌宠|基米奈)$"#

    open-floating true
    open-focused false
    default-floating-position x=24 y=24 relative-to="bottom-right"

    // 去掉平铺/聚焦外框与系统阴影，保持透明立绘干净
    focus-ring { off; }
    border { off; }
    shadow { off; }

    // 可选：让桌宠在截屏/录屏时自动隐身（由 niri 合成器直接排除）
    // block-out-from "screen-capture"
}

binds {
    // 一键切换桌宠「鼠标穿透模式」（需要点穿看底下文字时很有用）
    Mod+Shift+P { spawn "pkill" "-USR1" "-f" "--" "--class=kiminet-pet"; }
    // 一键优雅退出桌宠（先保存状态再退出）
    Mod+Shift+Q { spawn "pkill" "-TERM" "-f" "--" "--class=kiminet-pet"; }
}
```

> 拖动窗口：在 niri / Wayland 下，按住 `Mod + 鼠标左键` 可自由拖动悬浮窗口位置。

---

## 三、Linux / niri 能力说明与已知差异

| 功能 | Windows | Linux / NixOS (niri) |
| :--- | :--- | :--- |
| **透明悬浮窗 & 鼠标穿透** | 支持像素级透明自动穿透 | 实测 Wayland 下 Electron `setShape` 与 `forward: true` 不支持局部透明热区穿透；因此 Linux Wayland 下采用**紧凑窗口**，并在托盘菜单提供「**鼠标穿透模式**」开关（也可发送 `SIGUSR1` 快捷键一键切换） |
| **防摸鱼前台窗口探针** | `desktopCapturer` | niri 下自动通过 `$NIRI_SOCKET`（纯 Node Unix Socket，零外部进程、零弹窗）读取 `FocusedWindow`（含 `app_id` 与 `title`）；其他环境自动回退 `desktopCapturer` |
| **看屏幕识图截屏** | 0.1 秒隐身窗口 + `desktopCapturer` | **Linux 暂不支持截图时自动隐藏桌宠窗口**；niri 会话下通过 `$NIRI_SOCKET` 调用原生 `ScreenshotScreen` 实现零弹窗全屏抓取，用完即删临时 PNG；其他环境回退 `desktopCapturer`。若希望截屏不拍到桌宠，可在 niri 中配置 `block-out-from "screen-capture"` |
| **全局退出快捷键** | `Ctrl+Shift+Q` 全局生效 | Wayland 协议限制普通应用无法后台抢占全局快捷键；仅窗口聚焦时可用 `Ctrl+Shift+Q`，日常推荐通过**托盘菜单「安全退出」**或上文 niri `SIGTERM` 快捷键退出 |
| **学习专属文件夹沙箱** | 拦截盘符根与 Windows 系统目录 | 额外拦截 `/`、`/etc`、`/usr`、`/nix`、`/var`、`/proc`、`/sys`、`/dev`、`/boot`、`/root` 等系统目录 |
