import { exec, window } from "herdr";

const HISTORY_LEN = 32;
const gpuProbeCache = new Map(); // machineKey -> boolean

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

export function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (!Number.isFinite(b) || b <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = b;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`;
}

export function formatRate(bps) {
  const b = Number(bps || 0);
  if (!Number.isFinite(b) || b <= 0) return "0 KB/s";
  if (b < 1024) return `${Math.round(b)} B/s`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb >= 10 ? kb.toFixed(1) : kb.toFixed(1)} KB/s`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? mb.toFixed(0) : mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB/s`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB/s`;
}

export function formatUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function clampPct(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

// Single-RTT shell script: reads /proc/stat, /proc/uptime, /proc/loadavg, /proc/meminfo,
// cgroup v2/v1 CPU & memory quotas, root disk, top 8 processes, and optional nvidia-smi.
// On first sample ($1="init") it does a 250ms in-script delta so the first frame has live CPU%.
// On subsequent polls ($1="poll") it does ZERO sleep and returns in ~15ms.
const LINUX_COLLECT_SH = `
MODE="$1"
WANT_GPU="$2"
SORT_BY="$3"
WANT_PROCS="$4"
WANT_DISK="$5"
CACHED_NPROC="$6"

read_cg_cpu() {
  if [ -r /sys/fs/cgroup/cpu.stat ]; then
    u=0; us=0; sy=0; nt=0
    while read k v _; do
      case "$k" in
        usage_usec) u=$v ;;
        user_usec) us=$v ;;
        system_usec) sy=$v ;;
        nr_throttled) nt=$v ;;
      esac
    done < /sys/fs/cgroup/cpu.stat
    printf "v2 %s %s %s %s\\n" "$u" "$us" "$sy" "$nt"
  elif [ -r /sys/fs/cgroup/cpuacct/cpuacct.usage ]; then
    read ns < /sys/fs/cgroup/cpuacct/cpuacct.usage 2>/dev/null || ns=0
    printf "v1ns %s 0 0 0\\n" "$ns"
  else
    echo "none 0 0 0 0"
  fi
}

read_net() {
  sfx="$1"
  while IFS=: read iface rest; do
    iface=\${iface#"\${iface%%[![:space:]]*}"}
    case "$iface" in
      ""|Inter-*|face|lo|docker*|veth*|br-*|virbr*|cni*|tunl*) continue ;;
    esac
    set -- $rest
    printf "NET%s=%s %s\\n" "$sfx" "\${1:-0}" "\${9:-0}"
  done < /proc/net/dev 2>/dev/null
}

read host < /proc/sys/kernel/hostname 2>/dev/null || host=$(hostname 2>/dev/null || echo unknown)
read load < /proc/loadavg 2>/dev/null || load="0 0 0 0/0 0"
printf "HOST=%s\\nLOAD=%s\\n" "$host" "$load"
if [ -n "$CACHED_NPROC" ] && [ "$CACHED_NPROC" != "0" ]; then
  printf "NPROC=%s\\n" "$CACHED_NPROC"
else
  printf "NPROC=%s\\n" "$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1)"
fi

read UP1 _ < /proc/uptime 2>/dev/null || UP1=0
read STAT1 < /proc/stat 2>/dev/null || STAT1="cpu 0 0 0 0 0 0 0 0"
CG1=$(read_cg_cpu)
printf "UP1=%s\\nSTAT1=%s\\nCG1=%s\\n" "$UP1" "$STAT1" "$CG1"
read_net 1

if [ "$MODE" = "init" ]; then
  sleep 0.25 2>/dev/null || sleep 1
  read UP2 _ < /proc/uptime 2>/dev/null || UP2=0
  read STAT2 < /proc/stat 2>/dev/null || STAT2="cpu 0 0 0 0 0 0 0 0"
  CG2=$(read_cg_cpu)
  printf "UP2=%s\\nSTAT2=%s\\nCG2=%s\\n" "$UP2" "$STAT2" "$CG2"
  read_net 2
fi

if [ -r /sys/fs/cgroup/cpu.max ]; then
  read cmax < /sys/fs/cgroup/cpu.max 2>/dev/null
  printf "CG_CPU_MAX=v2 %s\\n" "$cmax"
elif [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then
  read cq < /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null
  read cp < /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null
  printf "CG_CPU_MAX=v1 %s %s\\n" "$cq" "$cp"
else
  echo "CG_CPU_MAX=none"
fi

CGV="none"; MMAX="0"; MCUR="0"; MSTAT_FILE=""
if [ -r /sys/fs/cgroup/memory.max ] && [ -r /sys/fs/cgroup/memory.current ]; then
  CGV="v2"
  read MMAX < /sys/fs/cgroup/memory.max 2>/dev/null
  read MCUR < /sys/fs/cgroup/memory.current 2>/dev/null
  [ -r /sys/fs/cgroup/memory.stat ] && MSTAT_FILE="/sys/fs/cgroup/memory.stat"
elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ] && [ -r /sys/fs/cgroup/memory/memory.usage_in_bytes ]; then
  CGV="v1"
  read MMAX < /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null
  read MCUR < /sys/fs/cgroup/memory/memory.usage_in_bytes 2>/dev/null
  [ -r /sys/fs/cgroup/memory/memory.stat ] && MSTAT_FILE="/sys/fs/cgroup/memory/memory.stat"
fi

awk -v cgv="$CGV" -v mmax="$MMAX" -v mcur="$MCUR" '
  FILENAME=="/proc/meminfo" {
    if ($1=="MemTotal:") mt=$2
    else if ($1=="MemAvailable:") ma=$2
    else if ($1=="MemFree:") mf=$2
    else if ($1=="Buffers:") bf=$2
    else if ($1=="Cached:") ca=$2
    else if ($1=="SReclaimable:") sr=$2
    else if ($1=="SwapTotal:") st=$2
    else if ($1=="SwapFree:") sf=$2
    next
  }
  {
    if ($1=="anon" || (($1=="total_rss" || $1=="rss") && !a)) a=$2
    else if ($1=="file" || (($1=="total_cache" || $1=="cache") && !f)) f=$2
    else if ($1=="inactive_file" || ($1=="total_inactive_file" && !inf)) inf=$2
    else if ($1=="active_file" || ($1=="total_active_file" && !af)) af=$2
    else if ($1=="shmem") sh=$2
  }
  END {
    printf "CG_MEM=%s %s %s %s %s %s %s %s\\n", cgv, mmax, mcur, a+0, f+0, inf+0, af+0, sh+0
    printf "HOST_MEM=%s %s %s %s %s %s %s %s\\n", mt+0, ma+0, mf+0, bf+0, ca+0, sr+0, st+0, sf+0
  }
' /proc/meminfo $MSTAT_FILE 2>/dev/null

if [ "$WANT_DISK" = "1" ]; then
  echo "DISK=$(df -PB1 / 2>/dev/null | awk 'NR==2{printf "%s %s %s %s", $2, $3, $4, $5}')"
fi

if [ "$WANT_GPU" = "1" ]; then
  if command -v nvidia-smi >/dev/null 2>&1; then
    echo "GPU_START"
    nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null || true
    echo "GPU_END"
  else
    echo "GPU_NONE"
  fi
fi

if [ "$WANT_PROCS" = "1" ]; then
  echo "PROCS_START"
  if [ "$SORT_BY" = "mem" ]; then
    ps -eo pid=,pcpu=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -n 8 || true
  else
    ps -eo pid=,pcpu=,pmem=,rss=,comm= --sort=-pcpu 2>/dev/null | head -n 8 || true
  fi
  echo "PROCS_END"
fi
`;

function parseStatLine(line) {
  const parts = String(line || "")
    .trim()
    .split(/\s+/)
    .slice(1)
    .map((n) => Number(n) || 0);
  const user = parts[0] || 0;
  const nice = parts[1] || 0;
  const sys = parts[2] || 0;
  const idle = parts[3] || 0;
  const iowait = parts[4] || 0;
  const irq = parts[5] || 0;
  const softirq = parts[6] || 0;
  const steal = parts[7] || 0;
  const total = user + nice + sys + idle + iowait + irq + softirq + steal;
  return { total, idle: idle + iowait, user: user + nice, sys: sys + irq + softirq };
}

function parseCgCpuLine(line) {
  const parts = String(line || "").trim().split(/\s+/);
  if (parts[0] === "v1ns") {
    return { ver: "v1", usageUsec: Math.floor((Number(parts[1]) || 0) / 1000), userUsec: 0, sysUsec: 0, nrThrottled: 0 };
  }
  return {
    ver: parts[0] || "none",
    usageUsec: Number(parts[1] || 0),
    userUsec: Number(parts[2] || 0),
    sysUsec: Number(parts[3] || 0),
    nrThrottled: Number(parts[4] || 0),
  };
}

export async function collectLinuxMetrics(machine, prevSample = null, sortBy = "cpu", opts = {}) {
  const detail = opts.detail !== false;
  const forceDisk = Boolean(opts.forceDisk);
  const probeKey = machine || "__local_linux__";
  const wantGpu = detail && gpuProbeCache.get(probeKey) !== false ? "1" : "0";
  const wantProcs = detail ? "1" : "0";
  const now = Date.now();
  const needDisk = forceDisk || !prevSample?.disk || now - (prevSample.diskCheckedAt || 0) >= 15000;
  const wantDisk = needDisk ? "1" : "0";
  const cachedNproc = String(prevSample?.host?.cores || 0);
  const mode = prevSample?.raw ? "poll" : "init";

  const t0 = Date.now();
  const r = await exec(
    "sh",
    ["-c", LINUX_COLLECT_SH, "_", mode, wantGpu, sortBy === "mem" ? "mem" : "cpu", wantProcs, wantDisk, cachedNproc],
    {
      on: machine || null,
      timeout: 8000,
    }
  );
  const rawRttMs = Math.max(1, Date.now() - t0);
  const rttMs = mode === "init" ? Math.max(1, rawRttMs - 250) : rawRttMs;
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || `采集失败 (exit ${r.code})`).trim());
  }

  const lines = (r.stdout || "").split(/\r?\n/);
  const kv = {};
  const net1 = { rx: 0, tx: 0, count: 0 };
  const net2 = { rx: 0, tx: 0, count: 0 };
  const gpus = [];
  const procs = [];
  let inGpu = false;
  let inProcs = false;
  let sawGpuNone = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === "GPU_START") { inGpu = true; continue; }
    if (line === "GPU_END") { inGpu = false; continue; }
    if (line === "GPU_NONE") { sawGpuNone = true; continue; }
    if (line === "PROCS_START") { inProcs = true; continue; }
    if (line === "PROCS_END") { inProcs = false; continue; }

    if (inGpu) {
      const cols = line.split(",").map((s) => s.trim());
      if (cols.length >= 6) {
        gpus.push({
          index: Number(cols[0]) || 0,
          name: cols[1] || "GPU",
          utilPct: clampPct(Number(cols[2])),
          memUsedMiB: Number(cols[3]) || 0,
          memTotalMiB: Number(cols[4]) || 0,
          tempC: Number(cols[5]) || 0,
          powerW: cols[6] && cols[6] !== "[N/A]" ? Number(cols[6]) || null : null,
        });
      }
      continue;
    }

    if (inProcs) {
      const m = /^(\d+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(.+)$/.exec(line);
      if (m) {
        procs.push({
          pid: Number(m[1]),
          cpuPct: Number(m[2]) || 0,
          memPct: Number(m[3]) || 0,
          rssBytes: (Number(m[4]) || 0) * 1024,
          name: m[5].trim(),
        });
      }
      continue;
    }

    const eq = line.indexOf("=");
    if (eq > 0) {
      const k = line.slice(0, eq);
      const v = line.slice(eq + 1);
      if (k === "NET1" || k === "NET2") {
        const np = v.trim().split(/\s+/);
        const dst = k === "NET1" ? net1 : net2;
        dst.rx += Number(np[0]) || 0;
        dst.tx += Number(np[1]) || 0;
        dst.count += 1;
      } else {
        kv[k] = v;
      }
    }
  }

  if (wantGpu === "1") {
    gpuProbeCache.set(probeKey, !sawGpuNone && gpus.length > 0);
  }

  const hostCores = Math.max(1, Number(kv.NPROC) || 1);
  const loadParts = String(kv.LOAD || "0 0 0").trim().split(/\s+/);
  const load = {
    m1: Number(loadParts[0]) || 0,
    m5: Number(loadParts[1]) || 0,
    m15: Number(loadParts[2]) || 0,
    tasks: loadParts[3] || "",
  };

  // Determine two snapshots for exact delta CPU
  const up1 = Number(kv.UP1) || 0;
  const stat1 = parseStatLine(kv.STAT1);
  const cg1 = parseCgCpuLine(kv.CG1);

  const hasInitPair = Boolean(kv.STAT2 && kv.UP2);
  const prevUp = hasInitPair ? up1 : prevSample?.raw?.uptimeSec ?? 0;
  const curUp = hasInitPair ? Number(kv.UP2) || up1 : up1;
  const prevStat = hasInitPair ? stat1 : prevSample?.raw?.stat ?? null;
  const curStat = hasInitPair ? parseStatLine(kv.STAT2) : stat1;
  const prevCg = hasInitPair ? cg1 : prevSample?.raw?.cg ?? null;
  const curCg = hasInitPair ? parseCgCpuLine(kv.CG2) : cg1;
  const prevNet = hasInitPair ? (net1.count ? net1 : null) : prevSample?.raw?.net ?? null;
  const curNet = hasInitPair ? (net2.count ? net2 : net1.count ? net1 : null) : net1.count ? net1 : null;

  // Host CPU %
  let hostCpuPct = prevSample?.host?.cpuPct ?? 0;
  let hostUserPct = prevSample?.host?.userPct ?? 0;
  let hostSysPct = prevSample?.host?.sysPct ?? 0;
  if (prevStat) {
    const dt = curStat.total - prevStat.total;
    if (dt > 0) {
      const di = curStat.idle - prevStat.idle;
      hostCpuPct = clampPct(((dt - di) / dt) * 100);
      hostUserPct = clampPct(((curStat.user - prevStat.user) / dt) * 100);
      hostSysPct = clampPct(((curStat.sys - prevStat.sys) / dt) * 100);
    }
  }
  const hostUsedCores = (hostCpuPct / 100) * hostCores;

  // Host Memory
  const hm = String(kv.HOST_MEM || "").trim().split(/\s+/).map((n) => Number(n) || 0);
  const hostMemTotal = (hm[0] || 0) * 1024;
  const hostMemAvail = (hm[1] || hm[2] || 0) * 1024;
  const hostMemUsed = Math.max(0, hostMemTotal - hostMemAvail);
  const hostMemCache = ((hm[3] || 0) + (hm[4] || 0) + (hm[5] || 0)) * 1024;
  const hostSwapTotal = (hm[6] || 0) * 1024;
  const hostSwapUsed = Math.max(0, hostSwapTotal - (hm[7] || 0) * 1024);
  const hostMemPct = hostMemTotal > 0 ? clampPct((hostMemUsed / hostMemTotal) * 100) : 0;

  // Cgroup CPU Quota
  let cgQuotaCores = null;
  const cgCpuMaxParts = String(kv.CG_CPU_MAX || "").trim().split(/\s+/);
  if (cgCpuMaxParts[0] === "v2" && cgCpuMaxParts[1] && cgCpuMaxParts[1] !== "max") {
    const q = Number(cgCpuMaxParts[1]);
    const p = Number(cgCpuMaxParts[2]) || 100000;
    if (q > 0 && p > 0) cgQuotaCores = q / p;
  } else if (cgCpuMaxParts[0] === "v1") {
    const q = Number(cgCpuMaxParts[1]);
    const p = Number(cgCpuMaxParts[2]) || 100000;
    if (q > 0 && p > 0) cgQuotaCores = q / p;
  }
  if (cgQuotaCores && cgQuotaCores >= hostCores * 0.995) cgQuotaCores = null;

  let cgUsedCores = prevSample?.cgroup?.usedCores ?? 0;
  let cgCpuPct = prevSample?.cgroup?.cpuPct ?? 0;
  let cgUserRatio = prevSample?.cgroup?.userRatio ?? 0;
  let cgSysRatio = prevSample?.cgroup?.sysRatio ?? 0;
  const wallDeltaSec = curUp - prevUp;
  if (curCg.ver !== "none" && prevCg && prevCg.ver === curCg.ver && wallDeltaSec > 0.05) {
    const dUsec = curCg.usageUsec - prevCg.usageUsec;
    if (dUsec >= 0) {
      cgUsedCores = dUsec / 1e6 / wallDeltaSec;
      const denomCores = cgQuotaCores || hostCores;
      cgCpuPct = clampPct((cgUsedCores / denomCores) * 100);
      if (dUsec > 0 && curCg.ver === "v2") {
        cgUserRatio = clampPct(((curCg.userUsec - prevCg.userUsec) / dUsec) * 100);
        cgSysRatio = clampPct(((curCg.sysUsec - prevCg.sysUsec) / dUsec) * 100);
      }
    }
  }

  // Cgroup Memory Quota
  let cgMem = null;
  const cgMemParts = String(kv.CG_MEM || "").trim().split(/\s+/);
  if ((cgMemParts[0] === "v2" || cgMemParts[0] === "v1") && cgMemParts[1] !== "max") {
    const maxB = Number(cgMemParts[1]) || 0;
    const curB = Number(cgMemParts[2]) || 0;
    const anonB = Number(cgMemParts[3]) || 0;
    const fileB = Number(cgMemParts[4]) || 0;
    const inactiveFileB = Number(cgMemParts[5]) || 0;
    // Only treat as container memory cap if strictly bounded below host RAM
    if (maxB > 0 && maxB < hostMemTotal * 0.99) {
      const workingB = Math.max(0, curB - inactiveFileB);
      cgMem = {
        totalBytes: maxB,
        currentBytes: curB,
        workingBytes: workingB,
        anonBytes: anonB,
        cacheBytes: fileB,
        inactiveFileBytes: inactiveFileB,
        availBytes: Math.max(0, maxB - workingB),
        workingPct: clampPct((workingB / maxB) * 100),
        totalPct: clampPct((curB / maxB) * 100),
      };
    }
  }

  const hasContainerQuota = Boolean(cgQuotaCores || cgMem);
  const cgroup = hasContainerQuota
    ? {
        ver: curCg.ver,
        cores: cgQuotaCores || hostCores,
        usedCores: cgUsedCores,
        cpuPct: cgCpuPct,
        userRatio: cgUserRatio,
        sysRatio: cgSysRatio,
        nrThrottled: curCg.nrThrottled || 0,
        mem: cgMem || {
          totalBytes: hostMemTotal,
          currentBytes: hostMemUsed,
          workingBytes: hostMemUsed,
          anonBytes: 0,
          cacheBytes: hostMemCache,
          inactiveFileBytes: 0,
          availBytes: hostMemAvail,
          workingPct: hostMemPct,
          totalPct: hostMemPct,
        },
      }
    : null;

  // Disk / (cached for 15s between polls)
  let disk = prevSample?.disk || null;
  let diskCheckedAt = prevSample?.diskCheckedAt || 0;
  if (needDisk) {
    const dk = String(kv.DISK || "").trim().split(/\s+/);
    if (dk.length >= 4 && Number(dk[0]) > 0) {
      const totalBytes = Number(dk[0]) || 0;
      const usedBytes = Number(dk[1]) || 0;
      const availBytes = Number(dk[2]) || 0;
      disk = {
        mount: "/",
        totalBytes,
        usedBytes,
        availBytes,
        pct: clampPct((usedBytes / totalBytes) * 100),
      };
      diskCheckedAt = now;
    }
  }

  // Network throughput (bytes/sec) & SSH RTT
  let rxBps = prevSample?.net?.rxBps ?? 0;
  let txBps = prevSample?.net?.txBps ?? 0;
  if (curNet && prevNet && wallDeltaSec > 0.05) {
    const dRx = curNet.rx - prevNet.rx;
    const dTx = curNet.tx - prevNet.tx;
    if (dRx >= 0) rxBps = dRx / wallDeltaSec;
    if (dTx >= 0) txBps = dTx / wallDeltaSec;
  }
  const net = {
    rxBps,
    txBps,
    totalRxBytes: curNet?.rx || 0,
    totalTxBytes: curNet?.tx || 0,
    rttMs,
  };

  // Rolling sparkline history
  const prevCpuHist = prevSample?.history?.cpu || [];
  const prevMemHist = prevSample?.history?.mem || [];
  const prevHostCpuHist = prevSample?.history?.hostCpu || [];
  const prevHostMemHist = prevSample?.history?.hostMem || [];
  const prevNetHist = prevSample?.history?.netBps || [];
  const pushH = (arr, val) => [...arr.slice(-(HISTORY_LEN - 1)), Math.round(val * 10) / 10];
  const pushRaw = (arr, val) => [...arr.slice(-(HISTORY_LEN - 1)), Math.max(0, Math.round(val))];

  const primaryCpuPct = cgroup ? cgroup.cpuPct : hostCpuPct;
  const primaryMemPct = cgroup ? cgroup.mem.workingPct : hostMemPct;

  return {
    os: "linux",
    machine: machine || "local",
    hostname: kv.HOST || machine || "server",
    uptimeSec: curUp,
    updatedAt: Date.now(),
    hasContainerQuota,
    load,
    host: {
      cores: hostCores,
      usedCores: hostUsedCores,
      cpuPct: hostCpuPct,
      userPct: hostUserPct,
      sysPct: hostSysPct,
      mem: {
        totalBytes: hostMemTotal,
        usedBytes: hostMemUsed,
        availBytes: hostMemAvail,
        cacheBytes: hostMemCache,
        swapTotalBytes: hostSwapTotal,
        swapUsedBytes: hostSwapUsed,
        pct: hostMemPct,
      },
    },
    cgroup,
    net,
    disk,
    diskCheckedAt,
    gpus: detail ? gpus : prevSample?.gpus || [],
    procs: detail ? procs : prevSample?.procs || [],
    history: {
      cpu: pushH(prevCpuHist, primaryCpuPct),
      mem: pushH(prevMemHist, primaryMemPct),
      hostCpu: pushH(prevHostCpuHist, hostCpuPct),
      hostMem: pushH(prevHostMemHist, hostMemPct),
      netBps: pushRaw(prevNetHist, rxBps + txBps),
    },
    raw: {
      uptimeSec: curUp,
      stat: curStat,
      cg: curCg,
      net: curNet,
    },
  };
}

