# Navi Proxy (`tools/proxy-launcher`)

基于 Rust **GPUI 0.3** 与 Windows 原生系统托盘构建的通用 **SSH SOCKS5 隧道管理 + 进程级代理应用启动器**，可扩展至任意桌面应用或终端工具。

![Navi Proxy 桌面端界面](../../assets/navi-proxy.png)

## 首次使用

1. 在 Windows x64 上安装 OpenSSH 客户端，确认能在终端中用 `ssh dev-box` 连接你的主机（将 `dev-box` 换成自己的别名）。
2. 启动程序。首次运行会从 `~/.ssh/config` 导入主机，但不会自动连接。若未发现主机，请先新增隧道。
3. 为应用选择隧道并启动。已保存的配置仍按各隧道的自动启动设置执行。

## 功能特性

- **右下角系统托盘 & 后台驻留**：
  - 点击窗口 `×` 或「缩到托盘」隐藏到 Windows 右下角托盘，不中断 SSH 隧道；
  - 托盘图标右下角带实时状态点（绿=在线 / 琥珀=连接中 / 红=异常 / 灰=未连接）；
  - 左键单击托盘图标切换显示/隐藏；右键菜单可直接一键启动应用、启停/重连隧道、打开配置或彻底退出；
  - 单实例保护：程序已在托盘运行时，再次双击 `navi-proxy.exe` 会直接唤出原窗口。
- **多节点 SSH SOCKS5 隧道管理**：
  - 自动读取 `~/.ssh/config` 中的 Host 别名（如 `dev-box`、`gpu-node`）；
  - 后台静默运行 `ssh.exe -N -D 127.0.0.1:<PORT>`（无黑色 `cmd` 窗口），断线自动重连并展示实时日志与 TCP 延迟；
  - 若目标端口已被外部隧道占用，自动检测复用并在原窗口释放后无缝接管。
- **可扩展的进程级代理启动器**：
  - 预置 `Antigravity`，内置 `Cursor`、`VS Code`、`Chrome (代理)`、`Windows Terminal (代理)` 一键模板；
  - 启动应用时若绑定隧道未开启，自动先拉起隧道并等待就绪再启动程序；
  - 仅为拉起的子进程树注入 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` 与参数模板（`{proxy}`、`{host}`、`{port}`），并清除 `ELECTRON_RUN_AS_NODE` 等干扰变量，**不修改 Windows 系统代理**；
  - 针对 Electron 单实例程序（如 `Antigravity.exe`）提供「重启并挂代理」一键操作。

## 配置文件

首次启动会自动生成配置文件（默认路径 `%APPDATA%\navi-proxy\config.toml`；若将 `navi-proxy.toml` 放在 `navi-proxy.exe` 同目录则自动进入便携模式）。支持在界面内直接增删改，也支持点击「打开配置」手动编辑 TOML 后点「重载」。

## 交叉编译（在 Linux 主机构建 Windows `.exe`）

```bash
./build-win.sh          # 编译 release 版本
./build-win.sh debug    # 编译 debug 版本
```
