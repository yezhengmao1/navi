import { exec, window, openOverlay, closeOverlay, settings } from "herdr";

const FULL_CACHE_KEY = Symbol.for("herdr.serverMonitor.cache.v1");
const BADGE_CACHE_KEY = Symbol.for("herdr.serverMonitor.badge.v1");
const BUS_KEY = Symbol.for("herdr.serverMonitor.bus.v1");
const HOVER_KEY = Symbol.for("herdr.serverMonitor.hover.v1");
const QUOTA_HOVER_KEY = Symbol.for("herdr.aiQuota.hover.v1");

function isWindowInteractive() {
  const w = window();
  return !w || (w.active !== false && w.visible !== false);
}

export function monitorHoverState() {
  return (globalThis[HOVER_KEY] ??= {
    badgeOver: false,
    cardOver: false,
    overlayId: null,
    openTimer: null,
    closeTimer: null,
    badgeCenterX: 0,
    machine: null,
  });
}

function closePeerQuotaHover() {
  const qh = globalThis[QUOTA_HOVER_KEY];
  if (!qh) return;
  qh.openTimer?.cancel?.();
  qh.openTimer = null;
  qh.closeTimer?.cancel?.();
  qh.closeTimer = null;
  qh.badgeOver = false;
  qh.cardOver = false;
  qh.cardRect = null;
  if (qh.overlayId) {
    const id = qh.overlayId;
    qh.overlayId = null;
    try { closeOverlay(id); } catch {}
  }
}

export function closeMonitorHoverImmediate() {
  const h = monitorHoverState();
  h.openTimer?.cancel?.();
  h.openTimer = null;
  h.closeTimer?.cancel?.();
  h.closeTimer = null;
  h.badgeOver = false;
  h.cardOver = false;
  if (h.overlayId) {
    const id = h.overlayId;
    h.overlayId = null;
    try { closeOverlay(id); } catch {}
  }
}

export function openMonitorHoverPopover(machine = null, anchorCenterLogicalX = null) {
  if (!isWindowInteractive()) return;
  closePeerQuotaHover();
  const h = monitorHoverState();
  h.closeTimer?.cancel?.();
  h.closeTimer = null;
  if (h.overlayId) return;

  const popW = 396;
  const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1440;
  const cx = typeof anchorCenterLogicalX === "number" && anchorCenterLogicalX > 0
    ? anchorCenterLogicalX
    : h.badgeCenterX > 0
      ? h.badgeCenterX
      : winW - 300;
  const x = Math.max(12, Math.min(Math.round(winW - popW - 12), Math.round(cx - popW / 2)));
  const y = 42;

  h.overlayId = openOverlay({
    mod: "server-monitor",
    kind: "window",
    frame: "none",
    at: { x, y },
    width: popW,
    props: { hoverPopover: true, width: popW, ...(machine || h.machine ? { machine: machine || h.machine } : {}) },
  });
}

function scheduleMonitorHoverClose(cx, delayMs = 170) {
  const h = monitorHoverState();
  if (!h.overlayId) return;
  h.closeTimer?.cancel?.();
  h.closeTimer = cx.timer.after(delayMs, () => {
    h.closeTimer = null;
    if (!h.badgeOver && !h.cardOver) {
      closeMonitorHoverImmediate();
    }
  });
}

export function onMonitorBadgeMove(e) {
  const z = settings()?.zoom || 1;
  const b = e?.bounds;
  if (b && b.width > 0) {
    monitorHoverState().badgeCenterX = (b.x + b.width / 2) / z;
  } else if (typeof e?.position?.x === "number") {
    monitorHoverState().badgeCenterX = e.position.x / z;
  }
}

export function onMonitorBadgeHover(over, cx, machine = null) {
  const h = monitorHoverState();
  if (machine) h.machine = machine;
  if (!over) {
    h.badgeOver = false;
    h.openTimer?.cancel?.();
    h.openTimer = null;
    if (h.overlayId && !h.cardOver) {
      scheduleMonitorHoverClose(cx, 180);
    }
    return;
  }
  if (!isWindowInteractive()) return;
  closePeerQuotaHover();
  h.badgeOver = true;
  h.closeTimer?.cancel?.();
  h.closeTimer = null;
  if (h.overlayId) return;
  if (!h.openTimer) {
    h.openTimer = cx.timer.after(90, () => {
      h.openTimer = null;
      if (isWindowInteractive() && h.badgeOver && !h.overlayId) {
        openMonitorHoverPopover(h.machine);
      }
    });
  }
}

