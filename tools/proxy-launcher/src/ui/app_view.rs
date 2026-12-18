use crate::config::{
    APP_PRESETS, AppConfig, AppPreset, AppProfile, TunnelConfig, TunnelMode, discover_ssh_hosts,
    format_args_line, parse_args_line, unique_id,
};
use crate::launcher;
use crate::theme::{self, c, ca};
use crate::tray::{TrayCommand, TrayController, TrayEventRaw, win32};
use crate::tunnel::{LogEntry, LogLevel, TunnelEvent, TunnelManager, TunnelStatus};
use crate::ui::icons::{detect_app_icon, icon_image};
use crate::ui::text_input::TextInput;
use async_channel::{Receiver, Sender};
use gpui::prelude::*;
use gpui::*;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MAX_LOGS: usize = 300;

#[derive(Debug, Clone)]
struct ToastMessage {
    is_error: bool,
    text: String,
}

struct TunnelForm {
    editing_id: Option<String>,
    mode: TunnelMode,
    name: Entity<TextInput>,
    ssh_host: Entity<TextInput>,
    port: Entity<TextInput>,
    remote_host: Entity<TextInput>,
    remote_port: Entity<TextInput>,
    url_path: Entity<TextInput>,
    auto_start: bool,
    discovered_hosts: Vec<String>,
}

struct AppForm {
    editing_id: Option<String>,
    name: Entity<TextInput>,
    executable: Entity<TextInput>,
    args: Entity<TextInput>,
    unset_env: Entity<TextInput>,
    single_instance: Entity<TextInput>,
    tunnel_id: String,
    inject_proxy_env: bool,
}

pub struct NaviProxyView {
    config: AppConfig,
    config_path: PathBuf,
    manager: Arc<TunnelManager>,
    statuses: HashMap<String, TunnelStatus>,
    logs: VecDeque<LogEntry>,
    selected_tunnel_id: Option<String>,
    logs_expanded: bool,
    toast: Option<ToastMessage>,
    launching_app_id: Option<String>,
    tunnel_form: Option<TunnelForm>,
    app_form: Option<AppForm>,
    hwnd_raw: isize,
    allow_quit: Arc<AtomicBool>,
    tray: Option<TrayController>,
    tunnel_tx: Sender<TunnelEvent>,
    tunnels_scroll: ScrollHandle,
    apps_scroll: ScrollHandle,
    logs_scroll: ScrollHandle,
}

