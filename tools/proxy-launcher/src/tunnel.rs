use crate::config::{TunnelConfig, TunnelMode};
use async_channel::Sender;
use chrono::Local;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Process-wide Windows Job Object with KILL_ON_JOB_CLOSE so no orphan `ssh.exe`
/// can ever survive if `navi-proxy.exe` crashes or is force-terminated.
#[cfg(windows)]
fn assign_child_to_kill_job(child: &Child) {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();
    let job_raw = *JOB_HANDLE.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let _ = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        job as usize
    });

    if job_raw != 0 {
        unsafe {
            let _ = AssignProcessToJobObject(job_raw as HANDLE, child.as_raw_handle() as HANDLE);
        }
    }
}

#[cfg(not(windows))]
fn assign_child_to_kill_job(_child: &Child) {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TunnelStatus {
    Stopped,
    Connecting,
    Connected {
        rtt_ms: Option<u64>,
        external: bool,
    },
    Reconnecting {
        retry_in_secs: u64,
        reason: String,
    },
    Error(String),
}

impl TunnelStatus {
    pub fn is_connected(&self) -> bool {
        matches!(self, TunnelStatus::Connected { .. })
    }

    pub fn is_active(&self) -> bool {
        !matches!(self, TunnelStatus::Stopped | TunnelStatus::Error(_))
    }

    pub fn label(&self) -> String {
        match self {
            TunnelStatus::Stopped => "已停止".to_string(),
            TunnelStatus::Connecting => "连接中...".to_string(),
            TunnelStatus::Connected { rtt_ms, external } => {
                let prefix = if *external { "复用外部" } else { "在线" };
                match rtt_ms {
                    Some(ms) => format!("{prefix} · {ms}ms"),
                    None => prefix.to_string(),
                }
            }
            TunnelStatus::Reconnecting { retry_in_secs, .. } => {
                format!("重连中 ({retry_in_secs}s)")
            }
            TunnelStatus::Error(_) => "异常".to_string(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LogEntry {
    pub time: String,
    pub tunnel_id: String,
    pub level: LogLevel,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone)]
pub enum TunnelEvent {
    StatusChanged {
        tunnel_id: String,
        status: TunnelStatus,
    },
    Log(LogEntry),
}

struct TunnelHandle {
    stop_flag: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
}

pub struct TunnelManager {
    handles: Mutex<HashMap<String, TunnelHandle>>,
    states: Arc<Mutex<HashMap<String, TunnelStatus>>>,
    tx: Sender<TunnelEvent>,
    reconnect_delay_secs: u64,
}

impl TunnelManager {
    pub fn new(tx: Sender<TunnelEvent>, reconnect_delay_secs: u64) -> Self {
        Self {
            handles: Mutex::new(HashMap::new()),
            states: Arc::new(Mutex::new(HashMap::new())),
            tx,
            reconnect_delay_secs: reconnect_delay_secs.max(1),
        }
    }

    pub fn get_status(&self, tunnel_id: &str) -> TunnelStatus {
        self.states
            .lock()
            .unwrap()
            .get(tunnel_id)
            .cloned()
            .unwrap_or(TunnelStatus::Stopped)
    }

    pub fn start_tunnel(&self, cfg: TunnelConfig) {
        self.stop_tunnel(&cfg.id);

        let stop_flag = Arc::new(AtomicBool::new(false));
        let child_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));

        {
            let mut handles = self.handles.lock().unwrap();
            handles.insert(
                cfg.id.clone(),
                TunnelHandle {
                    stop_flag: stop_flag.clone(),
                    child: child_slot.clone(),
                },
            );
        }

        let tx = self.tx.clone();
        let states = self.states.clone();
        let reconnect_delay = self.reconnect_delay_secs;

        std::thread::spawn(move || {
            run_tunnel_supervisor(cfg, stop_flag, child_slot, states, tx, reconnect_delay);
        });
    }

    pub fn stop_tunnel(&self, tunnel_id: &str) {
        let removed = {
            let mut handles = self.handles.lock().unwrap();
            handles.remove(tunnel_id)
        };
        if let Some(handle) = removed {
            handle.stop_flag.store(true, Ordering::SeqCst);
            if let Ok(mut guard) = handle.child.lock() {
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
            emit_status(&self.states, &self.tx, tunnel_id, TunnelStatus::Stopped);
            emit_log(&self.tx, tunnel_id, LogLevel::Info, "隧道已手动停止");
        }
    }

    pub fn stop_all(&self) {
        let ids: Vec<String> = {
            let handles = self.handles.lock().unwrap();
            handles.keys().cloned().collect()
        };
        for id in ids {
            self.stop_tunnel(&id);
        }
    }
}

impl Drop for TunnelManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

fn emit_status(
    states: &Arc<Mutex<HashMap<String, TunnelStatus>>>,
    tx: &Sender<TunnelEvent>,
    tunnel_id: &str,
    status: TunnelStatus,
) {
    if let Ok(mut map) = states.lock() {
        map.insert(tunnel_id.to_string(), status.clone());
    }
    let _ = tx.try_send(TunnelEvent::StatusChanged {
        tunnel_id: tunnel_id.to_string(),
        status,
    });
}

fn emit_log(tx: &Sender<TunnelEvent>, tunnel_id: &str, level: LogLevel, msg: impl Into<String>) {
    let _ = tx.try_send(TunnelEvent::Log(LogEntry {
        time: Local::now().format("%H:%M:%S").to_string(),
        tunnel_id: tunnel_id.to_string(),
        level,
        message: msg.into(),
    }));
}

pub fn probe_tcp_port(bind_addr: &str, port: u16, timeout_ms: u64) -> Option<u64> {
    let addr_str = format!("{bind_addr}:{port}");
    let addr: SocketAddr = addr_str.parse().ok()?;
    let started = Instant::now();
    match TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)) {
        Ok(_stream) => Some(started.elapsed().as_millis() as u64),
        Err(_) => None,
    }
}

fn ssh_executable() -> String {
    #[cfg(windows)]
    {
        if let Ok(root) = std::env::var("SystemRoot") {
            let candidate = format!("{root}\\System32\\OpenSSH\\ssh.exe");
            if std::path::Path::new(&candidate).exists() {
                return candidate;
            }
        }
        "ssh.exe".to_string()
    }
    #[cfg(not(windows))]
    {
        "ssh".to_string()
    }
}

fn sleep_interruptible(total_secs: u64, stop_flag: &AtomicBool) -> bool {
    let steps = total_secs * 5;
    for _ in 0..steps {
        if stop_flag.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    stop_flag.load(Ordering::SeqCst)
}

fn run_tunnel_supervisor(
    cfg: TunnelConfig,
    stop_flag: Arc<AtomicBool>,
    child_slot: Arc<Mutex<Option<Child>>>,
    states: Arc<Mutex<HashMap<String, TunnelStatus>>>,
    tx: Sender<TunnelEvent>,
    reconnect_delay_secs: u64,
) {
    let tid = cfg.id.clone();

    while !stop_flag.load(Ordering::SeqCst) {
        // 1. Check if port is already served externally (e.g. an older .bat tunnel)
        if let Some(rtt) = probe_tcp_port(&cfg.bind_addr, cfg.local_port, 250) {
            emit_log(
                &tx,
                &tid,
                LogLevel::Warn,
                format!(
                    "检测到 {} 已有活跃代理端口，直接复用（旧窗口关闭后将自动接管）",
                    cfg.listen_addr()
                ),
            );
            emit_status(
                &states,
                &tx,
                &tid,
                TunnelStatus::Connected {
                    rtt_ms: Some(rtt),
                    external: true,
                },
            );
            while !stop_flag.load(Ordering::SeqCst) {
                if sleep_interruptible(3, &stop_flag) {
                    break;
                }
                match probe_tcp_port(&cfg.bind_addr, cfg.local_port, 300) {
                    Some(ms) => emit_status(
                        &states,
                        &tx,
                        &tid,
                        TunnelStatus::Connected {
                            rtt_ms: Some(ms),
                            external: true,
                        },
                    ),
                    None => {
                        emit_log(
                            &tx,
                            &tid,
                            LogLevel::Warn,
                            "外部代理端口已释放，切换为托管 SSH 隧道",
                        );
                        break;
                    }
                }
            }
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
        }

        // 2. Spawn managed OpenSSH tunnel (-D SOCKS5 or -L LocalForward)
        emit_status(&states, &tx, &tid, TunnelStatus::Connecting);
        let ssh_bin = ssh_executable();
        let endpoint_desc = match cfg.mode {
            TunnelMode::Socks5 => format!("{} → socks5://{}", cfg.ssh_host, cfg.listen_addr()),
            TunnelMode::LocalForward => {
                format!(
                    "{} → -L {} (本地 {})",
                    cfg.ssh_host,
                    cfg.forward_spec(),
                    cfg.copyable_endpoint()
                )
            }
        };
        emit_log(&tx, &tid, LogLevel::Info, format!("正在连接 {endpoint_desc}"));

        let mut cmd = Command::new(&ssh_bin);
        cmd.arg("-N");
        match cfg.mode {
            TunnelMode::Socks5 => {
                cmd.arg("-D").arg(cfg.listen_addr());
            }
            TunnelMode::LocalForward => {
                cmd.arg("-L").arg(cfg.forward_spec());
            }
        }
        cmd.arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-o")
            .arg("ConnectTimeout=10")
            .arg("-o")
            .arg("ServerAliveInterval=10")
            .arg("-o")
            .arg("ServerAliveCountMax=3")
            .arg("-o")
            .arg("BatchMode=yes");

        for extra in &cfg.extra_ssh_args {
            cmd.arg(extra);
        }
        cmd.arg(&cfg.ssh_host);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = match cmd.spawn() {
            Ok(c) => {
                assign_child_to_kill_job(&c);
                c
            }
            Err(err) => {
                let msg = format!("无法启动 {ssh_bin}: {err}");
                emit_log(&tx, &tid, LogLevel::Error, &msg);
                emit_status(&states, &tx, &tid, TunnelStatus::Error(msg));
                return;
            }
        };

        let last_err = Arc::new(Mutex::new(String::new()));
        if let Some(stderr) = child.stderr.take() {
            let tx_err = tx.clone();
            let tid_err = tid.clone();
            let last_err_ref = last_err.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let clean = line.trim().to_string();
                    if clean.is_empty() {
                        continue;
                    }
                    if let Ok(mut g) = last_err_ref.lock() {
                        *g = clean.clone();
                    }
                    emit_log(&tx_err, &tid_err, LogLevel::Warn, clean);
                }
            });
        }

        {
            if let Ok(mut slot) = child_slot.lock() {
                *slot = Some(child);
            }
        }

        // 3. Monitor liveness & port readiness
        let mut connected_once = false;
        let mut last_probe = Instant::now() - Duration::from_secs(10);

        loop {
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }

            let exit_status = {
                let mut slot = child_slot.lock().unwrap();
                match slot.as_mut() {
                    Some(c) => match c.try_wait() {
                        Ok(Some(st)) => {
                            *slot = None;
                            Some(st)
                        }
                        Ok(None) => None,
                        Err(_) => {
                            *slot = None;
                            None
                        }
                    },
                    None => break,
                }
            };

            if let Some(status) = exit_status {
                if !stop_flag.load(Ordering::SeqCst) {
                    let reason = last_err
                        .lock()
                        .ok()
                        .map(|s| s.clone())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("ssh 退出 ({status})"));
                    emit_log(
                        &tx,
                        &tid,
                        LogLevel::Error,
                        format!("隧道断开: {reason}，{reconnect_delay_secs} 秒后重连"),
                    );
                    for remain in (1..=reconnect_delay_secs).rev() {
                        if stop_flag.load(Ordering::SeqCst) {
                            break;
                        }
                        emit_status(
                            &states,
                            &tx,
                            &tid,
                            TunnelStatus::Reconnecting {
                                retry_in_secs: remain,
                                reason: reason.clone(),
                            },
                        );
                        if sleep_interruptible(1, &stop_flag) {
                            break;
                        }
                    }
                }
                break;
            }

            let probe_interval = if connected_once {
                Duration::from_secs(4)
            } else {
                Duration::from_millis(250)
            };

            if last_probe.elapsed() >= probe_interval {
                last_probe = Instant::now();
                if let Some(rtt) = probe_tcp_port(&cfg.bind_addr, cfg.local_port, 300) {
                    if !connected_once {
                        connected_once = true;
                        emit_log(
                            &tx,
                            &tid,
                            LogLevel::Info,
                            format!("隧道已就绪: {} ({rtt}ms)", cfg.copyable_endpoint()),
                        );
                    }
                    emit_status(
                        &states,
                        &tx,
                        &tid,
                        TunnelStatus::Connected {
                            rtt_ms: Some(rtt),
                            external: false,
                        },
                    );
                }
            }

            std::thread::sleep(Duration::from_millis(150));
        }

        if stop_flag.load(Ordering::SeqCst) {
            if let Ok(mut slot) = child_slot.lock() {
                if let Some(mut c) = slot.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
            break;
        }
    }

    emit_status(&states, &tx, &tid, TunnelStatus::Stopped);
}
