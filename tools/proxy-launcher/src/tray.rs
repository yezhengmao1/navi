use crate::config::{AppConfig, TunnelMode};
use crate::tunnel::TunnelStatus;
use async_channel::Sender;
use std::collections::HashMap;
use std::sync::Arc;
use tray_icon::menu::{Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverallStatus {
    Connected,
    Connecting,
    Error,
    Idle,
}

#[derive(Debug, Clone)]
pub enum TrayCommand {
    ToggleWindow,
    ShowWindow,
    LaunchApp(String),
    ToggleTunnel(String),
    ReconnectAll,
    OpenConfig,
    Quit,
}

#[derive(Debug, Clone)]
pub enum TrayEventRaw {
    Icon(TrayIconEvent),
    Menu(MenuEvent),
}

pub struct TrayController {
    tray: TrayIcon,
    menu_actions: HashMap<MenuId, TrayCommand>,
    last_status: OverallStatus,
}

impl TrayController {
    pub fn init(
        config: &AppConfig,
        statuses: &HashMap<String, TunnelStatus>,
        tx: Sender<TrayEventRaw>,
    ) -> Result<Self, String> {
        let tx_icon = tx.clone();
        TrayIconEvent::set_event_handler(Some(move |ev: TrayIconEvent| {
            let _ = tx_icon.try_send(TrayEventRaw::Icon(ev));
        }));

        let tx_menu = tx;
        MenuEvent::set_event_handler(Some(Arc::new(move |ev: MenuEvent| {
            let _ = tx_menu.try_send(TrayEventRaw::Menu(ev));
        })));

        let overall = compute_overall_status(statuses);
        let (menu, actions) = build_menu(config, statuses);
        let icon = build_tray_icon(overall)?;
        let tooltip = build_tooltip(config, statuses);

        let tray = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip(tooltip)
            .with_icon(icon)
            .build()
            .map_err(|e| format!("创建系统托盘失败: {e}"))?;

        Ok(Self {
            tray,
            menu_actions: actions,
            last_status: overall,
        })
    }

    pub fn refresh(&mut self, config: &AppConfig, statuses: &HashMap<String, TunnelStatus>) {
        let overall = compute_overall_status(statuses);
        if overall != self.last_status {
            if let Ok(icon) = build_tray_icon(overall) {
                let _ = self.tray.set_icon(Some(icon));
            }
            self.last_status = overall;
        }
        let _ = self.tray.set_tooltip(Some(build_tooltip(config, statuses)));
        let (menu, actions) = build_menu(config, statuses);
        self.tray.set_menu(Some(Box::new(menu)));
        self.menu_actions = actions;
    }

    pub fn resolve_event(&self, raw: TrayEventRaw) -> Option<TrayCommand> {
        match raw {
            TrayEventRaw::Icon(TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }) => Some(TrayCommand::ToggleWindow),
            TrayEventRaw::Icon(TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            }) => Some(TrayCommand::ShowWindow),
            TrayEventRaw::Menu(ev) => self.menu_actions.get(&ev.id).cloned(),
            _ => None,
        }
    }
}

pub fn compute_overall_status(statuses: &HashMap<String, TunnelStatus>) -> OverallStatus {
    let mut any_connected = false;
    let mut any_connecting = false;
    let mut any_error = false;
    for st in statuses.values() {
        match st {
            TunnelStatus::Connected { .. } => any_connected = true,
            TunnelStatus::Connecting | TunnelStatus::Reconnecting { .. } => any_connecting = true,
            TunnelStatus::Error(_) => any_error = true,
            TunnelStatus::Stopped => {}
        }
    }
    if any_connected {
        OverallStatus::Connected
    } else if any_connecting {
        OverallStatus::Connecting
    } else if any_error {
        OverallStatus::Error
    } else {
        OverallStatus::Idle
    }
}

fn build_tooltip(config: &AppConfig, statuses: &HashMap<String, TunnelStatus>) -> String {
    let online: Vec<String> = config
        .tunnels
        .iter()
        .filter(|t| {
            statuses
                .get(&t.id)
                .map(|s| s.is_connected())
                .unwrap_or(false)
        })
        .map(|t| format!("{} (:{} )", t.name, t.local_port).replace(" )", ")"))
        .collect();
    if online.is_empty() {
        "Navi Proxy — 未连接隧道".to_string()
    } else {
        format!("Navi Proxy — 在线: {}", online.join(", "))
    }
}