function fullCache() {
  return (globalThis[FULL_CACHE_KEY] ??= new Map());
}

function badgeCache() {
  return (globalThis[BADGE_CACHE_KEY] ??= new Map());
}

function bus() {
  return (globalThis[BUS_KEY] ??= new Set());
}

export function subscribeMonitorBadge(fn) {
  bus().add(fn);
  return () => bus().delete(fn);
}

export function notifyMonitorBadge() {
  for (const fn of [...bus()]) {
    try { fn(); } catch {}
  }
}

function clampPct(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function formatGiB(bytes) {
  const b = Number(bytes || 0);
  if (b <= 0) return "0G";
  const g = b / (1024 * 1024 * 1024);
  if (g >= 1024) return `${(g / 1024).toFixed(1)}T`;
  return `${g >= 100 ? g.toFixed(0) : g.toFixed(1)}G`;
}

export function formatRateCompact(bps) {
  const b = Number(bps || 0);
  if (!Number.isFinite(b) || b < 1024) return "0K";
  const kb = b / 1024;
  if (kb < 10) return `${kb.toFixed(1)}K`;
  if (kb < 1024) return `${Math.round(kb)}K`;
  const mb = kb / 1024;
  if (mb < 10) return `${mb.toFixed(1)}M`;
  if (mb < 1024) return `${Math.round(mb)}M`;
  return `${(mb / 1024).toFixed(1)}G`;
}

function formatRateFull(bps) {
  const b = Number(bps || 0);
  if (!Number.isFinite(b) || b < 1024) return `${Math.max(0, Math.round(b))} B/s`;
  const kb = b / 1024;
  if (kb < 1024) return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB/s`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB/s`;
  return `${(mb / 1024).toFixed(2)} GB/s`;
}

// Ultra-light probe: shell built-in `read < /proc/...` (0 forks) + 1 single awk pass!
const LITE_LINUX_SH = `
MODE="$1"
CACHED_NPROC="$2"

read_snap() {
  sfx="$1"
  read up _ < /proc/uptime 2>/dev/null || up=0
  read st < /proc/stat 2>/dev/null || st="cpu 0 0 0 0 0 0 0 0"
  printf "UP%s=%s\\nSTAT%s=%s\\n" "$sfx" "$up" "$sfx" "$st"
  if [ -r /sys/fs/cgroup/cpu.stat ]; then
    while read k v _; do
      if [ "$k" = "usage_usec" ]; then printf "CG%s=v2 %s\\n" "$sfx" "$v"; break; fi
    done < /sys/fs/cgroup/cpu.stat
  elif [ -r /sys/fs/cgroup/cpuacct/cpuacct.usage ]; then
    read ns < /sys/fs/cgroup/cpuacct/cpuacct.usage 2>/dev/null || ns=0
    printf "CG%s=v1ns %s\\n" "$sfx" "$ns"
  else
    printf "CG%s=none 0\\n" "$sfx"
  fi
  while IFS=: read iface rest; do
    iface=\${iface#"\${iface%%[![:space:]]*}"}
    case "$iface" in
      ""|Inter-*|face|lo|docker*|veth*|br-*|virbr*|cni*|tunl*) continue ;;
    esac
    set -- $rest
    printf "NET%s=%s %s\\n" "$sfx" "\${1:-0}" "\${9:-0}"
  done < /proc/net/dev 2>/dev/null
}

if [ -n "$CACHED_NPROC" ] && [ "$CACHED_NPROC" != "0" ]; then
  printf "NPROC=%s\\n" "$CACHED_NPROC"
else
  printf "NPROC=%s\\n" "$(nproc 2>/dev/null || echo 1)"
fi

read_snap 1
if [ "$MODE" = "init" ]; then
  sleep 0.18 2>/dev/null || true
  read_snap 2
fi

if [ -r /sys/fs/cgroup/cpu.max ]; then
  read cm < /sys/fs/cgroup/cpu.max 2>/dev/null
  printf "CG_CMAX=v2 %s\\n" "$cm"
elif [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then
  read cq < /sys/fs/cgroup/cpu/cpu.cfs_quota_us 2>/dev/null
  read cp < /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null
  printf "CG_CMAX=v1 %s %s\\n" "$cq" "$cp"
else
  echo "CG_CMAX=none"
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
    next
  }
  {
    if ($1=="inactive_file" || ($1=="total_inactive_file" && !inf)) inf=$2
  }
  END {
    printf "CG_MEM=%s %s %s %s\\n", cgv, mmax, mcur, inf+0
    printf "HMEM=%s %s\\n", mt+0, (ma ? ma : mf)+0
  }
' /proc/meminfo $MSTAT_FILE 2>/dev/null
`;

function parseStat(line) {
  const p = String(line || "").trim().split(/\s+/).slice(1).map((n) => Number(n) || 0);
  const idle = (p[3] || 0) + (p[4] || 0);
  const total = (p[0] || 0) + (p[1] || 0) + (p[2] || 0) + idle + (p[5] || 0) + (p[6] || 0) + (p[7] || 0);
  return { total, idle };
}

function parseCg(line) {
  const p = String(line || "").trim().split(/\s+/);
  if (p[0] === "v1ns") return { ver: "v1", usec: Math.floor((Number(p[1]) || 0) / 1000) };
  return { ver: p[0] || "none", usec: Number(p[1] || 0) };
}

function buildTip(machine, cpuPct, coresUsed, coresTotal, memPct, memUsed, memTotal, rxBps, txBps, rttMs) {
  const rttPart = rttMs !== null && rttMs !== undefined ? ` · RTT ${rttMs}ms` : "";
  return `${machine} · CPU ${cpuPct.toFixed(1)}% (${coresUsed.toFixed(1)}/${Math.round(coresTotal)}C) · MEM ${memPct.toFixed(1)}% (${formatGiB(memUsed)}/${formatGiB(memTotal)}) · ↓${formatRateFull(rxBps)} ↑${formatRateFull(txBps)}${rttPart} · 点击展开监控 (Ctrl+Shift+I)`;
}

export function readCachedBadge(machine) {
  if (!machine) return null;
  const full = fullCache().get(machine);
  const lite = badgeCache().get(machine);
  if (full && (!lite || full.updatedAt >= lite.updatedAt)) {
    const useCg = Boolean(full.cgroup);
    const cpuPct = useCg ? full.cgroup.cpuPct : full.host.cpuPct;
    const memPct = useCg ? full.cgroup.mem.workingPct : full.host.mem.pct;
    const coresUsed = useCg ? full.cgroup.usedCores : full.host.usedCores;
    const coresTotal = useCg ? full.cgroup.cores : full.host.cores;
    const memUsed = useCg ? full.cgroup.mem.workingBytes : full.host.mem.usedBytes;
    const memTotal = useCg ? full.cgroup.mem.totalBytes : full.host.mem.totalBytes;
    const rxBps = full.net?.rxBps ?? 0;
    const txBps = full.net?.txBps ?? 0;
    const rttMs = full.net?.rttMs ?? null;
    return {
      machine,
      cpuPct,
      coresUsed,
      coresTotal,
      memPct,
      memUsed,
      memTotal,
      rxBps,
      txBps,
      rttMs,
      updatedAt: full.updatedAt,
      tip: buildTip(machine, cpuPct, coresUsed, coresTotal, memPct, memUsed, memTotal, rxBps, txBps, rttMs),
    };
  }
  return lite || null;
}

export async function pollLiteBadge(machine) {
  if (!machine) return { entry: null, ok: false };
  const full = fullCache().get(machine);
  if (full && Date.now() - full.updatedAt < 6500) {
    return { entry: readCachedBadge(machine), ok: true };
  }
  const prev = badgeCache().get(machine) || null;
  const mode = prev?.raw ? "poll" : "init";
  const cachedNproc = String(prev?.raw?.nproc || 0);
  const t0 = Date.now();
  const r = await exec("sh", ["-c", LITE_LINUX_SH, "_", mode, cachedNproc], { on: machine, timeout: 5000 });
  const rawRttMs = Math.max(1, Date.now() - t0);
  const rttMs = mode === "init" ? Math.max(1, rawRttMs - 180) : rawRttMs;
  if (r.code !== 0) return { entry: prev, ok: false };

  const kv = {};
  const net1 = { rx: 0, tx: 0, count: 0 };
  const net2 = { rx: 0, tx: 0, count: 0 };
  for (const rawLine of (r.stdout || "").split(/\r?\n/)) {
    const eq = rawLine.indexOf("=");
    if (eq > 0) {
      const k = rawLine.slice(0, eq).trim();
      const v = rawLine.slice(eq + 1).trim();
      if (k === "NET1" || k === "NET2") {
        const np = v.split(/\s+/);
        const dst = k === "NET1" ? net1 : net2;
        dst.rx += Number(np[0]) || 0;
        dst.tx += Number(np[1]) || 0;
        dst.count += 1;
      } else {
        kv[k] = v;
      }
    }
  }

  const hostCores = Math.max(1, Number(kv.NPROC) || prev?.raw?.nproc || 1);
  const up1 = Number(kv.UP1) || 0;
  const stat1 = parseStat(kv.STAT1);
  const cg1 = parseCg(kv.CG1);
  const hasInit = Boolean(kv.STAT2 && kv.UP2);
  const prevUp = hasInit ? up1 : prev?.raw?.up ?? 0;
  const curUp = hasInit ? Number(kv.UP2) || up1 : up1;
  const prevStat = hasInit ? stat1 : prev?.raw?.stat ?? null;
  const curStat = hasInit ? parseStat(kv.STAT2) : stat1;
  const prevCg = hasInit ? cg1 : prev?.raw?.cg ?? null;
  const curCg = hasInit ? parseCg(kv.CG2) : cg1;
  const prevNet = hasInit ? (net1.count ? net1 : null) : prev?.raw?.net ?? null;
  const curNet = hasInit ? (net2.count ? net2 : net1.count ? net1 : null) : net1.count ? net1 : null;

  let hostCpuPct = prev?.cpuPct ?? 0;
  if (prevStat && curStat.total > prevStat.total) {
    hostCpuPct = clampPct(((curStat.total - prevStat.total - (curStat.idle - prevStat.idle)) / (curStat.total - prevStat.total)) * 100);
  }

  let cgQuota = null;
  const cmax = String(kv.CG_CMAX || "").split(/\s+/);
  if ((cmax[0] === "v2" || cmax[0] === "v1") && cmax[1] && cmax[1] !== "max") {
    const q = Number(cmax[1]), p = Number(cmax[2]) || 100000;
    if (q > 0 && p > 0 && q / p < hostCores * 0.995) cgQuota = q / p;
  }

  let cpuPct = hostCpuPct;
  let coresUsed = (hostCpuPct / 100) * hostCores;
  let coresTotal = hostCores;
  const wallSec = curUp - prevUp;
  if (cgQuota && curCg.ver !== "none" && prevCg && prevCg.ver === curCg.ver && wallSec > 0.05) {
    const du = curCg.usec - prevCg.usec;
    if (du >= 0) {
      coresUsed = du / 1e6 / wallSec;
      coresTotal = cgQuota;
      cpuPct = clampPct((coresUsed / cgQuota) * 100);
    }
  }

  const hm = String(kv.HMEM || "").split(/\s+/).map((n) => Number(n) || 0);
  const hTotal = (hm[0] || 0) * 1024;
  const hAvail = (hm[1] || 0) * 1024;
  let memUsed = Math.max(0, hTotal - hAvail);
  let memTotal = hTotal;
  const cgm = String(kv.CG_MEM || "").split(/\s+/);
  if ((cgm[0] === "v2" || cgm[0] === "v1") && cgm[1] && cgm[1] !== "max") {
    const maxB = Number(cgm[1]) || 0;
    const curB = Number(cgm[2]) || 0;
    const infB = Number(cgm[3]) || 0;
    if (maxB > 0 && maxB < hTotal * 0.99) {
      memTotal = maxB;
      memUsed = Math.max(0, curB - infB);
    }
  }
  const memPct = memTotal > 0 ? clampPct((memUsed / memTotal) * 100) : 0;

  let rxBps = prev?.rxBps ?? 0;
  let txBps = prev?.txBps ?? 0;
  if (curNet && prevNet && wallSec > 0.05) {
    const dRx = curNet.rx - prevNet.rx;
    const dTx = curNet.tx - prevNet.tx;
    if (dRx >= 0) rxBps = dRx / wallSec;
    if (dTx >= 0) txBps = dTx / wallSec;
  }

  const entry = {
    machine,
    cpuPct,
    coresUsed,
    coresTotal,
    memPct,
    memUsed,
    memTotal,
    rxBps,
    txBps,
    rttMs,
    updatedAt: Date.now(),
    tip: buildTip(machine, cpuPct, coresUsed, coresTotal, memPct, memUsed, memTotal, rxBps, txBps, rttMs),
    raw: { nproc: hostCores, up: curUp, stat: curStat, cg: curCg, net: curNet },
  };
  badgeCache().set(machine, entry);
  return { entry, ok: true };
}