impl NaviProxyView {
    pub fn new(
        hwnd_raw: isize,
        allow_quit: Arc<AtomicBool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let (config, config_path, load_warn) = AppConfig::load_or_create();
        let (tunnel_tx, tunnel_rx): (Sender<TunnelEvent>, Receiver<TunnelEvent>) =
            async_channel::unbounded();
        let (tray_tx, tray_rx): (Sender<TrayEventRaw>, Receiver<TrayEventRaw>) =
            async_channel::unbounded();

        let manager = Arc::new(TunnelManager::new(
            tunnel_tx.clone(),
            config.settings.reconnect_delay_secs,
        ));

        let mut statuses = HashMap::new();
        for t in &config.tunnels {
            statuses.insert(t.id.clone(), TunnelStatus::Stopped);
        }

        let tray = match TrayController::init(&config, &statuses, tray_tx) {
            Ok(t) => Some(t),
            Err(err) => {
                eprintln!("Tray init warning: {err}");
                None
            }
        };

        let selected_tunnel_id = config.tunnels.first().map(|t| t.id.clone());

        for t in &config.tunnels {
            if t.auto_start {
                manager.start_tunnel(t.clone());
            }
        }

        cx.spawn(async move |this, cx| {
            while let Ok(ev) = tunnel_rx.recv().await {
                let ok = this.update(cx, |view, cx| {
                    view.handle_tunnel_event(ev, cx);
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();

        cx.spawn(async move |this, cx| {
            while let Ok(raw) = tray_rx.recv().await {
                let ok = this.update(cx, |view, cx| {
                    if let Some(cmd) = view.tray.as_ref().and_then(|t| t.resolve_event(raw)) {
                        view.handle_tray_command(cmd, cx);
                    }
                });
                if ok.is_err() {
                    break;
                }
            }
        })
        .detach();

        if config.settings.start_minimized {
            win32::hide_window(hwnd_raw);
        }

        let _ = window;
        let toast = load_warn.map(|text| ToastMessage {
            is_error: true,
            text,
        });

        Self {
            config,
            config_path,
            manager,
            statuses,
            logs: VecDeque::with_capacity(MAX_LOGS),
            selected_tunnel_id,
            logs_expanded: false,
            toast,
            launching_app_id: None,
            tunnel_form: None,
            app_form: None,
            hwnd_raw,
            allow_quit,
            tray,
            tunnel_tx,
            tunnels_scroll: ScrollHandle::new(),
            apps_scroll: ScrollHandle::new(),
            logs_scroll: ScrollHandle::new(),
        }
    }

    fn set_toast(&mut self, is_error: bool, text: impl Into<String>, cx: &mut Context<Self>) {
        self.toast = Some(ToastMessage {
            is_error,
            text: text.into(),
        });
        cx.notify();
    }

    fn push_local_log(&mut self, tunnel_id: &str, level: LogLevel, msg: impl Into<String>) {
        let entry = LogEntry {
            time: chrono::Local::now().format("%H:%M:%S").to_string(),
            tunnel_id: tunnel_id.to_string(),
            level,
            message: msg.into(),
        };
        if self.logs.len() >= MAX_LOGS {
            self.logs.pop_front();
        }
        self.logs.push_back(entry);
    }

    fn refresh_tray(&mut self) {
        if let Some(tray) = self.tray.as_mut() {
            tray.refresh(&self.config, &self.statuses);
        }
    }

    fn save_config(&mut self, cx: &mut Context<Self>) -> bool {
        match self.config.save_to(&self.config_path) {
            Ok(()) => {
                self.refresh_tray();
                true
            }
            Err(err) => {
                self.set_toast(true, err, cx);
                false
            }
        }
    }

    fn handle_tunnel_event(&mut self, ev: TunnelEvent, cx: &mut Context<Self>) {
        match ev {
            TunnelEvent::StatusChanged { tunnel_id, status } => {
                let changed = self.statuses.get(&tunnel_id) != Some(&status);
                self.statuses.insert(tunnel_id, status);
                if changed {
                    self.refresh_tray();
                }
            }
            TunnelEvent::Log(entry) => {
                if self.logs.len() >= MAX_LOGS {
                    self.logs.pop_front();
                }
                self.logs.push_back(entry);
            }
        }
        cx.notify();
    }

    fn handle_tray_command(&mut self, cmd: TrayCommand, cx: &mut Context<Self>) {
        match cmd {
            TrayCommand::ToggleWindow => {
                if win32::is_visible(self.hwnd_raw) {
                    win32::hide_window(self.hwnd_raw);
                } else {
                    win32::show_window(self.hwnd_raw);
                }
            }
            TrayCommand::ShowWindow => {
                win32::show_window(self.hwnd_raw);
            }
            TrayCommand::LaunchApp(app_id) => {
                self.trigger_launch_app(app_id, false, cx);
            }
            TrayCommand::ToggleTunnel(tid) => {
                self.toggle_tunnel(&tid, cx);
            }
            TrayCommand::ReconnectAll => {
                self.reconnect_active_tunnels(cx);
            }
            TrayCommand::OpenConfig => {
                if let Err(err) = launcher::open_path_in_shell(&self.config_path) {
                    self.set_toast(true, err, cx);
                }
            }
            TrayCommand::Quit => {
                self.quit_app(cx);
            }
        }
    }

    pub fn quit_app(&mut self, cx: &mut Context<Self>) {
        self.manager.stop_all();
        self.allow_quit.store(true, Ordering::SeqCst);
        self.tray = None;
        cx.quit();
    }

    fn toggle_tunnel(&mut self, tunnel_id: &str, cx: &mut Context<Self>) {
        let cur = self
            .statuses
            .get(tunnel_id)
            .cloned()
            .unwrap_or(TunnelStatus::Stopped);
        if cur.is_active() {
            self.manager.stop_tunnel(tunnel_id);
        } else if let Some(cfg) = self.config.find_tunnel(tunnel_id).cloned() {
            self.manager.start_tunnel(cfg);
        }
        cx.notify();
    }

    fn reconnect_tunnel(&mut self, tunnel_id: &str, cx: &mut Context<Self>) {
        if let Some(cfg) = self.config.find_tunnel(tunnel_id).cloned() {
            let name = cfg.name.clone();
            self.manager.start_tunnel(cfg);
            self.set_toast(false, format!("正在重连隧道 {name}..."), cx);
        }
    }

    fn reconnect_active_tunnels(&mut self, cx: &mut Context<Self>) {
        let mut count = 0usize;
        let to_restart: Vec<TunnelConfig> = self
            .config
            .tunnels
            .iter()
            .filter(|t| {
                self.statuses
                    .get(&t.id)
                    .map(|s| s.is_active())
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        for cfg in to_restart {
            self.manager.start_tunnel(cfg);
            count += 1;
        }
        if count == 0 {
            if let Some(first) = self.config.tunnels.first().cloned() {
                self.manager.start_tunnel(first);
                count = 1;
            }
        }
        self.set_toast(false, format!("已触发 {count} 条隧道重连"), cx);
    }

    fn reload_config_from_disk(&mut self, cx: &mut Context<Self>) {
        let (cfg, path, warn) = AppConfig::load_or_create();
        self.config = cfg;
        self.config_path = path;
        for t in &self.config.tunnels {
            self.statuses
                .entry(t.id.clone())
                .or_insert(TunnelStatus::Stopped);
        }
        self.refresh_tray();
        if let Some(w) = warn {
            self.set_toast(true, w, cx);
        } else {
            self.set_toast(false, "已重新加载 config.toml", cx);
        }
    }

    fn trigger_launch_app(
        &mut self,
        app_id: String,
        force_restart: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.config.find_app(&app_id).cloned() else {
            self.set_toast(true, "未找到该应用配置", cx);
            return;
        };
        let Some(tunnel) = self.config.find_tunnel(&app.tunnel_id).cloned() else {
            self.set_toast(
                true,
                format!("应用 {} 绑定的隧道 `{}` 不存在，请先编辑绑定隧道", app.name, app.tunnel_id),
                cx,
            );
            return;
        };

        let status = self.manager.get_status(&tunnel.id);
        if !status.is_active() {
            self.manager.start_tunnel(tunnel.clone());
            self.set_toast(
                false,
                format!("正在拉起隧道 {} (:{} )，就绪后自动启动 {}...", tunnel.name, tunnel.local_port, app.name)
                    .replace(" )", ")"),
                cx,
            );
        } else if !status.is_connected() {
            self.set_toast(
                false,
                format!("等待隧道 {} 就绪后启动 {}...", tunnel.name, app.name),
                cx,
            );
        } else if force_restart {
            self.set_toast(false, format!("正在重启 {} 并挂载代理...", app.name), cx);
        } else {
            self.set_toast(
                false,
                format!("正在通过 {} 启动 {}...", tunnel.proxy_url(), app.name),
                cx,
            );
        }

        self.launching_app_id = Some(app_id);
        let manager = self.manager.clone();
        let default_no_proxy = self.config.settings.default_no_proxy.clone();
        let tx_log = self.tunnel_tx.clone();

        cx.spawn(async move |this, cx| {
            let (res_tx, res_rx) = async_channel::bounded::<Result<String, String>>(1);

            std::thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(20);
                while !manager.get_status(&tunnel.id).is_connected() {
                    if Instant::now() >= deadline {
                        let _ = res_tx.try_send(Err(format!(
                            "隧道 {} 在 20 秒内未就绪，已取消启动 {}",
                            tunnel.name, app.name
                        )));
                        return;
                    }
                    if matches!(manager.get_status(&tunnel.id), TunnelStatus::Error(_)) {
                        let _ = res_tx.try_send(Err(format!(
                            "隧道 {} 启动出错，请检查底部日志",
                            tunnel.name
                        )));
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }

                if force_restart && !app.single_instance_process.trim().is_empty() {
                    if let Err(e) = launcher::terminate_process(&app.single_instance_process) {
                        let _ = res_tx.try_send(Err(e));
                        return;
                    }
                } else if !app.single_instance_process.trim().is_empty()
                    && launcher::is_process_running(&app.single_instance_process)
                {
                    let _ = res_tx.try_send(Err(format!(
                        "{} 已在运行（若原进程未挂代理，请点「重启并挂代理」）",
                        app.single_instance_process
                    )));
                    return;
                }

                let launch_res = launcher::launch_app(&app, &tunnel, &default_no_proxy);
                if let Ok(ref msg) = launch_res {
                    let _ = tx_log.try_send(TunnelEvent::Log(LogEntry {
                        time: chrono::Local::now().format("%H:%M:%S").to_string(),
                        tunnel_id: tunnel.id.clone(),
                        level: LogLevel::Info,
                        message: msg.clone(),
                    }));
                }
                let _ = res_tx.try_send(launch_res);
            });

            if let Ok(result) = res_rx.recv().await {
                let _ = this.update(cx, |view, cx| {
                    view.launching_app_id = None;
                    match result {
                        Ok(msg) => view.set_toast(false, msg, cx),
                        Err(err) => view.set_toast(true, err, cx),
                    }
                });
            }
        })
        .detach();
    }

    // -----------------------------------------------------------------------
    // Tunnel Add / Edit / Delete
    // -----------------------------------------------------------------------
    fn open_tunnel_form(&mut self, editing: Option<TunnelConfig>, cx: &mut Context<Self>) {
        self.app_form = None;
        let next_port = self
            .config
            .tunnels
            .iter()
            .filter(|t| t.mode == TunnelMode::Socks5)
            .map(|t| t.local_port)
            .max()
            .map(|p| p.saturating_add(1))
            .unwrap_or(1080);

        let (
            editing_id,
            mode,
            init_name,
            init_host,
            init_port,
            init_rhost,
            init_rport,
            init_url_path,
            auto_start,
        ) = match editing {
            Some(t) => {
                let rp = if t.remote_port == 0 {
                    t.local_port.to_string()
                } else {
                    t.remote_port.to_string()
                };
                (
                    Some(t.id),
                    t.mode,
                    t.name,
                    t.ssh_host,
                    t.local_port.to_string(),
                    if t.remote_host.is_empty() {
                        "127.0.0.1".to_string()
                    } else {
                        t.remote_host
                    },
                    rp,
                    t.display_url_path,
                    t.auto_start,
                )
            }
            None => (
                None,
                TunnelMode::Socks5,
                String::new(),
                String::new(),
                next_port.to_string(),
                "127.0.0.1".to_string(),
                String::new(),
                String::new(),
                false,
            ),
        };

        let name = cx.new(|cx| TextInput::new(cx, "显示名称（如 dev-box / gpu-node）", init_name));
        let ssh_host = cx.new(|cx| TextInput::new(cx, "~/.ssh/config 中的 Host 别名", init_host));
        let port = cx.new(|cx| TextInput::new(cx, "例如 1080 或 30742", init_port));
        let remote_host = cx.new(|cx| TextInput::new(cx, "远端目标主机（默认 127.0.0.1）", init_rhost));
        let remote_port = cx.new(|cx| TextInput::new(cx, "远端端口（留空同本地端口）", init_rport));
        let url_path = cx.new(|cx| TextInput::new(cx, "复制地址后缀，如 /v1（可留空）", init_url_path));

        self.tunnel_form = Some(TunnelForm {
            editing_id,
            mode,
            name,
            ssh_host,
            port,
            remote_host,
            remote_port,
            url_path,
            auto_start,
            discovered_hosts: discover_ssh_hosts(),
        });
        cx.notify();
    }

    fn save_tunnel_form(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.tunnel_form.as_ref() else {
            return;
        };
        let mode = form.mode;
        let ssh_host = form.ssh_host.read(cx).text().trim().to_string();
        let mut name = form.name.read(cx).text().trim().to_string();
        let port_str = form.port.read(cx).text().trim().to_string();
        let mut remote_host = form.remote_host.read(cx).text().trim().to_string();
        let rport_str = form.remote_port.read(cx).text().trim().to_string();
        let url_path = form.url_path.read(cx).text().trim().to_string();
        let auto_start = form.auto_start;
        let editing_id = form.editing_id.clone();

        if ssh_host.is_empty() {
            self.set_toast(true, "请填写 SSH Host 别名（如 dev-box）", cx);
            return;
        }
        let Ok(local_port) = port_str.parse::<u16>() else {
            self.set_toast(true, "本地端口必须是 1~65535 的数字", cx);
            return;
        };
        if local_port == 0 {
            self.set_toast(true, "本地端口不能为 0", cx);
            return;
        }
        if remote_host.is_empty() {
            remote_host = "127.0.0.1".to_string();
        }
        let remote_port = if mode == TunnelMode::LocalForward {
            if rport_str.is_empty() {
                local_port
            } else {
                match rport_str.parse::<u16>() {
                    Ok(p) if p > 0 => p,
                    _ => {
                        self.set_toast(true, "远端端口必须是 1~65535 的数字", cx);
                        return;
                    }
                }
            }
        } else {
            0
        };
        if name.is_empty() {
            name = match mode {
                TunnelMode::Socks5 => ssh_host.clone(),
                TunnelMode::LocalForward => format!("{ssh_host}:{remote_port}"),
            };
        }

        if let Some(eid) = editing_id {
            let was_active = self.manager.get_status(&eid).is_active();
            if let Some(existing) = self.config.tunnels.iter_mut().find(|t| t.id == eid) {
                existing.mode = mode;
                existing.name = name.clone();
                existing.ssh_host = ssh_host;
                existing.local_port = local_port;
                existing.remote_host = remote_host;
                existing.remote_port = remote_port;
                existing.display_url_path = url_path;
                existing.auto_start = auto_start;
                let updated = existing.clone();
                if was_active {
                    self.manager.start_tunnel(updated);
                }
            }
            self.tunnel_form = None;
            if self.save_config(cx) {
                self.set_toast(false, format!("已更新隧道 {name}"), cx);
            }
        } else {
            let ids: Vec<String> = self.config.tunnels.iter().map(|t| t.id.clone()).collect();
            let base = if mode == TunnelMode::LocalForward {
                name.as_str()
            } else {
                ssh_host.as_str()
            };
            let id = unique_id(base, &ids);
            let new_tunnel = TunnelConfig {
                id: id.clone(),
                name: name.clone(),
                mode,
                ssh_host,
                bind_addr: "127.0.0.1".to_string(),
                local_port,
                remote_host,
                remote_port,
                display_url_path: url_path,
                auto_start,
                extra_ssh_args: Vec::new(),
            };
            self.statuses.insert(id.clone(), TunnelStatus::Stopped);
            self.selected_tunnel_id = Some(id);
            self.config.tunnels.push(new_tunnel.clone());
            self.tunnel_form = None;
            if self.save_config(cx) {
                if auto_start {
                    self.manager.start_tunnel(new_tunnel);
                }
                self.set_toast(false, format!("已添加隧道 {name}"), cx);
            }
        }
    }

    fn delete_tunnel(&mut self, tunnel_id: &str, cx: &mut Context<Self>) {
        self.manager.stop_tunnel(tunnel_id);
        self.config.tunnels.retain(|t| t.id != tunnel_id);
        self.statuses.remove(tunnel_id);
        if self.selected_tunnel_id.as_deref() == Some(tunnel_id) {
            self.selected_tunnel_id = self.config.tunnels.first().map(|t| t.id.clone());
        }
        if self.save_config(cx) {
            self.set_toast(false, "已删除隧道", cx);
        }
    }

    // -----------------------------------------------------------------------
    // App Profile Add / Edit / Delete
    // -----------------------------------------------------------------------
    fn open_app_form(&mut self, editing: Option<AppProfile>, cx: &mut Context<Self>) {
        self.tunnel_form = None;
        let default_tid = self
            .selected_tunnel_id
            .clone()
            .or_else(|| self.config.tunnels.first().map(|t| t.id.clone()))
            .unwrap_or_default();

        let (editing_id, init_name, init_exe, init_args, init_unset, init_si, tid, inject_env) =
            match editing {
                Some(a) => (
                    Some(a.id),
                    a.name,
                    a.executable,
                    format_args_line(&a.args),
                    a.unset_env.join(","),
                    a.single_instance_process,
                    a.tunnel_id,
                    a.inject_proxy_env,
                ),
                None => (
                    None,
                    String::new(),
                    String::new(),
                    "--proxy-server={proxy}".to_string(),
                    "ELECTRON_RUN_AS_NODE,ELECTRON_NO_ATTACH_CONSOLE".to_string(),
                    String::new(),
                    default_tid,
                    true,
                ),
            };

        let name = cx.new(|cx| TextInput::new(cx, "例如：Antigravity / Cursor / Chrome", init_name));
        let executable = cx.new(|cx| {
            TextInput::new(
                cx,
                "程序路径，支持 %LOCALAPPDATA% / %USERPROFILE%",
                init_exe,
            )
        });
        let args = cx.new(|cx| {
            TextInput::new(
                cx,
                "启动参数，支持 {proxy} {host} {port}（可留空）",
                init_args,
            )
        });
        let unset_env = cx.new(|cx| {
            TextInput::new(
                cx,
                "逗号分隔，例如 ELECTRON_RUN_AS_NODE（可留空）",
                init_unset,
            )
        });
        let single_instance = cx.new(|cx| {
            TextInput::new(
                cx,
                "单实例进程名，例如 Antigravity.exe（可留空）",
                init_si,
            )
        });

        self.app_form = Some(AppForm {
            editing_id,
            name,
            executable,
            args,
            unset_env,
            single_instance,
            tunnel_id: tid,
            inject_proxy_env: inject_env,
        });
        cx.notify();
    }

    fn apply_app_preset(&mut self, preset: &AppPreset, cx: &mut Context<Self>) {
        if let Some(form) = self.app_form.as_mut() {
            form.name.update(cx, |i, cx| i.set_text(preset.name, cx));
            form.executable
                .update(cx, |i, cx| i.set_text(preset.executable, cx));
            form.args.update(cx, |i, cx| i.set_text(preset.args, cx));
            form.unset_env
                .update(cx, |i, cx| i.set_text(preset.unset_env, cx));
            form.single_instance
                .update(cx, |i, cx| i.set_text(preset.single_instance, cx));
            form.inject_proxy_env = preset.inject_proxy_env;
        }
        cx.notify();
    }

    fn save_app_form(&mut self, cx: &mut Context<Self>) {
        let Some(form) = self.app_form.as_ref() else {
            return;
        };
        let name = form.name.read(cx).text().trim().to_string();
        let executable = form.executable.read(cx).text().trim().to_string();
        let args = parse_args_line(form.args.read(cx).text());
        let unset_env: Vec<String> = form
            .unset_env
            .read(cx)
            .text()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let single_instance_process = form.single_instance.read(cx).text().trim().to_string();
        let tunnel_id = form.tunnel_id.clone();
        let inject_proxy_env = form.inject_proxy_env;
        let editing_id = form.editing_id.clone();

        if name.is_empty() {
            self.set_toast(true, "请填写应用名称", cx);
            return;
        }
        if executable.is_empty() {
            self.set_toast(true, "请填写可执行文件路径", cx);
            return;
        }
        if self.config.find_tunnel(&tunnel_id).is_none() {
            self.set_toast(true, "请先添加并选择要绑定的隧道", cx);
            return;
        }

        if let Some(eid) = editing_id {
            if let Some(existing) = self.config.apps.iter_mut().find(|a| a.id == eid) {
                existing.name = name.clone();
                existing.executable = executable;
                existing.args = args;
                existing.tunnel_id = tunnel_id;
                existing.inject_proxy_env = inject_proxy_env;
                existing.unset_env = unset_env;
                existing.single_instance_process = single_instance_process;
            }
            self.app_form = None;
            if self.save_config(cx) {
                self.set_toast(false, format!("已更新应用 {name}"), cx);
            }
        } else {
            let ids: Vec<String> = self.config.apps.iter().map(|a| a.id.clone()).collect();
            let id = unique_id(&name, &ids);
            self.config.apps.push(AppProfile {
                id,
                name: name.clone(),
                executable,
                args,
                tunnel_id,
                inject_proxy_env,
                unset_env,
                extra_env: Vec::new(),
                working_dir: String::new(),
                single_instance_process,
            });
            self.app_form = None;
            if self.save_config(cx) {
                self.set_toast(false, format!("已添加 {name}（已同步到右下角托盘菜单）"), cx);
            }
        }
    }

    fn delete_app(&mut self, app_id: &str, cx: &mut Context<Self>) {
        self.config.apps.retain(|a| a.id != app_id);
        if self.save_config(cx) {
            self.set_toast(false, "已删除应用", cx);
        }
    }

    // -----------------------------------------------------------------------
    // UI Sections — Obsidian Glass & Electric Indigo
    // -----------------------------------------------------------------------
    fn render_header(&self, compact: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let total_tunnels = self.config.tunnels.len();
        let online_tunnels = self
            .config
            .tunnels
            .iter()
            .filter(|t| {
                self.statuses
                    .get(&t.id)
                    .map(|s| s.is_connected())
                    .unwrap_or(false)
            })
            .count();

        let (pill_dot, pill_bg, pill_border, pill_text_col) = if online_tunnels > 0 {
            (
                theme::GREEN,
                ca(theme::GREEN, 0x16),
                ca(theme::GREEN, 0x40),
                theme::GREEN,
            )
        } else {
            (
                theme::DIM,
                c(theme::SURFACE),
                c(theme::BORDER),
                theme::MUTED,
            )
        };

        div()
            .h(px(50.0))
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .overflow_hidden()
            .px(px(if compact { 12.0 } else { 18.0 }))
            .bg(c(theme::CHROME))
            .border_b_1()
            .border_color(c(theme::BORDER))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .flex()
                    .items_center()
                    .gap(px(if compact { 8.0 } else { 11.0 }))
                    // Sleek dual-chevron squircle brand emblem in Royal Indigo
                    .child(
                        div()
                            .w(px(28.0))
                            .h(px(28.0))
                            .flex_shrink_0()
                            .rounded(px(8.5))
                            .bg(c(theme::ACCENT))
                            .border_1()
                            .border_color(ca(theme::ACCENT_HOVER, 0x66))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(px(14.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(c(theme::ACCENT_FG))
                            .child("»"),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .text_size(px(if compact { 14.0 } else { 15.0 }))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(theme::FG))
                                    .whitespace_nowrap()
                                    .child("Navi Proxy"),
                            )
                            .child(
                                div()
                                    .px(px(8.0))
                                    .py(px(2.5))
                                    .rounded(px(99.0))
                                    .bg(pill_bg)
                                    .border_1()
                                    .border_color(pill_border)
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .child(glow_dot(pill_dot))
                                    .child(
                                        div()
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(c(pill_text_col))
                                            .whitespace_nowrap()
                                            .child(format!("{online_tunnels}/{total_tunnels} 在线")),
                                    ),
                            ),
                    ),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(if compact { 4.0 } else { 6.0 }))
                    .child(header_ghost_btn("配置文件").on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            if let Err(err) = launcher::open_path_in_shell(&this.config_path) {
                                this.set_toast(true, err, cx);
                            }
                        }),
                    ))
                    .child(header_ghost_btn("重载").on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| this.reload_config_from_disk(cx)),
                    ))
                    .child(
                        div()
                            .w(px(1.0))
                            .h(px(16.0))
                            .mx(px(if compact { 2.0 } else { 4.0 }))
                            .flex_shrink_0()
                            .bg(c(theme::BORDER)),
                    )
                    .child(
                        div()
                            .px(px(if compact { 9.0 } else { 11.0 }))
                            .py(px(5.0))
                            .rounded(px(7.0))
                            .bg(c(theme::SURFACE))
                            .border_1()
                            .border_color(c(theme::BORDER_STRONG))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(theme::FG))
                            .flex_shrink_0()
                            .whitespace_nowrap()
                            .cursor_pointer()
                            .hover(|s| s.bg(c(theme::HOVER)))
                            .child("缩到托盘")
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, _| {
                                    win32::hide_window(this.hwnd_raw);
                                }),
                            ),
                    )
                    .child(
                        div()
                            .px(px(if compact { 8.0 } else { 10.0 }))
                            .py(px(5.0))
                            .rounded(px(7.0))
                            .bg(ca(theme::RED, 0x16))
                            .border_1()
                            .border_color(ca(theme::RED, 0x38))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(c(theme::RED))
                            .flex_shrink_0()
                            .whitespace_nowrap()
                            .cursor_pointer()
                            .hover(|s| s.bg(ca(theme::RED, 0x28)))
                            .child("退出")
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.quit_app(cx)),
                            ),
                    ),
            )
    }

    fn render_toast(&self, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(toast) = &self.toast {
            let (bg_col, border_col, dot_hex, txt_col) = if toast.is_error {
                (
                    c(theme::TOAST_ERR_BG),
                    ca(theme::RED, 0x44),
                    theme::RED,
                    c(theme::TOAST_ERR_FG),
                )
            } else {
                (
                    c(theme::TOAST_OK_BG),
                    ca(theme::GREEN, 0x44),
                    theme::GREEN,
                    c(theme::TOAST_OK_FG),
                )
            };
            div()
                .w_full()
                .min_w_0()
                .flex_shrink_0()
                .px(px(16.0))
                .py(px(7.0))
                .bg(bg_col)
                .border_b_1()
                .border_color(border_col)
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .child(
                            div()
                                .w(px(6.0))
                                .h(px(6.0))
                                .flex_shrink_0()
                                .rounded(px(99.0))
                                .bg(c(dot_hex)),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(12.0))
                                .text_color(txt_col)
                                .child(toast.text.clone()),
                        ),
                )
                .child(
                    div()
                        .px(px(6.0))
                        .flex_shrink_0()
                        .cursor_pointer()
                        .text_size(px(12.0))
                        .text_color(c(theme::DIM))
                        .hover(|s| s.text_color(c(theme::FG)))
                        .child("✕")
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.toast = None;
                                cx.notify();
                            }),
                        ),
                )
                .into_any_element()
        } else {
            div().into_any_element()
        }
    }

    fn render_tunnels_sidebar(
        &self,
        sidebar_width: Option<Pixels>,
        compact: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut list = div().w_full().min_w_0().flex().flex_col().gap(px(9.0));

        if let Some(form) = &self.tunnel_form {
            let title = if form.editing_id.is_some() {
                "编辑 SSH 隧道"
            } else {
                "新增 SSH 隧道"
            };
            let mut host_chips = div().flex().flex_wrap().gap(px(5.0));
            for h in &form.discovered_hosts {
                let host_clone = h.clone();
                host_chips = host_chips.child(
                    div()
                        .px(px(8.0))
                        .py(px(3.0))
                        .rounded(px(5.0))
                        .bg(ca(theme::CYAN, 0x16))
                        .border_1()
                        .border_color(ca(theme::CYAN, 0x3c))
                        .text_size(px(11.0))
                        .text_color(c(theme::CYAN))
                        .cursor_pointer()
                        .hover(|s| s.bg(ca(theme::CYAN, 0x28)))
                        .child(host_clone.clone())
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                if let Some(f) = this.tunnel_form.as_ref() {
                                    f.ssh_host.update(cx, |i, cx| i.set_text(&host_clone, cx));
                                    if f.name.read(cx).text().trim().is_empty() {
                                        f.name.update(cx, |i, cx| i.set_text(&host_clone, cx));
                                    }
                                }
                            }),
                        ),
                );
            }

            let auto_start = form.auto_start;
            let form_mode = form.mode;
            let is_local_fwd = form_mode == TunnelMode::LocalForward;
            list = list.child(
                div()
                    .w_full()
                    .min_w_0()
                    .p(px(12.0))
                    .rounded(px(11.0))
                    .bg(c(theme::RAISED))
                    .border_1()
                    .border_color(ca(theme::ACCENT, 0x66))
                    .flex()
                    .flex_col()
                    .gap(px(9.0))
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(theme::FG))
                                    .child(title),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .child(ghost_btn("取消", theme::MUTED).on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            this.tunnel_form = None;
                                            cx.notify();
                                        }),
                                    ))
                                    .child(primary_btn("保存").on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| this.save_tunnel_form(cx)),
                                    )),
                            ),
                    )
                    // Mode switcher: SOCKS5 (-D) vs Local Port Forward (-L)
                    .child(
                        div()
                            .flex()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .flex_1()
                                    .py(px(5.0))
                                    .rounded(px(6.5))
                                    .bg(if !is_local_fwd {
                                        ca(theme::ACCENT, 0x16)
                                    } else {
                                        c(theme::SURFACE)
                                    })
                                    .border_1()
                                    .border_color(if !is_local_fwd {
                                        c(theme::ACCENT_SOFT)
                                    } else {
                                        c(theme::BORDER_STRONG)
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if !is_local_fwd {
                                        c(theme::FG)
                                    } else {
                                        c(theme::MUTED)
                                    })
                                    .cursor_pointer()
                                    .child("SOCKS5 代理 (-D)")
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            if let Some(f) = this.tunnel_form.as_mut() {
                                                f.mode = TunnelMode::Socks5;
                                            }
                                            cx.notify();
                                        }),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .py(px(5.0))
                                    .rounded(px(6.5))
                                    .bg(if is_local_fwd {
                                        ca(theme::VIOLET, 0x16)
                                    } else {
                                        c(theme::SURFACE)
                                    })
                                    .border_1()
                                    .border_color(if is_local_fwd {
                                        c(theme::VIOLET)
                                    } else {
                                        c(theme::BORDER_STRONG)
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(11.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if is_local_fwd {
                                        c(theme::FG)
                                    } else {
                                        c(theme::MUTED)
                                    })
                                    .cursor_pointer()
                                    .child("端口转发 (-L)")
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            if let Some(f) = this.tunnel_form.as_mut() {
                                                f.mode = TunnelMode::LocalForward;
                                            }
                                            cx.notify();
                                        }),
                                    ),
                            ),
                    )
                    .when(!form.discovered_hosts.is_empty(), |d| {
                        d.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(5.0))
                                .child(field_label("从 ~/.ssh/config 快选"))
                                .child(host_chips),
                        )
                    })
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(field_group("SSH Host 别名", form.ssh_host.clone())),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(field_group("显示名称", form.name.clone())),
                            ),
                    )
                    .child(field_group(
                        if is_local_fwd {
                            "本地监听端口"
                        } else {
                            "本地 SOCKS5 端口"
                        },
                        form.port.clone(),
                    ))
                    .when(is_local_fwd, |d| {
                        d.child(
                            div()
                                .flex()
                                .gap(px(8.0))
                                .min_w_0()
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .child(field_group("远端目标 IP", form.remote_host.clone())),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .child(field_group("远端端口", form.remote_port.clone())),
                                ),
                        )
                        .child(field_group("复制链接后缀（如 /v1）", form.url_path.clone()))
                    })
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .pt(px(2.0))
                            .cursor_pointer()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    if let Some(f) = this.tunnel_form.as_mut() {
                                        f.auto_start = !f.auto_start;
                                    }
                                    cx.notify();
                                }),
                            )
                            .child(checkbox_box(auto_start))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(c(theme::MUTED))
                                    .child("打开面板时自动连接"),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.0))
                            .pt(px(4.0))
                            .child(secondary_btn("取消").on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.tunnel_form = None;
                                    cx.notify();
                                }),
                            ))
                            .child(primary_btn("保存").on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.save_tunnel_form(cx)),
                            )),
                    ),
            );
        }

        if self.config.tunnels.is_empty() {
            list = list.child(
                div()
                    .p(px(16.0))
                    .rounded(px(10.0))
                    .bg(c(theme::SURFACE))
                    .border_1()
                    .border_color(c(theme::BORDER))
                    .text_size(px(12.5))
                    .text_color(c(theme::DIM))
                    .child("暂无隧道，点上方「+ 新增」添加 SSH 节点。"),
            );
        }

        for t in &self.config.tunnels {
            let st = self
                .statuses
                .get(&t.id)
                .cloned()
                .unwrap_or(TunnelStatus::Stopped);
            let is_selected = self.selected_tunnel_id.as_deref() == Some(t.id.as_str());
            let status_hex = match st {
                TunnelStatus::Connected { .. } => theme::GREEN,
                TunnelStatus::Connecting => theme::CYAN,
                TunnelStatus::Reconnecting { .. } => theme::AMBER,
                TunnelStatus::Error(_) => theme::RED,
                TunnelStatus::Stopped => theme::DIM,
            };

            let tid_sel = t.id.clone();
            let tid_toggle = t.id.clone();
            let tid_reconn = t.id.clone();
            let tid_del = t.id.clone();
            let copy_url = t.copyable_endpoint();
            let t_edit = t.clone();
            let is_active = st.is_active();
            let (mode_badge, mode_col) = match t.mode {
                TunnelMode::Socks5 => ("SOCKS5", theme::CYAN),
                TunnelMode::LocalForward => ("-L 转发", theme::VIOLET),
            };
            let endpoint_pill = match t.mode {
                TunnelMode::Socks5 => t.proxy_url(),
                TunnelMode::LocalForward => {
                    format!(":{} → :{}", t.local_port, t.effective_remote_port())
                }
            };

            let card = div()
                .w_full()
                .min_w_0()
                .overflow_hidden()
                .p(px(11.0))
                .rounded(px(11.0))
                .bg(if is_selected {
                    c(theme::SELECTED)
                } else {
                    c(theme::SURFACE)
                })
                .border_1()
                .border_color(if is_selected {
                    ca(theme::ACCENT_SOFT, 0x66)
                } else {
                    c(theme::BORDER)
                })
                .hover(|s| {
                    if is_selected {
                        s
                    } else {
                        s.bg(c(theme::SURFACE_HOVER))
                            .border_color(c(theme::BORDER_STRONG))
                    }
                })
                .flex()
                .flex_col()
                .gap(px(8.0))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        this.selected_tunnel_id = Some(tid_sel.clone());
                        cx.notify();
                    }),
                )
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(glow_dot(status_hex))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(13.0))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(theme::FG))
                                        .child(t.name.clone()),
                                )
                                .child(
                                    div()
                                        .px(px(5.0))
                                        .py(px(1.5))
                                        .rounded(px(4.0))
                                        .bg(ca(mode_col, 0x1e))
                                        .text_size(px(9.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(c(mode_col))
                                        .flex_shrink_0()
                                        .whitespace_nowrap()
                                        .child(mode_badge),
                                ),
                        )
                        .child(
                            div()
                                .px(px(7.0))
                                .py(px(2.0))
                                .rounded(px(99.0))
                                .bg(ca(status_hex, 0x1a))
                                .text_size(px(10.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(c(status_hex))
                                .flex_shrink_0()
                                .whitespace_nowrap()
                                .child(st.label()),
                        ),
                )
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .text_size(px(11.0))
                                .text_color(c(theme::DIM))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .px(px(6.0))
                                        .py(px(1.5))
                                        .rounded(px(4.5))
                                        .bg(c(theme::BG))
                                        .border_1()
                                        .border_color(c(theme::BORDER))
                                        .text_color(c(theme::MUTED))
                                        .child(endpoint_pill),
                                )
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .child(format!("via {}", t.ssh_host)),
                                ),
                        )
                        .child(ghost_btn("复制", theme::CYAN).on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                cx.write_to_clipboard(ClipboardItem::new_string(copy_url.clone()));
                                this.set_toast(false, format!("已复制 {copy_url}"), cx);
                            }),
                        )),
                )
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .pt(px(2.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .flex_shrink_0()
                                .child(
                                    tinted_btn(
                                        if is_active { "停止" } else { "启动" },
                                        if is_active { theme::RED } else { theme::GREEN },
                                    )
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.toggle_tunnel(&tid_toggle, cx);
                                        }),
                                    ),
                                )
                                .when(is_active, |d| {
                                    d.child(tinted_btn("重连", theme::CYAN).on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.reconnect_tunnel(&tid_reconn, cx);
                                        }),
                                    ))
                                }),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(2.0))
                                .flex_shrink_0()
                                .child(ghost_btn("编辑", theme::MUTED).on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.open_tunnel_form(Some(t_edit.clone()), cx);
                                    }),
                                ))
                                .child(ghost_btn("删除", theme::DIM).on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.delete_tunnel(&tid_del, cx);
                                    }),
                                )),
                        ),
                );

            list = list.child(card);
        }

        let mut container = div()
            .flex_shrink_0()
            .min_h_0()
            .min_w_0()
            .overflow_hidden()
            .bg(c(theme::SIDEBAR))
            .p(px(if compact { 12.0 } else { 14.0 }))
            .flex()
            .flex_col()
            .gap(px(10.0));

        container = match sidebar_width {
            Some(w) => container.w(w).border_r_1().border_color(c(theme::BORDER)),
            None => {
                let stacked_h = if self.tunnel_form.is_some() {
                    px(260.0)
                } else {
                    px(196.0)
                };
                container
                    .w_full()
                    .h(stacked_h)
                    .border_b_1()
                    .border_color(c(theme::BORDER))
            }
        };

        container
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(theme::FG))
                                    .truncate()
                                    .child("SSH 隧道"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(c(theme::DIM))
                                    .truncate()
                                    .child("SOCKS5 (-D) · 端口转发 (-L)"),
                            ),
                    )
                    .child(tinted_btn("+ 新增", theme::ACCENT_SOFT).on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| this.open_tunnel_form(None, cx)),
                    )),
            )
            .child(
                div()
                    .id("tunnels-scroll")
                    .flex_1()
                    .min_h_0()
                    .min_w_0()
                    .w_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.tunnels_scroll)
                    .pr(px(2.0))
                    .child(list),
            )
    }

    fn render_apps_workspace(&self, compact: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let mut list = div().w_full().min_w_0().flex().flex_col().gap(px(11.0));

        if let Some(form) = &self.app_form {
            let title = if form.editing_id.is_some() {
                "编辑代理应用"
            } else {
                "新增代理应用"
            };

            let mut preset_row = div().flex().flex_wrap().gap(px(6.0));
            for preset in APP_PRESETS {
                let preset_ref = preset;
                let preset_icon = detect_app_icon(preset.name, preset.executable);
                preset_row = preset_row.child(
                    div()
                        .px(px(9.0))
                        .py(px(4.5))
                        .rounded(px(7.5))
                        .bg(c(theme::SURFACE))
                        .border_1()
                        .border_color(c(theme::BORDER_STRONG))
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .flex_shrink_0()
                        .whitespace_nowrap()
                        .text_size(px(11.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(c(theme::FG))
                        .cursor_pointer()
                        .hover(|s| {
                            s.bg(c(theme::SELECTED))
                                .border_color(ca(theme::ACCENT, 0x66))
                                .text_color(c(theme::ACCENT))
                        })
                        .when_some(preset_icon, |d, kind| {
                            d.child(
                                img(ImageSource::Image(icon_image(kind)))
                                    .w(px(15.0))
                                    .h(px(15.0))
                                    .flex_shrink_0(),
                            )
                        })
                        .child(preset.label)
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                this.apply_app_preset(preset_ref, cx);
                            }),
                        ),
                );
            }

            let mut tunnel_row = div().flex().flex_wrap().gap(px(6.0));
            for t in self
                .config
                .tunnels
                .iter()
                .filter(|t| t.mode == TunnelMode::Socks5)
            {
                let selected = form.tunnel_id == t.id;
                let tid = t.id.clone();
                tunnel_row = tunnel_row.child(
                    div()
                        .px(px(10.0))
                        .py(px(4.5))
                        .rounded(px(6.0))
                        .bg(if selected {
                            ca(theme::ACCENT, 0x16)
                        } else {
                            c(theme::SURFACE)
                        })
                        .border_1()
                        .border_color(if selected {
                            c(theme::ACCENT_SOFT)
                        } else {
                            c(theme::BORDER_STRONG)
                        })
                        .text_size(px(11.5))
                        .font_weight(if selected {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .text_color(if selected {
                            c(theme::FG)
                        } else {
                            c(theme::MUTED)
                        })
                        .cursor_pointer()
                        .child(format!("{} (:{} )", t.name, t.local_port).replace(" )", ")"))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                if let Some(f) = this.app_form.as_mut() {
                                    f.tunnel_id = tid.clone();
                                }
                                cx.notify();
                            }),
                        ),
                );
            }

            let inject_env = form.inject_proxy_env;

            list = list.child(
                div()
                    .w_full()
                    .min_w_0()
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(c(theme::RAISED))
                    .border_1()
                    .border_color(ca(theme::ACCENT, 0x66))
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(14.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(theme::FG))
                                    .child(title),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(secondary_btn("取消").on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            this.app_form = None;
                                            cx.notify();
                                        }),
                                    ))
                                    .child(primary_btn("保存应用").on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| this.save_app_form(cx)),
                                    )),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(5.0))
                            .child(field_label("一键套用模板"))
                            .child(preset_row),
                    )
                    .child(field_group("应用名称", form.name.clone()))
                    .child(field_group("可执行文件路径", form.executable.clone()))
                    .child(field_group(
                        "启动参数（支持 {proxy} {host} {port}）",
                        form.args.clone(),
                    ))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(5.0))
                            .child(field_label("绑定隧道"))
                            .child(tunnel_row),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .cursor_pointer()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    if let Some(f) = this.app_form.as_mut() {
                                        f.inject_proxy_env = !f.inject_proxy_env;
                                    }
                                    cx.notify();
                                }),
                            )
                            .child(checkbox_box(inject_env))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_size(px(12.0))
                                    .text_color(c(theme::MUTED))
                                    .child("注入进程级 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY 与 NO_PROXY"),
                            ),
                    )
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .flex()
                            .flex_wrap()
                            .gap(px(10.0))
                            .child(div().flex_1().min_w(px(180.0)).child(field_group(
                                "清除环境变量（逗号分隔）",
                                form.unset_env.clone(),
                            )))
                            .child(div().flex_1().min_w(px(180.0)).child(field_group(
                                "单实例进程名（可选）",
                                form.single_instance.clone(),
                            ))),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_end()
                            .gap(px(8.0))
                            .pt(px(4.0))
                            .child(secondary_btn("取消").on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.app_form = None;
                                    cx.notify();
                                }),
                            ))
                            .child(primary_btn("保存应用").on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.save_app_form(cx)),
                            )),
                    ),
            );
        }

        if self.config.apps.is_empty() {
            list = list.child(
                div()
                    .p(px(24.0))
                    .rounded(px(12.0))
                    .bg(c(theme::SURFACE))
                    .border_1()
                    .border_color(c(theme::BORDER))
                    .text_size(px(13.0))
                    .text_color(c(theme::DIM))
                    .child("暂无启动项，点击右上角「+ 新增应用」即可用代理启动任意软件。"),
            );
        }

        for app in &self.config.apps {
            let bound = self.config.find_tunnel(&app.tunnel_id);
            let (tunnel_badge_text, tunnel_dot_hex) = match bound {
                Some(t) => {
                    let st = self
                        .statuses
                        .get(&t.id)
                        .cloned()
                        .unwrap_or(TunnelStatus::Stopped);
                    let col = match st {
                        TunnelStatus::Connected { .. } => theme::GREEN,
                        TunnelStatus::Connecting => theme::CYAN,
                        TunnelStatus::Reconnecting { .. } => theme::AMBER,
                        TunnelStatus::Error(_) => theme::RED,
                        TunnelStatus::Stopped => theme::DIM,
                    };
                    (format!("{} · :{}", t.name, t.local_port), col)
                }
                None => (format!("缺少隧道: {}", app.tunnel_id), theme::RED),
            };

            let is_launching = self.launching_app_id.as_deref() == Some(app.id.as_str());
            let args_preview = if app.args.is_empty() {
                None
            } else {
                Some(app.args.join(" "))
            };
            let env_tag = if app.inject_proxy_env {
                "ENV 注入"
            } else {
                "仅命令行参数"
            };

            let (mono_letter, mono_accent) = app_monogram(&app.name);
            let app_id_launch = app.id.clone();
            let app_id_restart = app.id.clone();
            let app_id_del = app.id.clone();
            let app_edit = app.clone();
            let has_single_inst = !app.single_instance_process.trim().is_empty();

            let icon_size = if compact { px(38.0) } else { px(44.0) };
            let img_size = if compact { px(22.0) } else { px(26.0) };
            let app_icon = detect_app_icon(&app.name, &app.executable);
            let icon_badge = match app_icon {
                Some(kind) => div()
                    .w(icon_size)
                    .h(icon_size)
                    .flex_shrink_0()
                    .rounded(px(11.0))
                    .bg(c(theme::BG))
                    .border_1()
                    .border_color(c(theme::BORDER))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        img(ImageSource::Image(icon_image(kind)))
                            .w(img_size)
                            .h(img_size),
                    ),
                None => div()
                    .w(icon_size)
                    .h(icon_size)
                    .flex_shrink_0()
                    .rounded(px(11.0))
                    .bg(ca(mono_accent, 0x16))
                    .border_1()
                    .border_color(ca(mono_accent, 0x3c))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(if compact { 15.0 } else { 17.0 }))
                    .font_weight(FontWeight::BOLD)
                    .text_color(c(mono_accent))
                    .child(mono_letter),
            };
            let card = div()
                .w_full()
                .min_w_0()
                .overflow_hidden()
                .p(px(if compact { 12.0 } else { 15.0 }))
                .rounded(px(12.0))
                .bg(c(theme::SURFACE))
                .border_1()
                .border_color(c(theme::BORDER))
                .hover(|s| {
                    s.bg(c(theme::SURFACE_HOVER))
                        .border_color(c(theme::BORDER_STRONG))
                })
                .flex()
                .gap(px(if compact { 10.0 } else { 13.0 }))
                // Left app icon badge (official embedded PNG for preset apps, monogram fallback)
                .child(icon_badge)
                // Right card body
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        // Top row: Name + bound tunnel pill + edit/delete
                        .child(
                            div()
                                .w_full()
                                .min_w_0()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .overflow_hidden()
                                        .flex()
                                        .flex_wrap()
                                        .items_center()
                                        .gap(px(7.0))
                                        .child(
                                            div()
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(14.5))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(c(theme::FG))
                                                .child(app.name.clone()),
                                        )
                                        .child(
                                            div()
                                                .max_w_full()
                                                .overflow_hidden()
                                                .px(px(7.5))
                                                .py(px(2.0))
                                                .rounded(px(99.0))
                                                .bg(ca(tunnel_dot_hex, 0x16))
                                                .border_1()
                                                .border_color(ca(tunnel_dot_hex, 0x38))
                                                .flex()
                                                .items_center()
                                                .gap(px(5.0))
                                                .child(
                                                    div()
                                                        .w(px(6.0))
                                                        .h(px(6.0))
                                                        .flex_shrink_0()
                                                        .rounded(px(99.0))
                                                        .bg(c(tunnel_dot_hex)),
                                                )
                                                .child(
                                                    div()
                                                        .min_w_0()
                                                        .truncate()
                                                        .text_size(px(11.0))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(c(tunnel_dot_hex))
                                                        .child(tunnel_badge_text),
                                                ),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .flex()
                                        .items_center()
                                        .gap(px(2.0))
                                        .child(ghost_btn("编辑", theme::MUTED).on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _, _, cx| {
                                                this.open_app_form(Some(app_edit.clone()), cx);
                                            }),
                                        ))
                                        .child(ghost_btn("删除", theme::DIM).on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _, _, cx| {
                                                this.delete_app(&app_id_del, cx);
                                            }),
                                        )),
                                ),
                        )
                        // Path row
                        .child(
                            div()
                                .w_full()
                                .min_w_0()
                                .truncate()
                                .text_size(px(11.5))
                                .text_color(c(theme::DIM))
                                .child(app.executable.clone()),
                        )
                        // Bottom chips + Launch CTA row (wraps cleanly so buttons never clip!)
                        .child(
                            div()
                                .w_full()
                                .min_w_0()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .justify_between()
                                .gap(px(8.0))
                                .pt(px(4.0))
                                .child(
                                    div()
                                        .min_w_0()
                                        .max_w_full()
                                        .flex()
                                        .flex_wrap()
                                        .items_center()
                                        .gap(px(6.0))
                                        .child(
                                            div()
                                                .flex_shrink_0()
                                                .whitespace_nowrap()
                                                .px(px(7.0))
                                                .py(px(2.5))
                                                .rounded(px(5.0))
                                                .bg(c(theme::BG))
                                                .border_1()
                                                .border_color(c(theme::BORDER))
                                                .text_size(px(11.0))
                                                .text_color(c(theme::MUTED))
                                                .child(env_tag),
                                        )
                                        .when_some(args_preview, |d, args_txt| {
                                            d.child(
                                                div()
                                                    .min_w_0()
                                                    .max_w_full()
                                                    .truncate()
                                                    .px(px(7.0))
                                                    .py(px(2.5))
                                                    .rounded(px(5.0))
                                                    .bg(c(theme::BG))
                                                    .border_1()
                                                    .border_color(c(theme::BORDER))
                                                    .text_size(px(11.0))
                                                    .text_color(c(theme::DIM))
                                                    .child(args_txt),
                                            )
                                        }),
                                )
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .flex()
                                        .flex_wrap()
                                        .items_center()
                                        .gap(px(6.0))
                                        .when(has_single_inst, |d| {
                                            d.child(secondary_btn("重启并挂代理").on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _, _, cx| {
                                                    this.trigger_launch_app(
                                                        app_id_restart.clone(),
                                                        true,
                                                        cx,
                                                    );
                                                }),
                                            ))
                                        })
                                        .child(
                                            primary_btn(if is_launching {
                                                "等待隧道..."
                                            } else {
                                                "▶ 启动"
                                            })
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _, _, cx| {
                                                    this.trigger_launch_app(
                                                        app_id_launch.clone(),
                                                        false,
                                                        cx,
                                                    );
                                                }),
                                            ),
                                        ),
                                ),
                        ),
                );

            list = list.child(card);
        }

        div()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .overflow_hidden()
            .bg(c(theme::BG))
            .p(px(if compact { 14.0 } else { 18.0 }))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(
                                div()
                                    .text_size(px(14.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(c(theme::FG))
                                    .truncate()
                                    .child("代理应用"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(c(theme::DIM))
                                    .truncate()
                                    .child("仅作用于拉起的子进程树，不修改 Windows 系统代理"),
                            ),
                    )
                    .child(tinted_btn("+ 新增应用", theme::ACCENT_SOFT).on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| this.open_app_form(None, cx)),
                    )),
            )
            .child(
                div()
                    .id("apps-scroll")
                    .flex_1()
                    .min_h_0()
                    .min_w_0()
                    .w_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.apps_scroll)
                    .pr(px(2.0))
                    .child(list),
            )
    }

    fn render_logs_drawer(&self, is_short: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let total = self.logs.len();
        let expanded = self.logs_expanded;

        let mut log_rows = div().w_full().min_w_0().flex().flex_col().gap(px(4.0));
        for entry in self.logs.iter().rev().take(40) {
            let (lvl_label, lvl_col, msg_col) = match entry.level {
                LogLevel::Info => ("INFO", theme::CYAN, theme::MUTED),
                LogLevel::Warn => ("WARN", theme::AMBER, theme::LOG_WARN_FG),
                LogLevel::Error => ("ERR ", theme::RED, theme::LOG_ERR_FG),
            };
            log_rows = log_rows.child(
                div()
                    .w_full()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_size(px(11.5))
                    .child(
                        div()
                            .text_color(c(theme::DIM))
                            .flex_shrink_0()
                            .child(entry.time.clone()),
                    )
                    .child(
                        div()
                            .px(px(5.0))
                            .rounded(px(3.5))
                            .bg(ca(lvl_col, 0x1a))
                            .text_size(px(10.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(c(lvl_col))
                            .flex_shrink_0()
                            .child(lvl_label),
                    )
                    .child(
                        div()
                            .px(px(6.0))
                            .rounded(px(4.0))
                            .bg(c(theme::BG))
                            .border_1()
                            .border_color(c(theme::BORDER))
                            .text_size(px(10.5))
                            .text_color(c(theme::ACCENT_SOFT))
                            .flex_shrink_0()
                            .child(entry.tunnel_id.clone()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_color(c(msg_col))
                            .child(entry.message.clone()),
                    ),
            );
        }

        if total == 0 {
            log_rows = log_rows.child(
                div()
                    .text_size(px(11.5))
                    .text_color(c(theme::DIM))
                    .child("等待事件中… 启动隧道或应用后，连接日志会实时显示在这里。"),
            );
        }

        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .overflow_hidden()
            .bg(c(theme::CHROME))
            .border_t_1()
            .border_color(c(theme::BORDER))
            .flex()
            .flex_col()
            .child(
                div()
                    .h(px(34.0))
                    .w_full()
                    .min_w_0()
                    .px(px(16.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .flex()
                            .items_center()
                            .gap(px(10.0))
                            .cursor_pointer()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.logs_expanded = !this.logs_expanded;
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .whitespace_nowrap()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(c(theme::MUTED))
                                    .child(format!(
                                        "{} 实时日志 ({total})",
                                        if expanded { "▾" } else { "▸" }
                                    )),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(11.0))
                                    .text_color(c(theme::DIM))
                                    .child("关闭窗口自动缩入右下角托盘 · 不中断隧道"),
                            ),
                    )
                    .child(ghost_btn("清空", theme::DIM).on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            this.logs.clear();
                            this.push_local_log("system", LogLevel::Info, "日志已清空");
                            cx.notify();
                        }),
                    )),
            )
            .when(expanded, |d| {
                d.child(
                    div()
                        .id("logs-scroll")
                        .w_full()
                        .min_w_0()
                        .h(px(if is_short { 96.0 } else { 124.0 }))
                        .px(px(16.0))
                        .pb(px(10.0))
                        .overflow_y_scroll()
                        .track_scroll(&self.logs_scroll)
                        .child(log_rows),
                )
            })
    }
}