fn build_menu(
    config: &AppConfig,
    statuses: &HashMap<String, TunnelStatus>,
) -> (Menu, HashMap<MenuId, TrayCommand>) {
    let menu = Menu::new();
    let mut actions = HashMap::new();

    let toggle_win = MenuItem::new("显示 / 隐藏主面板", true, None);
    actions.insert(toggle_win.id().clone(), TrayCommand::ToggleWindow);
    let _ = menu.append(&toggle_win);

    if !config.apps.is_empty() {
        let _ = menu.append(&PredefinedMenuItem::separator());
        for app in &config.apps {
            let suffix = config
                .find_tunnel(&app.tunnel_id)
                .map(|t| format!(" ({}:{})", t.ssh_host, t.local_port))
                .unwrap_or_default();
            let item = MenuItem::new(format!("启动 {}{}", app.name, suffix), true, None);
            actions.insert(item.id().clone(), TrayCommand::LaunchApp(app.id.clone()));
            let _ = menu.append(&item);
        }
    }

    if !config.tunnels.is_empty() {
        let _ = menu.append(&PredefinedMenuItem::separator());
        for tunnel in &config.tunnels {
            let st = statuses
                .get(&tunnel.id)
                .cloned()
                .unwrap_or(TunnelStatus::Stopped);
            let dot = match st {
                TunnelStatus::Connected { .. } => "●",
                TunnelStatus::Connecting | TunnelStatus::Reconnecting { .. } => "◐",
                TunnelStatus::Error(_) => "✕",
                TunnelStatus::Stopped => "○",
            };
            let verb = if st.is_active() { "停止" } else { "启动" };
            let mode_tag = match tunnel.mode {
                TunnelMode::Socks5 => "SOCKS5",
                TunnelMode::LocalForward => "-L",
            };
            let label = format!(
                "{dot} [{}] {} (:{} ) — {verb}",
                mode_tag, tunnel.name, tunnel.local_port
            )
            .replace(" )", ")");
            let item = MenuItem::new(label, true, None);
            actions.insert(
                item.id().clone(),
                TrayCommand::ToggleTunnel(tunnel.id.clone()),
            );
            let _ = menu.append(&item);
        }
        let reconnect = MenuItem::new("重连全部活跃隧道", true, None);
        actions.insert(reconnect.id().clone(), TrayCommand::ReconnectAll);
        let _ = menu.append(&reconnect);
    }

    let _ = menu.append(&PredefinedMenuItem::separator());
    let open_cfg = MenuItem::new("打开配置文件 (config.toml)", true, None);
    actions.insert(open_cfg.id().clone(), TrayCommand::OpenConfig);
    let _ = menu.append(&open_cfg);

    let quit = MenuItem::new("退出 Navi Proxy", true, None);
    actions.insert(quit.id().clone(), TrayCommand::Quit);
    let _ = menu.append(&quit);

    (menu, actions)
}

#[inline]
fn clamp01(v: f32) -> f32 {
    v.clamp(0.0, 1.0)
}

#[inline]
fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = clamp01((x - e0) / (e1 - e0));
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

#[inline]
fn sd_rounded_box(px: f32, py: f32, bx: f32, by: f32, r: f32) -> f32 {
    let qx = px.abs() - bx + r;
    let qy = py.abs() - by + r;
    qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - r
}

#[inline]
fn sd_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let (pax, pay) = (px - ax, py - ay);
    let (bax, bay) = (bx - ax, by - ay);
    let h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay + 1e-12));
    (pax - bax * h).hypot(pay - bay * h)
}