export async function collectLocalWindowsMetrics(prevSample = null, sortBy = "cpu") {
  const psScript = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$os = Get-CimInstance Win32_OperatingSystem
$cores = [Environment]::ProcessorCount
$cpuPct = 0
try {
  $s = (Get-Counter '\\Processor(_Total)\\% Processor Time' -ErrorAction Stop).CounterSamples[0].CookedValue
  $cpuPct = [Math]::Round($s, 1)
} catch {
  $cpuPct = [Math]::Round(((Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average), 1)
}
$memTotal = [int64]$os.TotalVisibleMemorySize * 1024
$memFree = [int64]$os.FreePhysicalMemory * 1024
$memUsed = [Math]::Max(0, $memTotal - $memFree)
$uptimeSec = [int64]((Get-Date) - $os.LastBootUpTime).TotalSeconds
$drv = Get-PSDrive C -ErrorAction SilentlyContinue
$diskTotal = if ($drv) { [int64]$drv.Used + [int64]$drv.Free } else { 0 }
$diskUsed = if ($drv) { [int64]$drv.Used } else { 0 }
$rxBps = 0; $txBps = 0
try {
  $nics = Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface -ErrorAction Stop
  foreach ($n in $nics) {
    $rxBps += [int64]$n.BytesReceivedPersec
    $txBps += [int64]$n.BytesSentPersec
  }
} catch {}
$procs = Get-Process | Sort-Object ${sortBy === "mem" ? "WorkingSet64" : "CPU"} -Descending | Select-Object -First 8 | ForEach-Object {
  @{ pid=$_.Id; name=$_.ProcessName; rss=$_.WorkingSet64; cpu=[Math]::Round(($_.CPU -as [double]), 1) }
}
@{
  hostname=$env:COMPUTERNAME
  cores=$cores
  cpuPct=$cpuPct
  memTotal=$memTotal
  memUsed=$memUsed
  memAvail=$memFree
  uptimeSec=$uptimeSec
  diskTotal=$diskTotal
  diskUsed=$diskUsed
  rxBps=$rxBps
  txBps=$txBps
  procs=@($procs)
} | ConvertTo-Json -Compress -Depth 3
`;

  const r = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", psScript], { timeout: 9000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `本机采集失败 (exit ${r.code})`).trim());
  const d = JSON.parse((r.stdout || "{}").trim());
  const cores = Math.max(1, Number(d.cores) || 1);
  const cpuPct = clampPct(Number(d.cpuPct) || 0);
  const memTotal = Number(d.memTotal) || 1;
  const memUsed = Number(d.memUsed) || 0;
  const memAvail = Number(d.memAvail) || 0;
  const memPct = clampPct((memUsed / memTotal) * 100);

  const pushH = (arr, val) => [...(arr || []).slice(-(HISTORY_LEN - 1)), Math.round(val * 10) / 10];
  const pushRaw = (arr, val) => [...(arr || []).slice(-(HISTORY_LEN - 1)), Math.max(0, Math.round(val))];
  const rxBps = Math.max(0, Number(d.rxBps) || 0);
  const txBps = Math.max(0, Number(d.txBps) || 0);
  const procs = (Array.isArray(d.procs) ? d.procs : []).map((p) => ({
    pid: Number(p.pid) || 0,
    name: String(p.name || ""),
    cpuPct: null,
    cpuSec: Number(p.cpu) || 0,
    memPct: memTotal > 0 ? clampPct(((Number(p.rss) || 0) / memTotal) * 100) : 0,
    rssBytes: Number(p.rss) || 0,
  }));

  return {
    os: "windows",
    machine: "__local__",
    hostname: d.hostname || "localhost",
    uptimeSec: Number(d.uptimeSec) || 0,
    updatedAt: Date.now(),
    hasContainerQuota: false,
    load: null,
    host: {
      cores,
      usedCores: (cpuPct / 100) * cores,
      cpuPct,
      userPct: 0,
      sysPct: 0,
      mem: {
        totalBytes: memTotal,
        usedBytes: memUsed,
        availBytes: memAvail,
        cacheBytes: 0,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        pct: memPct,
      },
    },
    cgroup: null,
    net: { rxBps, txBps, totalRxBytes: 0, totalTxBytes: 0, rttMs: null },
    disk:
      Number(d.diskTotal) > 0
        ? {
            mount: "C:",
            totalBytes: Number(d.diskTotal),
            usedBytes: Number(d.diskUsed),
            availBytes: Math.max(0, Number(d.diskTotal) - Number(d.diskUsed)),
            pct: clampPct((Number(d.diskUsed) / Number(d.diskTotal)) * 100),
          }
        : null,
    gpus: [],
    procs,
    history: {
      cpu: pushH(prevSample?.history?.cpu, cpuPct),
      mem: pushH(prevSample?.history?.mem, memPct),
      hostCpu: pushH(prevSample?.history?.hostCpu, cpuPct),
      hostMem: pushH(prevSample?.history?.hostMem, memPct),
      netBps: pushRaw(prevSample?.history?.netBps, rxBps + txBps),
    },
    raw: null,
  };
}

export async function collectServerMetrics(machineKey, prevSample = null, sortBy = "cpu", opts = {}) {
  if (machineKey === "__local__") {
    if (window()?.platform === "windows") {
      return collectLocalWindowsMetrics(prevSample, sortBy);
    }
    return collectLinuxMetrics(null, prevSample, sortBy, opts);
  }
  return collectLinuxMetrics(machineKey, prevSample, sortBy, opts);
}
