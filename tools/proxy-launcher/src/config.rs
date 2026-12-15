use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default)]
    pub settings: GeneralSettings,
    #[serde(default)]
    pub tunnels: Vec<TunnelConfig>,
    #[serde(default)]
    pub apps: Vec<AppProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneralSettings {
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default = "default_reconnect_secs")]
    pub reconnect_delay_secs: u64,
    #[serde(default = "default_no_proxy")]
    pub default_no_proxy: String,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            start_minimized: false,
            reconnect_delay_secs: 5,
            default_no_proxy: default_no_proxy(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TunnelMode {
    #[default]
    Socks5,
    LocalForward,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub mode: TunnelMode,
    pub ssh_host: String,
    #[serde(default = "default_bind_addr")]
    pub bind_addr: String,
    pub local_port: u16,
    #[serde(default = "default_bind_addr")]
    pub remote_host: String,
    #[serde(default)]
    pub remote_port: u16,
    #[serde(default)]
    pub display_url_path: String,
    #[serde(default)]
    pub auto_start: bool,
    #[serde(default)]
    pub extra_ssh_args: Vec<String>,
}

impl TunnelConfig {
    pub fn proxy_url(&self) -> String {
        format!("socks5://{}:{}", self.bind_addr, self.local_port)
    }

    pub fn listen_addr(&self) -> String {
        format!("{}:{}", self.bind_addr, self.local_port)
    }

    pub fn effective_remote_port(&self) -> u16 {
        if self.remote_port == 0 {
            self.local_port
        } else {
            self.remote_port
        }
    }

    pub fn forward_spec(&self) -> String {
        let rhost = if self.remote_host.trim().is_empty() {
            "127.0.0.1"
        } else {
            self.remote_host.trim()
        };
        format!(
            "{}:{}:{}:{}",
            self.bind_addr,
            self.local_port,
            rhost,
            self.effective_remote_port()
        )
    }

    pub fn copyable_endpoint(&self) -> String {
        match self.mode {
            TunnelMode::Socks5 => self.proxy_url(),
            TunnelMode::LocalForward => {
                let path = self.display_url_path.trim();
                if path.is_empty() {
                    format!("http://{}:{}", self.bind_addr, self.local_port)
                } else if path.starts_with('/') {
                    format!("http://{}:{}{}", self.bind_addr, self.local_port, path)
                } else {
                    format!("http://{}:{}/{}", self.bind_addr, self.local_port, path)
                }
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvPair {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppProfile {
    pub id: String,
    pub name: String,
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub tunnel_id: String,
    #[serde(default = "default_true")]
    pub inject_proxy_env: bool,
    #[serde(default)]
    pub unset_env: Vec<String>,
    #[serde(default)]
    pub extra_env: Vec<EnvPair>,
    #[serde(default)]
    pub working_dir: String,
    #[serde(default)]
    pub single_instance_process: String,
}

fn default_true() -> bool {
    true
}

fn default_reconnect_secs() -> u64 {
    5
}

fn default_no_proxy() -> String {
    "localhost,127.0.0.1".to_string()
}

fn default_bind_addr() -> String {
    "127.0.0.1".to_string()
}

pub fn config_file_path() -> PathBuf {
    // Portable mode: if `navi-proxy.toml` sits beside the executable, use it.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let portable = dir.join("navi-proxy.toml");
            if portable.exists() {
                return portable;
            }
        }
    }
    let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("navi-proxy").join("config.toml")
}

/// Discover concrete Host aliases from `~/.ssh/config`.
pub fn discover_ssh_hosts() -> Vec<String> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let ssh_cfg = home.join(".ssh").join("config");
    let Ok(content) = fs::read_to_string(ssh_cfg) else {
        return Vec::new();
    };
    let mut hosts = Vec::new();
    let mut seen = HashSet::new();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        if key.eq_ignore_ascii_case("Host") {
            for pat in parts {
                if pat.contains('*') || pat.contains('?') || pat.starts_with('!') {
                    continue;
                }
                if seen.insert(pat.to_string()) {
                    hosts.push(pat.to_string());
                }
            }
        }
    }
    hosts
}

impl AppConfig {
    pub fn default_seeded() -> Self {
        let discovered = discover_ssh_hosts();
        let mut tunnels = Vec::new();

        if discovered.is_empty() {
            tunnels.push(TunnelConfig {
                id: "cpu_dev_env".to_string(),
                name: "cpu_dev_env".to_string(),
                mode: TunnelMode::Socks5,
                ssh_host: "cpu_dev_env".to_string(),
                bind_addr: "127.0.0.1".to_string(),
                local_port: 1080,
                remote_host: "127.0.0.1".to_string(),
                remote_port: 0,
                display_url_path: String::new(),
                auto_start: true,
                extra_ssh_args: Vec::new(),
            });
        } else {
            for (idx, host) in discovered.into_iter().enumerate() {
                let port = 1080u16.saturating_add(idx as u16);
                tunnels.push(TunnelConfig {
                    id: slugify(&host),
                    name: host.clone(),
                    mode: TunnelMode::Socks5,
                    ssh_host: host,
                    bind_addr: "127.0.0.1".to_string(),
                    local_port: port,
                    remote_host: "127.0.0.1".to_string(),
                    remote_port: 0,
                    display_url_path: String::new(),
                    auto_start: idx == 0,
                    extra_ssh_args: Vec::new(),
                });
            }
        }

        let primary_tunnel = tunnels
            .first()
            .map(|t| t.id.clone())
            .unwrap_or_else(|| "cpu_dev_env".to_string());

        let apps = vec![AppProfile {
            id: "antigravity".to_string(),
            name: "Antigravity".to_string(),
            executable: "%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe".to_string(),
            args: vec!["--proxy-server={proxy}".to_string()],
            tunnel_id: primary_tunnel,
            inject_proxy_env: true,
            unset_env: vec![
                "ELECTRON_RUN_AS_NODE".to_string(),
                "ELECTRON_NO_ATTACH_CONSOLE".to_string(),
            ],
            extra_env: Vec::new(),
            working_dir: String::new(),
            single_instance_process: "Antigravity.exe".to_string(),
        }];

        Self {
            settings: GeneralSettings::default(),
            tunnels,
            apps,
        }
    }

    pub fn load_or_create() -> (Self, PathBuf, Option<String>) {
        let path = config_file_path();
        if path.exists() {
            match fs::read_to_string(&path) {
                Ok(raw) => match toml::from_str::<AppConfig>(&raw) {
                    Ok(cfg) => return (cfg, path, None),
                    Err(err) => {
                        let fallback = Self::default_seeded();
                        return (
                            fallback,
                            path,
                            Some(format!("配置文件解析失败，已回退默认配置: {err}")),
                        );
                    }
                },
                Err(err) => {
                    let fallback = Self::default_seeded();
                    return (
                        fallback,
                        path,
                        Some(format!("读取配置失败: {err}")),
                    );
                }
            }
        }
        let cfg = Self::default_seeded();
        let warn = cfg.save_to(&path).err();
        (cfg, path, warn)
    }

    pub fn save_to(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建配置目录失败 ({}): {e}", parent.display()))?;
        }
        let content =
            toml::to_string_pretty(self).map_err(|e| format!("序列化 TOML 失败: {e}"))?;
        let tmp = path.with_extension("toml.tmp");
        fs::write(&tmp, content).map_err(|e| format!("写入临时配置失败: {e}"))?;
        fs::rename(&tmp, path).map_err(|e| format!("保存配置文件失败: {e}"))?;
        Ok(())
    }

    pub fn find_tunnel(&self, id: &str) -> Option<&TunnelConfig> {
        self.tunnels.iter().find(|t| t.id == id)
    }

    pub fn find_app(&self, id: &str) -> Option<&AppProfile> {
        self.apps.iter().find(|a| a.id == id)
    }
}

pub fn slugify(input: &str) -> String {
    let mut out = String::new();
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        format!(
            "item-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        )
    } else {
        out
    }
}

pub fn unique_id(base: &str, existing: &[String]) -> String {
    let slug = slugify(base);
    if !existing.iter().any(|e| e == &slug) {
        return slug;
    }
    for n in 2..1000 {
        let cand = format!("{slug}-{n}");
        if !existing.iter().any(|e| e == &cand) {
            return cand;
        }
    }
    format!("{slug}-x")
}

/// Expand `%ENV_VAR%` patterns in Windows paths / values.
pub fn expand_env_vars(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '%' {
            if let Some(end_rel) = chars[i + 1..].iter().position(|&c| c == '%') {
                let end = i + 1 + end_rel;
                let var_name: String = chars[i + 1..end].iter().collect();
                if !var_name.is_empty() {
                    if let Some(val) = lookup_env_case_insensitive(&var_name) {
                        result.push_str(&val);
                        i = end + 1;
                        continue;
                    }
                }
            }
        }
        result.push(chars[i]);
        i += 1;
    }
    result
}

