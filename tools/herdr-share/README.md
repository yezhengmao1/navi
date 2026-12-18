# Herdr Share

把 `herdr-app` 里的**整个 Space 或指定的几个 Agent 会话**分享给同事，无需分发 SSH 密钥。

> 仅向可信同事分享，旁观时选 `view`。可操作模式允许访客以你的权限向终端或 Agent 发送指令，不是权限沙箱。分享链接包含访问凭证；跨网络请使用可信的 HTTPS Relay，避免在日志中记录查询参数。

* **Relay 内置网页协作工作台（`/ui`，零安装、零 TTY 尺寸冲突）**：
  * 同事只需在浏览器点开链接，无需安装 `herdr-app` 或配置 SSH；
  * 原生读取 `Pi` 结构化对话日志，自适应排版渲染 Markdown、表格、可折叠思考过程与工具调用，并支持按个人偏好自由切换 **1 栏 / 2 栏 / 4 宫格**，彻底消除多人 TTY 窗口大小 / Zoom 冲突；
  * 支持实时查看运行中/等待确认的终端屏幕文本（基于 `hc terminal.read`，不 attach PTY、不改窗口尺寸）；
  * 支持直接给 Agent 发送指令（基于 `hc terminal.send`，自动标注 `[昵称]:` 且主持人打字时自动排队不覆盖草稿）。
* **同时完整兼容原版 `herdr-app` 原生终端共享**：
  * 优先使用低延迟二进制 WebSocket，反代/网关不支持 WS 时自动回退纯 HTTP `GET` / `POST` 长轮询；
  * 完美兼容带任意路径前缀的反向代理（如 `https://relay.example.com/proxy/v1/8097`）。
* **严格 Host 侧白名单隔离**：
  * 可勾选要分享的单个或几个会话，未勾选的会话不会列在分享列表中；
  * 支持 3 档权限：`control`（推荐，操控且防 `Ctrl+C`/`Ctrl+D`/`Ctrl+Z` 退回 bash）、`view`（纯只读观摩）、`full`（完全操控）；
  * 随时在 `herdr-app` 弹窗中查看在线访客（含 `(Web)` 访客）、单人踢出或一键停止分享。

---

## 1. 启动 Relay 服务器（远端 Linux 或本机均可）

Relay 是纯内存无状态中转 + 内嵌网页工作台（`/ui`），不含任何 SSH key，单个静态二进制零依赖：

```bash
# 部署到远端 Linux 服务器（兼容带路径前缀的反代，如 https://relay.example.com/proxy/v1/8097）
./dist/herdr-share-linux-amd64 relay --listen 127.0.0.1:8097 --max-wait 8

# 或本机直接运行（也可在 herdr-app Mod 弹窗中点「启动本机 Relay」）
./dist/herdr-share-linux-amd64 relay --listen 127.0.0.1:17890

# 可选加 --secret your-relay-secret 防止陌生人创建分享
```

---

## 2. 安装到你的 `herdr-app`（仅分享方需要；同事用浏览器零安装）

从 [GitHub Releases](https://github.com/yezhengmao1/navi/releases) 下载 `herdr-share-bundle-v0.3.3.zip`，完整解压，进入 `herdr-share` 目录。先安装 `herdr-app` 和原版 `hc`，找不到 `hc` 时用 `HERDR_REAL_HC` 指定其绝对路径。单独下载的二进制不含 JS 插件。

```powershell
# Windows x64
.\scripts\install-colleague.ps1
# 或直接运行
.\dist\herdr-share-windows-amd64.exe install-mux --mod-src .\mod\herdr-share
```

```bash
# macOS / Linux（自动选择 amd64 或 arm64）
bash scripts/install-colleague.sh
```

首次安装完成后**关闭并重开一次 `herdr-app`** 生效。快捷键已占用时不会覆盖。卸载时给对应平台的程序传入 `uninstall-mux`（例如 Windows：`.\dist\herdr-share-windows-amd64.exe uninstall-mux`），然后重启。它会恢复本次安装前的 `core`，仅移除安装时新增且未被修改的快捷键，保留插件文件与用户配置。旧版未备份的自定义路径需手动恢复。

---

## 3. 在 `herdr-app` 中一键分享给同事

在 `herdr-app` 里按 **`Ctrl+Shift+S`**（macOS 为 `Cmd+Shift+S`），打开 **`Herdr Share`** 弹窗：

### 分享方（你）
1. 确认 **Relay 服务器地址**（已记住上次使用的地址，例如 `https://relay.example.com/proxy/v1/8097`）；
2. 选择要分享的 **Space**（如 `操作 @ dev-box`），并在下方**勾选要暴露的具体会话**（默认全选，也可只勾 1~N 个会话）；
3. 选择权限（默认 **操控 (推荐)** 或 **只读观摩**）；
4. 点 **「开始分享」** → **网页操作链接**（`https://.../ui?share=...&token=...`）自动复制到剪贴板！直接发给同事即可；
5. 随时在下方「正在分享」列表中一键复制网页链接 / Herdr 码、查看在线同事、单人踢出 `×` 或 **「停止」**。

### 接收方（同事）
* **方式 A（推荐，零安装）**：直接用浏览器打开你发的网页链接，无需装软件、无 TTY 尺寸冲突、可自选 1 栏 / 2 栏 / 4 宫格！
* **方式 B（原生 `herdr-app` 终端）**：同事也执行一次 `install-mux`，按 `Ctrl+Shift+S` 切到「加入他人分享」粘贴 `herdr-share://...` 邀请码即可。

---

## 4. 命令行用法（同样支持）

下面以 Windows 为例，在解压目录中运行。

```powershell
# 分享整个 Space
.\dist\herdr-share-windows-amd64.exe host-start --relay https://relay.example.com/proxy/v1/8097 --machine dev-box --space 操作 --mode control

# 仅分享 Space 里的指定 2 个会话
.\dist\herdr-share-windows-amd64.exe host-start --relay https://relay.example.com/proxy/v1/8097 --machine dev-box --space 操作 --terminals t3,t8 --mode control

# 查看状态 / 停止分享 / 踢出某位访客
.\dist\herdr-share-windows-amd64.exe status --json
.\dist\herdr-share-windows-amd64.exe host-stop --share-id s_xxxx
.\dist\herdr-share-windows-amd64.exe host-stop --share-id s_xxxx --guest-id w_yyyy
```

## 5. 从源码构建

在仓库的 `tools/herdr-share` 目录执行，需要 Go 1.24+。`./build.sh host` 仅编译本机版本，`./build.sh all` 交叉编译五个平台。运行 `./build.sh bundle`（需要 Python 3）或 Windows 上的 `.\scripts\build-bundle.ps1` 可生成包含插件和安装脚本的 ZIP。构建不会安装或替换本机的 Herdr 配置。
