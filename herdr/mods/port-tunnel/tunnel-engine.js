import * as fs from "fs/promises";
import { appHome, exec, setShared, window } from "herdr";

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function presetsPath() {
  return `${appHome().replace(/\\/g, "/")}/mods/port-tunnel/presets.json`;
}

function isWindows() {
  return window()?.platform === "windows";
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function utf16leToBase64(script) {
  const s = String(script ?? "");
  const bytes = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    bytes[i * 2] = c & 0xff;
    bytes[i * 2 + 1] = (c >> 8) & 0xff;
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const tri = (a << 16) | (b << 8) | c;
    out +=
      B64_CHARS[(tri >> 18) & 63] +
      B64_CHARS[(tri >> 12) & 63] +
      (i + 1 < bytes.length ? B64_CHARS[(tri >> 6) & 63] : "=") +
      (i + 2 < bytes.length ? B64_CHARS[tri & 63] : "=");
  }
  return out;
}

async function runPS(script, timeout = 12000) {
  return exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", utf16leToBase64(script)], { timeout });
}

function psQuote(s) {
  return `'${String(s ?? "").replace(/'/g, "''")}'`;
}

export function guessServiceLabel(port, proc = "") {
  const p = Number(port);
  const low = String(proc || "").toLowerCase();
  if (low.includes("vllm")) return "vLLM";
  if (low.includes("tensorboard")) return "TensorBoard";
  if (low.includes("jupyter")) return "Jupyter";
  if (low.includes("swanlab")) return "SwanLab";
  if (low.includes("streamlit")) return "Streamlit";
  if (low.includes("gradio")) return "Gradio";
  if (low.includes("herdr")) return "Herdr";
  if (low.includes("nginx") || low.includes("caddy")) return "Web Proxy";
  if (low.includes("ray")) return "Ray";
  if (low.includes("redis")) return "Redis";
  if (low.includes("postgres")) return "Postgres";
  const byPort = {
    3000: "Web / Dev",
    5000: "MLflow / Web",
    5092: "SwanLab",
    5173: "Vite Dev",
    6006: "TensorBoard",
    7860: "Gradio",
    8000: "API / vLLM",
    8080: "HTTP",
    8097: "Herdr Share",
    8265: "Ray Dashboard",
    8501: "Streamlit",
    8888: "Jupyter",
    9000: "Web / MinIO",
    9090: "Prometheus",
  };
  return byPort[p] || (proc ? proc : "TCP");
}