impl Render for NaviProxyView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let viewport = window.viewport_size();
        let width_f32: f32 = viewport.width.into();
        let height_f32: f32 = viewport.height.into();
        let is_stacked = width_f32 < 680.0;
        let is_compact = width_f32 < 900.0;
        let is_short = height_f32 < 580.0;
        let sidebar_width = if is_stacked {
            None
        } else if width_f32 < 820.0 {
            Some(px(252.0))
        } else if width_f32 < 960.0 {
            Some(px(278.0))
        } else {
            Some(px(306.0))
        };

        let mut body = div()
            .flex_1()
            .min_h_0()
            .min_w_0()
            .w_full()
            .flex()
            .overflow_hidden();
        if is_stacked {
            body = body.flex_col();
        }

        div()
            .flex()
            .flex_col()
            .size_full()
            .min_w_0()
            .min_h_0()
            .overflow_hidden()
            .bg(c(theme::BG))
            .text_color(c(theme::FG))
            .child(self.render_header(is_compact, cx))
            .child(self.render_toast(cx))
            .child(
                body.child(self.render_tunnels_sidebar(sidebar_width, is_compact, cx))
                    .child(self.render_apps_workspace(is_compact, cx)),
            )
            .child(self.render_logs_drawer(is_short, cx))
    }
}

