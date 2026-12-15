use crate::config::{AppProfile, TunnelConfig, expand_env_vars};
use std::path::Path;
use std::process::{Command, Stdio};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub fn substitute_placeholders(raw: &str, tunnel: &TunnelConfig) -> String {
    let proxy = tunnel.proxy_url();
    let expanded = raw
        .replace("{proxy}", &proxy)
        .replace("{host}", &tunnel.bind_addr)
        .replace("{port}", &tunnel.local_port.to_string());
    expand_env_vars(&expanded)
}

pub fn launch_app(
    app: &AppProfile,
    tunnel: &TunnelConfig,
    default_no_proxy: &str,
) -> Result<String, String> {
    let exe_expanded = expand_env_vars(app.executable.trim());
    if exe_expanded.is_empty() {
        return Err("可执行文件路径为空".to_string());
    }
    if (exe_expanded.contains('\\') || exe_expanded.contains('/'))
        && !Path::new(&exe_expanded).exists()
    {
        return Err(format!("找不到程序文件: {exe_expanded}"));
    }

    let proxy_url = tunnel.proxy_url();
    let expanded_args: Vec<String> = app
        .args
        .iter()
        .map(|a| substitute_placeholders(a, tunnel))
        .collect();

    let mut cmd = Command::new(&exe_expanded);
    cmd.args(&expanded_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    for key in &app.unset_env {
        let k = key.trim();
        if !k.is_empty() {
            cmd.env_remove(k);
        }
    }

    if app.inject_proxy_env {
        cmd.env("HTTP_PROXY", &proxy_url)
            .env("HTTPS_PROXY", &proxy_url)
            .env("ALL_PROXY", &proxy_url)
            .env("NO_PROXY", default_no_proxy);
    }

    for pair in &app.extra_env {
        let k = pair.key.trim();
        if !k.is_empty() {
            cmd.env(k, substitute_placeholders(&pair.value, tunnel));
        }
    }

    let wd = expand_env_vars(app.working_dir.trim());
    if !wd.is_empty() && Path::new(&wd).is_dir() {
        cmd.current_dir(&wd);
    }

    cmd.spawn()
        .map_err(|e| format!("启动 {} 失败: {e}", app.name))?;

    Ok(format!("已通过 {proxy_url} 启动 {}", app.name))
}

pub fn is_process_running(image_name: &str) -> bool {
    let trimmed = image_name.trim();
    if trimmed.is_empty() {
        return false;
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("tasklist.exe");
        cmd.args(["/FI", &format!("IMAGENAME eq {trimmed}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            let stdout = String::from_utf8_lossy(&out.stdout).to_ascii_lowercase();
            return stdout.contains(&trimmed.to_ascii_lowercase());
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        false
    }
}

pub fn terminate_process(image_name: &str) -> Result<(), String> {
    let trimmed = image_name.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill.exe");
        cmd.args(["/IM", trimmed, "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW);
        let out = cmd
            .output()
            .map_err(|e| format!("执行 taskkill 失败: {e}"))?;
        if !out.status.success() && is_process_running(trimmed) {
            return Err(format!("无法关闭 {trimmed}"));
        }
        std::thread::sleep(std::time::Duration::from_millis(600));
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = trimmed;
        Ok(())
    }
}

pub fn open_path_in_shell(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/C", "start", "", &path.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| format!("打开文件失败: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Ok(())
    }
}