function parseForwardSpec(cmd) {
  const s = String(cmd || "");
  // Match -L [bind:]localPort:remoteHost:remotePort (with optional quotes)
  const m = s.match(/(?:^|\s)-L\s+["']?(?:([^:\s"']+):)?(\d+):([^:\s"']+):(\d+)["']?/);
  if (!m) return null;
  const localPort = Number(m[2]);
  const remoteHost = m[3];
  const remotePort = Number(m[4]);
  // Host is typically the last non-option token
  const tokens = s.match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
  let machine = "";
  for (let i = tokens.length - 1; i >= 1; i--) {
    const tk = tokens[i].replace(/^["']|["']$/g, "");
    if (!tk || tk.startsWith("-")) continue;
    const prev = tokens[i - 1]?.replace(/^["']|["']$/g, "") || "";
    if (["-o", "-L", "-R", "-D", "-p", "-i", "-F", "-l", "-J", "-W"].includes(prev)) continue;
    machine = tk;
    break;
  }
  return { localPort, remoteHost, remotePort, machine };
}

export async function listActiveTunnels() {
  let tunnels = [];
  if (isWindows()) {
    const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$list = @(Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match '(^|\\s)-L\\s+' } |
  ForEach-Object { @{ pid = $_.ProcessId; cmd = $_.CommandLine } })
ConvertTo-Json -InputObject $list -Compress
`;
    const r = await runPS(ps, 10000);
    if (r.code === 0 && r.stdout.trim()) {
      try {
        const parsed = JSON.parse(r.stdout.trim());
        const arr = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
        for (const it of arr) {
          const spec = parseForwardSpec(it.cmd);
          if (spec && spec.localPort > 0 && spec.remotePort > 0) {
            tunnels.push({ pid: Number(it.pid), ...spec });
          }
        }
      } catch {}
    }
  } else {
    const r = await exec("sh", ["-c", "ps -eo pid=,args= 2>/dev/null | grep -E '[s]sh .*-L ' || true"], { timeout: 8000 });
    if (r.code === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        const spec = parseForwardSpec(m[2]);
        if (spec && spec.localPort > 0 && spec.remotePort > 0) {
          tunnels.push({ pid: Number(m[1]), ...spec });
        }
      }
    }
  }
  tunnels.sort((a, b) => a.localPort - b.localPort);
  setShared("port-tunnel.count", tunnels.length);
  return tunnels;
}

export async function scanRemotePorts(machine) {
  if (!machine) return [];
  // Prefer python3 reading /proc/net/tcp* + /proc/<pid>/fd (works even in minimal containers without ss/netstat/lsof!),
  // falling back to ss / netstat if python3 is unavailable.
  const pyCode = [
    "import os, glob",
    "inodes = {}",
    "for p in glob.glob('/proc/[0-9]*/fd/*'):",
    "  try:",
    "    t = os.readlink(p)",
    "    if t.startswith('socket:[') and t.endswith(']'):",
    "      pid = p.split('/')[2]",
    "      inodes[t[8:-1]] = pid",
    "  except Exception: pass",
    "comms = {}",
    "for pid in set(inodes.values()):",
    "  try: comms[pid] = open(f'/proc/{pid}/comm').read().strip()",
    "  except Exception: comms[pid] = ''",
    "def fmt_v4(h):",
    "  b = bytes.fromhex(h); return f'{b[3]}.{b[2]}.{b[1]}.{b[0]}'",
    "out = {}",
    "for fn, is6 in (('/proc/net/tcp', False), ('/proc/net/tcp6', True)):",
    "  if not os.path.exists(fn): continue",
    "  for line in open(fn).readlines()[1:]:",
    "    cols = line.split()",
    "    if len(cols) < 10 or cols[3] != '0A': continue",
    "    ah, ph = cols[1].split(':'); port = int(ph, 16)",
    "    if port <= 0: continue",
    "    addr = ('::' if ah == '0'*32 else '::1' if ah.endswith('01000000') else 'ipv6') if is6 else fmt_v4(ah)",
    "    ino = cols[9]; pid = inodes.get(ino, ''); proc = comms.get(pid, '')",
    "    if port not in out or (not out[port][1] and proc): out[port] = (f'{addr}:{port}', proc, pid)",
    "for port in sorted(out):",
    "  a, pr, pid = out[port]; print(f'{port}\\t{a}\\t{pr}\\t{pid}')",
  ].join("\n");

  const script = [
    'if command -v python3 >/dev/null 2>&1; then',
    '  python3 -c "$1"',
    'elif command -v ss >/dev/null 2>&1; then',
    '  ss -tlnpH 2>/dev/null | awk \'{addr=$4; n=split(addr,a,":"); port=a[n]; proc=""; if (index($0,"users:((\\"")>0) { s=$0; sub(/.*users:\\(\\("/,"",s); sub(/".*/,"",s); proc=s; } pid=""; if (index($0,"pid=")>0) { p=$0; sub(/.*pid=/,"",p); sub(/[^0-9].*/,"",p); pid=p; } if (port ~ /^[0-9]+$/) printf "%s\\t%s\\t%s\\t%s\\n", port, addr, proc, pid;}\'',
    'elif command -v netstat >/dev/null 2>&1; then',
    '  netstat -tlnp 2>/dev/null | awk \'NR>2 && $6=="LISTEN" {addr=$4; n=split(addr,a,":"); port=a[n]; split($7,b,"/"); if (port ~ /^[0-9]+$/) printf "%s\\t%s\\t%s\\t%s\\n", port, addr, b[2], b[1];}\'',
    'fi',
  ].join("\n");
  const r = await exec("sh", ["-c", script, "_", pyCode], { on: machine, timeout: 8000 });
  if (r.code !== 0) {
    throw new Error(r.stderr?.trim() || `无法扫描 ${machine} 监听端口`);
  }
  const byPort = new Map();
  for (const line of (r.stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [portStr, addr = "", proc = "", pid = ""] = line.split("\t");
    const port = Number(portStr);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const prev = byPort.get(port);
    if (!prev || (!prev.proc && proc)) {
      byPort.set(port, {
        port,
        addr: addr.trim(),
        proc: proc.replace(/^"+|"+$/g, "").trim(),
        pid: pid.trim(),
        label: guessServiceLabel(port, proc),
      });
    }
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

export async function startTunnel({ machine, remotePort, localPort, remoteHost = "127.0.0.1" }) {
  const rPort = Number(remotePort);
  const lPort = Number(localPort || remotePort);
  if (!machine) throw new Error("未选择目标服务器");
  if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) throw new Error("远端端口无效（1~65535）");
  if (!Number.isInteger(lPort) || lPort < 1 || lPort > 65535) throw new Error("本机端口无效（1~65535）");
  const hostSafe = String(remoteHost || "127.0.0.1").trim() || "127.0.0.1";
  const fwdSpec = `127.0.0.1:${lPort}:${hostSafe}:${rPort}`;

  if (isWindows()) {
    const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$errFile = [IO.Path]::GetTempFileName()
$args = @(
  '-N', '-T',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'BatchMode=yes',
  '-L', ${psQuote(fwdSpec)},
  ${psQuote(machine)}
)
$p = Start-Process -FilePath 'ssh.exe' -ArgumentList $args -WindowStyle Hidden -PassThru -RedirectStandardError $errFile
$deadline = [DateTime]::UtcNow.AddSeconds(6)
$listening = $false
while ([DateTime]::UtcNow -lt $deadline) {
  if ($p.HasExited) { break }
  $conn = Get-NetTCPConnection -LocalPort ${lPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { $listening = $true; break }
  Start-Sleep -Milliseconds 150
}
if ($p.HasExited) {
  $err = (Get-Content $errFile -Raw -ErrorAction SilentlyContinue)
  Remove-Item $errFile -Force -ErrorAction SilentlyContinue
  if (-not $err) { $err = "ssh exited with code $($p.ExitCode)" }
  Write-Output ("ERR|" + ($err -replace "[\\r\\n]+", " ").Trim())
  exit 1
}
Remove-Item $errFile -Force -ErrorAction SilentlyContinue
Write-Output ("OK|" + $p.Id + "|" + ($listening ? "1" : "0"))
`;
    // Note: PowerShell 5.1 does not support ternary `? :`, so use if/else cleanly!
    const ps5 = ps.replace('($listening ? "1" : "0")', '$(if ($listening) { "1" } else { "0" })');
    const r = await runPS(ps5, 14000);
    const out = (r.stdout || "").trim();
    if (r.code !== 0 || out.startsWith("ERR|")) {
      const msg = out.startsWith("ERR|") ? out.slice(4) : r.stderr?.trim() || "启动 SSH 端口转发失败";
      throw new Error(msg);
    }
    const parts = out.split("|");
    const pid = Number(parts[1] || 0);
    await listActiveTunnels();
    return { pid, localPort: lPort, remotePort: rPort, remoteHost: hostSafe, machine };
  }

  // macOS / Linux
  const sh = [
    'err=$(mktemp)',
    'nohup ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o BatchMode=yes -L "$1" "$2" </dev/null >/dev/null 2>"$err" &',
    'pid=$!',
    'sleep 0.7',
    'if ! kill -0 "$pid" 2>/dev/null; then msg=$(tr "\\r\\n" " " < "$err"); rm -f "$err"; printf "ERR|%s\\n" "$msg"; exit 1; fi',
    'rm -f "$err"',
    'printf "OK|%s\\n" "$pid"',
  ].join("\n");
  const r = await exec("sh", ["-c", sh, "_", fwdSpec, machine], { timeout: 12000 });
  const out = (r.stdout || "").trim();
  if (r.code !== 0 || out.startsWith("ERR|")) {
    throw new Error(out.startsWith("ERR|") ? out.slice(4) : r.stderr?.trim() || "启动 SSH 端口转发失败");
  }
  const pid = Number(out.split("|")[1] || 0);
  await listActiveTunnels();
  return { pid, localPort: lPort, remotePort: rPort, remoteHost: hostSafe, machine };
}

export async function stopTunnel(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  if (isWindows()) {
    await runPS(`Stop-Process -Id ${n} -Force -ErrorAction SilentlyContinue`, 8000);
  } else {
    await exec("kill", [String(n)], { timeout: 5000 }).catch(() => {});
  }
  await listActiveTunnels();
}

export async function stopAllTunnels(tunnels) {
  const pids = (tunnels || []).map((t) => Number(t.pid)).filter((n) => Number.isInteger(n) && n > 0);
  if (!pids.length) return;
  if (isWindows()) {
    await runPS(`Stop-Process -Id ${pids.join(",")} -Force -ErrorAction SilentlyContinue`, 8000);
  } else {
    await exec("kill", pids.map(String), { timeout: 5000 }).catch(() => {});
  }
  await listActiveTunnels();
}

export async function loadPresets() {
  try {
    const p = presetsPath();
    if (!(await fs.exists(p))) return [];
    const parsed = JSON.parse(await fs.readFile(p, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function savePresets(list) {
  try {
    await fs.writeFile(presetsPath(), JSON.stringify(list, null, 2));
  } catch {}
}

export async function openLocalPortInBrowser(localPort, cx = null) {
  const url = `http://127.0.0.1:${Number(localPort)}`;
  if (cx && typeof cx.open_url === "function") {
    try {
      cx.open_url(url);
      return;
    } catch {}
  }
  if (isWindows()) {
    await exec("cmd", ["/c", "start", "", url], { timeout: 8000 });
  } else if (window()?.platform === "macos") {
    await exec("open", [url], { timeout: 8000 });
  } else {
    await exec("xdg-open", [url], { timeout: 8000 });
  }
}