/// 4x supersampled crisp squircle dual-chevron icon with bottom-right jewel status dot.
fn build_tray_icon(status: OverallStatus) -> Result<Icon, String> {
    const SIZE: usize = 32;
    const SSAA: usize = 4;
    let inv_ss = 1.0 / ((SSAA * SSAA) as f32);
    let mut rgba = vec![0u8; SIZE * SIZE * 4];

    let dot_rgb: (f32, f32, f32) = match status {
        OverallStatus::Connected => (0x22 as f32, 0xc5 as f32, 0x5e as f32),
        OverallStatus::Connecting => (0x38 as f32, 0xbd as f32, 0xf8 as f32),
        OverallStatus::Error => (0xf4 as f32, 0x3f as f32, 0x5e as f32),
        OverallStatus::Idle => (0x64 as f32, 0x74 as f32, 0x8b as f32),
    };

    for y in 0..SIZE {
        for x in 0..SIZE {
            let (mut sr, mut sg, mut sb, mut sa) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            for sy in 0..SSAA {
                for sx in 0..SSAA {
                    let u = (x as f32 + (sx as f32 + 0.5) / SSAA as f32) / SIZE as f32 * 2.0 - 1.0;
                    let v = (y as f32 + (sy as f32 + 0.5) / SSAA as f32) / SIZE as f32 * 2.0 - 1.0;

                    let (mut r, mut g, mut b, mut a) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);

                    // Squircle body
                    let d_box = sd_rounded_box(u, v, 0.90, 0.90, 0.28);
                    if d_box <= 0.025 {
                        let cov = 1.0 - smoothstep(-0.02, 0.02, d_box);
                        let gy = clamp01((v + 0.90) / 1.80);
                        r = lerp(0x16 as f32, 0x0b as f32, gy);
                        g = lerp(0x1b as f32, 0x0e as f32, gy);
                        b = lerp(0x33 as f32, 0x19 as f32, gy);

                        let rad = (u * 0.9).hypot((v + 0.08) * 1.1);
                        let glow = (-rad * rad * 2.6).exp() * 0.42;
                        r = lerp(r, 0x63 as f32, glow);
                        g = lerp(g, 0x66 as f32, glow);
                        b = lerp(b, 0xf1 as f32, glow);

                        // Subtle rim highlight
                        let rim =
                            smoothstep(-0.075, -0.015, d_box) * (1.0 - smoothstep(-0.015, 0.015, d_box));
                        let rim_b = lerp(0.60, 0.18, gy);
                        r = lerp(r, 0xa5 as f32, rim * rim_b);
                        g = lerp(g, 0xb4 as f32, rim * rim_b);
                        b = lerp(b, 0xfc as f32, rim * rim_b);

                        // Dual forward chevrons (shifted slightly up-left to balance status dot)
                        let cu = u + 0.06;
                        let cv = v + 0.06;
                        let sw = 0.095;
                        let d_back = sd_segment(cu, cv, -0.44, -0.35, -0.07, 0.0)
                            .min(sd_segment(cu, cv, -0.44, 0.35, -0.07, 0.0))
                            - sw;
                        let d_front = sd_segment(cu, cv, 0.02, -0.35, 0.42, 0.0)
                            .min(sd_segment(cu, cv, 0.02, 0.35, 0.42, 0.0))
                            - sw;

                        let a_back = 1.0 - smoothstep(-0.025, 0.025, d_back);
                        if a_back > 0.0 {
                            let t = clamp01((cu + 0.45) / 0.55);
                            r = lerp(r, lerp(0x81 as f32, 0x38 as f32, t), a_back * 0.95);
                            g = lerp(g, lerp(0x8c as f32, 0xbd as f32, t), a_back * 0.95);
                            b = lerp(b, 0xf8 as f32, a_back * 0.95);
                        }

                        let a_front = 1.0 - smoothstep(-0.025, 0.025, d_front);
                        if a_front > 0.0 {
                            let t = clamp01((cv + 0.35) / 0.70);
                            r = lerp(r, lerp(255.0, 0xc7 as f32, t), a_front);
                            g = lerp(g, lerp(255.0, 0xe8 as f32, t), a_front);
                            b = lerp(b, 255.0, a_front);
                        }

                        a = cov;
                    }

                    // Bottom-right status jewel dot (center 0.58, 0.58)
                    let sd = (u - 0.58).hypot(v - 0.58);
                    if sd <= 0.40 {
                        let ring_a = 1.0 - smoothstep(0.36, 0.40, sd);
                        let dot_a = 1.0 - smoothstep(0.24, 0.28, sd);
                        // Dark cutout collar
                        r = lerp(r, 0x09 as f32, ring_a);
                        g = lerp(g, 0x0b as f32, ring_a);
                        b = lerp(b, 0x10 as f32, ring_a);
                        a = a.max(ring_a);
                        // Bright jewel dot
                        if dot_a > 0.0 {
                            r = lerp(r, dot_rgb.0, dot_a);
                            g = lerp(g, dot_rgb.1, dot_a);
                            b = lerp(b, dot_rgb.2, dot_a);
                            a = a.max(dot_a);
                        }
                    }

                    sr += r * a;
                    sg += g * a;
                    sb += b * a;
                    sa += a;
                }
            }

            let idx = (y * SIZE + x) * 4;
            let fa = sa * inv_ss;
            if fa > 1e-5 {
                rgba[idx] = (clamp01((sr * inv_ss / fa) / 255.0) * 255.0) as u8;
                rgba[idx + 1] = (clamp01((sg * inv_ss / fa) / 255.0) * 255.0) as u8;
                rgba[idx + 2] = (clamp01((sb * inv_ss / fa) / 255.0) * 255.0) as u8;
                rgba[idx + 3] = (clamp01(fa) * 255.0) as u8;
            }
        }
    }

    Icon::from_rgba(rgba, SIZE as u32, SIZE as u32).map_err(|e| format!("构造托盘图标失败: {e}"))
}