fn lookup_env_case_insensitive(name: &str) -> Option<String> {
    if let Ok(v) = std::env::var(name) {
        return Some(v);
    }
    for (k, v) in std::env::vars() {
        if k.eq_ignore_ascii_case(name) {
            return Some(v);
        }
    }
    None
}

/// Split an argument string respecting double/single quotes.
pub fn parse_args_line(line: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    for ch in line.chars() {
        match in_quote {
            Some(q) if ch == q => in_quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => in_quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    args.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        args.push(cur);
    }
    args
}

pub fn format_args_line(args: &[String]) -> String {
    args.iter()
        .map(|a| {
            if a.contains(' ') || a.contains('\t') {
                format!("\"{a}\"")
            } else {
                a.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Debug, Clone)]
pub struct AppPreset {
    pub label: &'static str,
    pub name: &'static str,
    pub executable: &'static str,
    pub args: &'static str,
    pub inject_proxy_env: bool,
    pub unset_env: &'static str,
    pub single_instance: &'static str,
}

pub const APP_PRESETS: &[AppPreset] = &[
    AppPreset {
        label: "Antigravity",
        name: "Antigravity",
        executable: "%LOCALAPPDATA%\\Programs\\Antigravity\\Antigravity.exe",
        args: "--proxy-server={proxy}",
        inject_proxy_env: true,
        unset_env: "ELECTRON_RUN_AS_NODE,ELECTRON_NO_ATTACH_CONSOLE",
        single_instance: "Antigravity.exe",
    },
    AppPreset {
        label: "Cursor",
        name: "Cursor",
        executable: "%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe",
        args: "--proxy-server={proxy}",
        inject_proxy_env: true,
        unset_env: "ELECTRON_RUN_AS_NODE,ELECTRON_NO_ATTACH_CONSOLE",
        single_instance: "Cursor.exe",
    },
    AppPreset {
        label: "VS Code",
        name: "VS Code",
        executable: "%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe",
        args: "--proxy-server={proxy}",
        inject_proxy_env: true,
        unset_env: "ELECTRON_RUN_AS_NODE,ELECTRON_NO_ATTACH_CONSOLE",
        single_instance: "Code.exe",
    },
    AppPreset {
        label: "Chrome",
        name: "Chrome (代理)",
        executable: "%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe",
        args: "--proxy-server={proxy} --user-data-dir=%TEMP%\\navi-chrome-proxy",
        inject_proxy_env: false,
        unset_env: "",
        single_instance: "",
    },
    AppPreset {
        label: "代理终端",
        name: "Windows Terminal (代理)",
        executable: "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\wt.exe",
        args: "",
        inject_proxy_env: true,
        unset_env: "",
        single_instance: "",
    },
];