// ---------------------------------------------------------------------------
// Visual Micro-Components
// ---------------------------------------------------------------------------
fn app_monogram(name: &str) -> (String, u32) {
    let lower = name.to_ascii_lowercase();
    let color = if lower.contains("antigravity") {
        theme::ACCENT_SOFT
    } else if lower.contains("cursor") {
        theme::CYAN
    } else if lower.contains("code") {
        0x2563eb
    } else if lower.contains("chrome") || lower.contains("edge") {
        theme::VIOLET
    } else if lower.contains("term") || lower.contains("wt") || lower.contains("shell") {
        theme::GREEN
    } else {
        theme::ACCENT_SOFT
    };
    let ch = name
        .trim()
        .chars()
        .next()
        .map(|c| c.to_uppercase().to_string())
        .unwrap_or_else(|| "A".to_string());
    (ch, color)
}

fn glow_dot(hex: u32) -> Div {
    div()
        .w(px(12.0))
        .h(px(12.0))
        .flex_shrink_0()
        .rounded(px(99.0))
        .bg(ca(hex, 0x26))
        .flex()
        .items_center()
        .justify_center()
        .child(div().w(px(6.5)).h(px(6.5)).rounded(px(99.0)).bg(c(hex)))
}

fn header_ghost_btn(label: &'static str) -> Div {
    div()
        .px(px(9.0))
        .py(px(5.0))
        .rounded(px(7.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .text_size(px(12.0))
        .text_color(c(theme::MUTED))
        .cursor_pointer()
        .hover(|s| s.bg(c(theme::HOVER)).text_color(c(theme::FG)))
        .child(label)
}

fn tinted_btn(label: &'static str, accent_hex: u32) -> Div {
    div()
        .px(px(9.5))
        .py(px(4.5))
        .rounded(px(6.5))
        .flex_shrink_0()
        .whitespace_nowrap()
        .bg(ca(accent_hex, 0x14))
        .border_1()
        .border_color(ca(accent_hex, 0x3a))
        .text_size(px(12.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(accent_hex))
        .cursor_pointer()
        .hover(move |s| s.bg(ca(accent_hex, 0x24)))
        .child(label)
}

fn secondary_btn(label: &'static str) -> Div {
    div()
        .px(px(10.0))
        .py(px(5.5))
        .rounded(px(7.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .bg(c(theme::SURFACE))
        .border_1()
        .border_color(c(theme::BORDER_STRONG))
        .text_size(px(12.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(theme::FG))
        .cursor_pointer()
        .hover(|s| s.bg(c(theme::HOVER)))
        .child(label)
}

fn primary_btn(label: &'static str) -> Div {
    div()
        .px(px(13.0))
        .py(px(5.5))
        .rounded(px(7.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .bg(c(theme::ACCENT))
        .text_size(px(12.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(c(theme::ACCENT_FG))
        .cursor_pointer()
        .hover(|s| s.bg(c(theme::ACCENT_HOVER)))
        .child(label)
}

fn ghost_btn(label: &'static str, fg_hex: u32) -> Div {
    div()
        .px(px(6.5))
        .py(px(3.5))
        .rounded(px(5.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .text_size(px(11.5))
        .text_color(c(fg_hex))
        .cursor_pointer()
        .hover(|s| s.bg(c(theme::HOVER)).text_color(c(theme::FG)))
        .child(label)
}

fn field_label(label: &'static str) -> Div {
    div()
        .text_size(px(11.5))
        .font_weight(FontWeight::MEDIUM)
        .text_color(c(theme::MUTED))
        .child(label)
}

fn field_group(label: &'static str, input: Entity<TextInput>) -> Div {
    div()
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(px(5.0))
        .child(field_label(label))
        .child(input)
}

fn checkbox_box(checked: bool) -> Div {
    div()
        .w(px(15.0))
        .h(px(15.0))
        .rounded(px(4.0))
        .bg(if checked {
            c(theme::ACCENT)
        } else {
            c(theme::INPUT_BG)
        })
        .border_1()
        .border_color(if checked {
            c(theme::ACCENT_SOFT)
        } else {
            c(theme::INPUT_BORDER)
        })
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(10.5))
        .font_weight(FontWeight::BOLD)
        .text_color(c(theme::ACCENT_FG))
        .when(checked, |d| d.child("✓"))
}