#[cfg(windows)]
pub mod win32 {
    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HWND};
    use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, ICON_BIG, ICON_SMALL, IMAGE_ICON, IsIconic, IsWindowVisible, LR_DEFAULTSIZE,
        LR_SHARED, LoadImageW, SW_HIDE, SW_RESTORE, SW_SHOW, SendMessageW, SetForegroundWindow,
        ShowWindow, WM_SETICON,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn acquire_single_instance(window_title: &str) -> bool {
        let mutex_name = to_wide("Local\\NaviProxyLauncherSingleInstanceV1");
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            if !handle.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
                let title_w = to_wide(window_title);
                let hwnd = FindWindowW(std::ptr::null(), title_w.as_ptr());
                if !hwnd.is_null() {
                    ShowWindow(hwnd, SW_SHOW);
                    ShowWindow(hwnd, SW_RESTORE);
                    SetForegroundWindow(hwnd);
                }
                return false;
            }
            true
        }
    }

    /// Enable Windows 10/11 porcelain light titlebar matching `#FAFBFD`
    /// and apply the embedded resource #1 icon to the titlebar & taskbar.
    pub fn style_native_window(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        unsafe {
            let hwnd = hwnd_raw as HWND;
            // DWMWA_USE_IMMERSIVE_DARK_MODE = 20 (0 = light mode)
            let dark: i32 = 0;
            let _ = DwmSetWindowAttribute(
                hwnd,
                20,
                &dark as *const i32 as *const _,
                std::mem::size_of::<i32>() as u32,
            );
            // DWMWA_CAPTION_COLOR = 35 (Win11): COLORREF is 0x00BBGGRR for #FAFBFD
            let caption_bgr: u32 = 0x00FD_FBFA;
            let _ = DwmSetWindowAttribute(
                hwnd,
                35,
                &caption_bgr as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );
            // DWMWA_TEXT_COLOR = 36 (Win11): COLORREF is 0x00BBGGRR for #0F172A
            let text_bgr: u32 = 0x002A_170F;
            let _ = DwmSetWindowAttribute(
                hwnd,
                36,
                &text_bgr as *const u32 as *const _,
                std::mem::size_of::<u32>() as u32,
            );

            // Load embedded icon resource ID 1 for both small titlebar icon & big taskbar icon
            let hinst = GetModuleHandleW(std::ptr::null());
            let res_id = 1usize as *const u16;
            let small_icon = LoadImageW(hinst, res_id, IMAGE_ICON, 16, 16, LR_SHARED);
            if !small_icon.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, small_icon as isize);
            }
            let big_icon = LoadImageW(hinst, res_id, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE | LR_SHARED);
            if !big_icon.is_null() {
                SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, big_icon as isize);
            }
        }
    }

    pub fn hide_window(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        unsafe {
            ShowWindow(hwnd_raw as HWND, SW_HIDE);
        }
    }

    pub fn show_window(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        unsafe {
            let hwnd = hwnd_raw as HWND;
            ShowWindow(hwnd, SW_SHOW);
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            SetForegroundWindow(hwnd);
        }
    }

    pub fn is_visible(hwnd_raw: isize) -> bool {
        if hwnd_raw == 0 {
            return true;
        }
        unsafe { IsWindowVisible(hwnd_raw as HWND) != 0 && IsIconic(hwnd_raw as HWND) == 0 }
    }
}

#[cfg(not(windows))]
pub mod win32 {
    pub fn acquire_single_instance(_window_title: &str) -> bool {
        true
    }
    pub fn style_native_window(_hwnd_raw: isize) {}
    pub fn hide_window(_hwnd_raw: isize) {}
    pub fn show_window(_hwnd_raw: isize) {}
    pub fn is_visible(_hwnd_raw: isize) -> bool {
        true
    }
}
