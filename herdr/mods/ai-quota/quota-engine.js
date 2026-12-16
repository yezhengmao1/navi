// Shared AI coding plan quota engine for Antigravity (`agy usage --json`) and ChatGPT Codex (`wham/usage`).
// Keeps OAuth tokens strictly on their origin machine and publishes sanitized snapshots on globalThis.

import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { exec, home, machines, spaces, window, openOverlay, closeOverlay, settings } from "herdr";

const STORE_KEY = Symbol.for("herdr.aiQuota.store.v1");
const BUS_KEY = Symbol.for("herdr.aiQuota.bus.v1");
const HOVER_KEY = Symbol.for("herdr.aiQuota.hover.v1");
const MONITOR_HOVER_KEY = Symbol.for("herdr.serverMonitor.hover.v1");
const BUSY_STALE_MS = 25000;
const HOVER_STALE_MS = 180000; // 3 min freshness window on hover
const ERROR_RETRY_MS = 30000;  // 30s backoff before retrying a failed provider on hover

function closePeerMonitorHover() {
  const mh = globalThis[MONITOR_HOVER_KEY];
  if (!mh) return;
  mh.openTimer?.cancel?.();
  mh.openTimer = null;
  mh.closeTimer?.cancel?.();
  mh.closeTimer = null;
  mh.badgeOver = false;
  mh.cardOver = false;
  if (mh.overlayId) {
    const id = mh.overlayId;
    mh.overlayId = null;
    try { closeOverlay(id); } catch {}
  }
}

export function quotaHoverState() {
  return (globalThis[HOVER_KEY] ??= {
    badgeOver: false,
    cardOver: false,
    overlayId: null,
    openTimer: null,
    closeTimer: null,
    badgeCenterX: 0,
    cardRect: null, // { left, right, top, bottom } in logical px
  });
}

function isWindowInteractive() {
  const w = window();
  return !w || (w.active !== false && w.visible !== false);
}

export function closeQuotaHoverImmediate() {
  const h = quotaHoverState();
  h.openTimer?.cancel();
  h.openTimer = null;
  h.closeTimer?.cancel();
  h.closeTimer = null;
  h.badgeOver = false;
  h.cardOver = false;
  h.cardRect = null;
  if (h.overlayId) {
    const id = h.overlayId;
    h.overlayId = null;
    try { closeOverlay(id); } catch {}
  }
}

export function openQuotaHoverPopover(anchorCenterLogicalX = null) {
  if (!isWindowInteractive()) return;
  closePeerMonitorHover();
  const h = quotaHoverState();
  h.closeTimer?.cancel();
  h.closeTimer = null;
  if (h.overlayId) return;

  const popW = 336;
  const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1440;
  const cx = typeof anchorCenterLogicalX === "number" && anchorCenterLogicalX > 0
    ? anchorCenterLogicalX
    : h.badgeCenterX > 0
      ? h.badgeCenterX
      : winW - 360;
  const x = Math.max(12, Math.min(Math.round(winW - popW - 12), Math.round(cx - popW / 2)));
  const y = 42;

  h.cardRect = { left: x, right: x + popW, top: y, bottom: y + 520 };
  h.overlayId = openOverlay({
    mod: "ai-quota",
    kind: "window",
    frame: "none",
    at: { x, y },
    width: popW,
    props: { hoverPopover: true, width: popW },
  });
}

function scheduleQuotaHoverClose(cx, delayMs = 170) {
  const h = quotaHoverState();
  if (!h.overlayId) return;
  h.closeTimer?.cancel();
  h.closeTimer = cx.timer.after(delayMs, () => {
    h.closeTimer = null;
    if (!h.badgeOver && !h.cardOver) {
      closeQuotaHoverImmediate();
    }
  });
}

export function onQuotaBadgeMove(e) {
  const z = settings()?.zoom || 1;
  const b = e?.bounds;
  if (b && b.width > 0) {
    quotaHoverState().badgeCenterX = (b.x + b.width / 2) / z;
  } else if (typeof e?.position?.x === "number") {
    quotaHoverState().badgeCenterX = e.position.x / z;
  }
}

export function onQuotaBadgeHover(over, cx) {
  const h = quotaHoverState();
  if (!over) {
    h.badgeOver = false;
    h.openTimer?.cancel();
    h.openTimer = null;
    if (h.overlayId && !h.cardOver) {
      scheduleQuotaHoverClose(cx, 180);
    }
    return;
  }
  if (!isWindowInteractive()) return;
  closePeerMonitorHover();
  h.badgeOver = true;
  h.closeTimer?.cancel();
  h.closeTimer = null;
  // Trigger any stale refresh directly from the persistent top-bar View (sheet-tabs-plus)
  // so closing the ephemeral hover popover never cancels the in-flight exec().
  const st = quotaStore();
  if (needsHoverRefresh(st)) {
    refreshAllQuotas(false, cx);
  }
  if (h.overlayId) return;
  if (!h.openTimer) {
    h.openTimer = cx.timer.after(90, () => {
      h.openTimer = null;
      if (isWindowInteractive() && h.badgeOver && !h.overlayId) {
        openQuotaHoverPopover();
      }
    });
  }
}

export function onQuotaCardHover(over, cx) {
  const h = quotaHoverState();
  if (!isWindowInteractive()) {
    closeQuotaHoverImmediate();
    return;
  }
  h.cardOver = Boolean(over);
  if (over) {
    h.closeTimer?.cancel();
    h.closeTimer = null;
  } else if (!h.badgeOver) {
    scheduleQuotaHoverClose(cx, 140);
  }
}

export function onQuotaCardClosed(overlayId) {
  const h = quotaHoverState();
  if (overlayId && h.overlayId === overlayId) {
    h.overlayId = null;
    h.cardOver = false;
    h.cardRect = null;
    h.closeTimer?.cancel();
    h.closeTimer = null;
  }
}

export function onQuotaCardWatchdog() {
  const h = quotaHoverState();
  if (!h.overlayId) return;
  if (!isWindowInteractive()) {
    closeQuotaHoverImmediate();
  }
}

export function quotaStore() {
  const st = (globalThis[STORE_KEY] ??= {
    agy: null,       // { ok, source, fetchedAt, groups, gemini5h, geminiWeekly, claude5h, claudeWeekly, error }
    codex: null,     // { ok, source, fetchedAt, planType, windows, primary, secondary, credits, allowed, limitReached, error }
    updatedAt: 0,
    busy: false,
    busySince: 0,
    lastAttemptAt: 0,
    reqId: 0,
    inFlight: null,
    wantRefresh: false,
  });
  return st;
}

export function healStaleBusy(st = quotaStore(), now = Date.now()) {
  if (!st.busy) return false;
  const started = st.busySince || st.lastAttemptAt || 0;
  if (!started || now - started > BUSY_STALE_MS) {
    st.busy = false;
    st.busySince = 0;
    st.inFlight = null;
    return true;
  }
  return false;
}

export function isQuotaBusy(st = quotaStore()) {
  healStaleBusy(st);
  return Boolean(st.busy);
}

export function needsHoverRefresh(st = quotaStore(), now = Date.now()) {
  if (isQuotaBusy(st)) return false;
  if (!st.updatedAt) return true;
  if (now - st.updatedAt > HOVER_STALE_MS) return true;
  if (!st.agy?.ok && now - (st.agy?.fetchedAt || 0) > ERROR_RETRY_MS) return true;
  if (!st.codex?.ok && now - (st.codex?.fetchedAt || 0) > ERROR_RETRY_MS) return true;
  return false;
}

export function releaseOwnedQuotaRefresh(reqId) {
  if (!reqId) return;
  const st = quotaStore();
  if (st.reqId === reqId && st.busy) {
    st.busy = false;
    st.busySince = 0;
    st.inFlight = null;
    st.wantRefresh = true; // let the persistent top-bar finish the refresh cleanly
    notifyQuotaListeners();
  }
}

export function subscribeQuota(fn) {
  const set = (globalThis[BUS_KEY] ??= new Set());
  set.add(fn);
  return () => set.delete(fn);
}

export function notifyQuotaListeners() {
  const set = globalThis[BUS_KEY];
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(); } catch {}
  }
}

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

export function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

export function formatPct(v) {
  const n = clampPct(v);
  return Number.isInteger(n) ? `${n}%` : `${Number(n.toFixed(1))}%`;
}

export function formatResetCountdown(resetMs, now = Date.now()) {
  if (!Number.isFinite(resetMs) || resetMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((resetMs - now) / 1000));
  if (diffSec === 0) return "即将重置";
  if (diffSec < 60) return "<1m 后重置";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m 后重置`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m 后重置` : `${hours}h 后重置`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}天 ${remHours}h 后重置` : `${days}天 后重置`;
}

export function formatClock(ts) {
  if (!ts) return "--:--:--";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function quotaColor(pct, t) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return t.dim;
  if (pct < 20) return t.blocked || t.ansi1;
  if (pct < 50) return t.working || t.ansi3;
  return t.done || t.ansi2;
}

export function pickRemoteMachine() {
  const sp = (spaces() ?? []).find((s) => s.active);
  const ms = machines() ?? [];
  const connectedNames = new Set(
    ms.filter((m) => m?.name && (m.layout === "ready" || m.state === "connected")).map((m) => m.name)
  );
  if (sp?.machine && connectedNames.has(sp.machine)) return sp.machine;
  if (connectedNames.has("cpu_dev_env")) return "cpu_dev_env";
  for (const name of connectedNames) return name;
  return sp?.machine || ms[0]?.name || null;
}

function parseAgyUsageJson(rawStdout, sourceLabel) {
  const txt = String(rawStdout || "").trim();
  const start = txt.indexOf("{");
  if (start < 0) throw new Error("agy 未返回 JSON");
  const parsed = JSON.parse(txt.slice(start));
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(parsed.error || parsed.response || `agy 状态异常: ${parsed.status}`);
  }
  const rawGroups = parsed?.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new Error("agy 返回缺少 groups 数据");
  }
  const now = Date.now();
  const groups = rawGroups.map((g) => {
    const gName = String(g?.name || "Models");
    const isGemini = /gemini/i.test(gName);
    const isClaude = /claude|gpt|3p/i.test(gName);
    const buckets = (g?.buckets || []).map((b) => {
      const frac = typeof b?.remaining_fraction === "number" ? b.remaining_fraction : null;
      const remPct = frac !== null ? Number((clampPct(frac * 100)).toFixed(1)) : null;
      const resetMs = b?.reset_time ? Date.parse(b.reset_time) : NaN;
      const win = String(b?.window || "").toLowerCase();
      const label = win === "weekly" ? "周额度" : win === "5h" ? "5h 窗口" : b?.name || win || "额度";
      return {
        id: String(b?.id || `${gName}-${win}`),
        window: win,
        label,
        remainingPct: remPct,
        resetMs: Number.isFinite(resetMs) ? resetMs : 0,
        resetText: Number.isFinite(resetMs) ? formatResetCountdown(resetMs, now) : "",
        description: String(b?.description || ""),
      };
    });
    // Show 5h window above weekly window for natural top-to-bottom scan
    buckets.sort((a, b) => (a.window === "5h" ? -1 : b.window === "5h" ? 1 : 0));
    return {
      name: gName,
      shortName: isGemini ? "Gemini" : isClaude ? "Claude / GPT" : gName,
      kind: isGemini ? "gemini" : isClaude ? "claude" : "other",
      description: String(g?.description || ""),
      buckets,
    };
  });

  const gemGroup = groups.find((g) => g.kind === "gemini") || groups[0];
  const claudeGroup = groups.find((g) => g.kind === "claude") || null;
  const pickWin = (grp, w) => grp?.buckets?.find((b) => b.window === w)?.remainingPct ?? null;

  return {
    ok: true,
    source: sourceLabel,
    fetchedAt: now,
    groups,
    gemini5h: pickWin(gemGroup, "5h"),
    geminiWeekly: pickWin(gemGroup, "weekly"),
    claude5h: pickWin(claudeGroup, "5h"),
    claudeWeekly: pickWin(claudeGroup, "weekly"),
    error: null,
  };
}

function isRemoteMachineConnected(name) {
  if (!name) return false;
  const ms = machines() ?? [];
  return ms.some((m) => m?.name === name && (m.layout === "ready" || m.state === "connected"));
}

export async function fetchAntigravityQuota(remoteMachine) {
  const isWin = window()?.platform === "windows";
  const remoteReady = isRemoteMachineConnected(remoteMachine);
  let lastErr = "未检测到可用的 agy CLI";

  // 1. Prefer connected remote machine first (~4.9s, zero local laptop CPU/heat).
  //    Falls back cleanly to local `agy` if remote fails or no remote is connected.
  if (remoteReady) {
    try {
      const r = await exec("bash", ["-lc", "agy usage --json"], { on: remoteMachine, timeout: 12000 });
      if (r.code === 0) {
        return parseAgyUsageJson(r.stdout, remoteMachine);
      }
      lastErr = (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0];
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }

  // 2. Local `agy` (works completely offline from remotes).
  //    Only try explicit AppData fallback path if `agy` was NOT found on PATH — never re-run the same binary after timeout!
  const localCmds = [{ cmd: "agy", args: ["usage", "--json"], opts: { timeout: 22000 }, label: "本机" }];
  if (isWin) {
    const h = home();
    if (h) {
      localCmds.push({
        cmd: `${h.replace(/\//g, "\\")}\\AppData\\Local\\agy\\bin\\agy.exe`,
        args: ["usage", "--json"],
        opts: { timeout: 22000 },
        label: "本机",
        onlyIfMissing: true,
      });
    }
  }

  let prevNotFound = false;
  for (const c of localCmds) {
    if (c.onlyIfMissing && !prevNotFound) continue;
    try {
      const r = await exec(c.cmd, c.args, c.opts);
      if (r.code !== 0) {
        lastErr = (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0];
        prevNotFound = false;
        continue;
      }
      return parseAgyUsageJson(r.stdout, c.label);
    } catch (e) {
      const msg = e?.message || String(e);
      lastErr = msg;
      prevNotFound = /not found|enoent|cannot start|program not found/i.test(msg);
    }
  }

  return {
    ok: false,
    source: remoteReady ? remoteMachine : "本机",
    fetchedAt: Date.now(),
    groups: [],
    gemini5h: null,
    geminiWeekly: null,
    claude5h: null,
    claudeWeekly: null,
    error: lastErr,
  };
}

// Remote/local Codex quota reader in Python. Kept purely on the machine holding auth.json
// so the OAuth token is never transferred out or logged.
const CODEX_PY_SCRIPT = `
import base64, json, os, urllib.request, urllib.error

def load_auth():
    paths = [
        os.path.expanduser("~/.pi/agent/auth.json"),
        os.path.expanduser("~/.codex/auth.json"),
    ]
    for p in paths:
        if not os.path.exists(p):
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                d = json.load(f)
        except Exception:
            continue
        if isinstance(d.get("openai-codex"), dict):
            oc = d["openai-codex"]
            tok = oc.get("access") or ""
            acc = oc.get("accountId") or ""
            if tok:
                return tok, acc, p
        if isinstance(d.get("tokens"), dict):
            tks = d["tokens"]
            tok = tks.get("access_token") or ""
            acc = tks.get("account_id") or ""
            if tok:
                return tok, acc, p
    return "", "", ""

tok, acc, src_path = load_auth()
if not tok:
    print("QUOTA_JSON:" + json.dumps({"ok": False, "error": "未找到 Codex OAuth 凭证 (~/.pi/agent/auth.json)"}))
    raise SystemExit(0)

if not acc and "." in tok:
    try:
        seg = tok.split(".")[1]
        seg += "=" * (-len(seg) % 4)
        claims = json.loads(base64.urlsafe_b64decode(seg).decode("utf-8"))
        acc = (claims.get("https://api.openai.com/auth") or {}).get("chatgpt_account_id") or ""
    except Exception:
        acc = ""

if not acc:
    print("QUOTA_JSON:" + json.dumps({"ok": False, "error": "凭证缺少 chatgpt_account_id 声明"}))
    raise SystemExit(0)

req = urllib.request.Request(
    "https://chatgpt.com/backend-api/wham/usage",
    headers={
        "Authorization": "Bearer " + tok,
        "ChatGPT-Account-Id": acc,
        "Accept": "application/json",
        "User-Agent": "codex-cli",
    },
)
try:
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    out = {
        "ok": True,
        "plan_type": data.get("plan_type"),
        "rate_limit": data.get("rate_limit"),
        "code_review_rate_limit": data.get("code_review_rate_limit"),
        "credits": data.get("credits"),
    }
    print("QUOTA_JSON:" + json.dumps(out, ensure_ascii=False))
except urllib.error.HTTPError as e:
    print("QUOTA_JSON:" + json.dumps({"ok": False, "error": f"HTTP {e.code}"}))
except Exception as e:
    print("QUOTA_JSON:" + json.dumps({"ok": False, "error": str(e)}))
`.trim();

function parseCodexWindow(w, now) {
  if (!w || typeof w !== "object") return null;
  const used = Number(w.used_percent);
  const secs = Number(w.limit_window_seconds);
  if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isFinite(secs) || secs <= 0) return null;
  const remPct = Number(clampPct(100 - used).toFixed(1));
  const isWeekly = secs === 604800;
  const is5h = secs === 18000;
  const label = isWeekly ? "周额度" : is5h ? "5h 窗口" : secs % 3600 === 0 ? `${secs / 3600}h 窗口` : `${secs}s 窗口`;
  const resetMs =
    typeof w.reset_at === "number" && Number.isFinite(w.reset_at) && w.reset_at > 0
      ? w.reset_at * 1000
      : typeof w.reset_after_seconds === "number" && Number.isFinite(w.reset_after_seconds) && w.reset_after_seconds >= 0
        ? now + w.reset_after_seconds * 1000
        : 0;
  return {
    window: isWeekly ? "weekly" : is5h ? "5h" : `${secs}s`,
    label,
    usedPct: used,
    remainingPct: remPct,
    limitSeconds: secs,
    resetMs,
    resetText: resetMs ? formatResetCountdown(resetMs, now) : "",
  };
}

async function fetchLocalCodexQuota(now, cx = null) {
  const h = (home() || "").replace(/\\/g, "/");
  if (!h) return null;
  const paths = [`${h}/.pi/agent/auth.json`, `${h}/.codex/auth.json`];
  let tok = "";
  let acc = "";
  for (const p of paths) {
    try {
      const raw = await fs.readFile(p, "utf8");
      const d = JSON.parse(raw);
      if (d?.["openai-codex"]?.access) {
        tok = String(d["openai-codex"].access);
        acc = String(d["openai-codex"].accountId || "");
        break;
      }
      if (d?.tokens?.access_token) {
        tok = String(d.tokens.access_token);
        acc = String(d.tokens.account_id || "");
        break;
      }
    } catch {}
  }
  if (!tok) return null;
  if (!acc && tok.includes(".")) {
    try {
      const seg = tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = seg + "=".repeat((4 - (seg.length % 4)) % 4);
      const claims = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
      acc = String(claims?.["https://api.openai.com/auth"]?.chatgpt_account_id || "");
    } catch {}
  }
  if (!acc) return null;
  let abortTimer = null;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  if (ctrl && cx?.timer) {
    abortTimer = cx.timer.after(8000, () => {
      try { ctrl.abort(); } catch {}
    });
  }
  try {
    const resp = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      ...(ctrl ? { signal: ctrl.signal } : {}),
      headers: {
        Authorization: `Bearer ${tok}`,
        "ChatGPT-Account-Id": acc,
        Accept: "application/json",
        "User-Agent": "codex-cli",
      },
    });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}`, source: "本机" };
    const data = await resp.json();
    return buildCodexSnapshot(data, "本机", now);
  } catch (e) {
    return { ok: false, error: e?.message || String(e), source: "本机" };
  } finally {
    abortTimer?.cancel?.();
  }
}

function buildCodexSnapshot(data, source, now) {
  const rl = data.rate_limit || {};
  const wins = [parseCodexWindow(rl.primary_window, now), parseCodexWindow(rl.secondary_window, now)].filter(Boolean);
  wins.sort((a, b) => a.limitSeconds - b.limitSeconds);
  const weekly = wins.find((w) => w.window === "weekly") || wins[wins.length - 1] || null;
  const shortWin = wins.find((w) => w.window !== "weekly") || null;
  const cr = data.credits && typeof data.credits === "object" ? data.credits : null;
  const credits =
    cr && (cr.has_credits || cr.unlimited)
      ? {
          unlimited: Boolean(cr.unlimited),
          balance: Number.isFinite(Number(cr.balance)) ? Math.round(Number(cr.balance)) : null,
          overageReached: Boolean(cr.overage_limit_reached),
        }
      : null;
  return {
    ok: true,
    source,
    fetchedAt: now,
    planType: String(data.plan_type || "").toUpperCase(),
    allowed: rl.allowed !== false,
    limitReached: Boolean(rl.limit_reached),
    windows: wins,
    shortWin,
    weekly,
    credits,
    error: null,
  };
}

export async function fetchCodexQuota(remoteMachine, cx = null) {
  const now = Date.now();
  // 1. Try local credentials first (works even with zero remote machines connected)
  const localRes = await fetchLocalCodexQuota(now, cx);
  if (localRes?.ok) return localRes;

  const targets = [];
  if (remoteMachine && isRemoteMachineConnected(remoteMachine)) targets.push(remoteMachine);
  if (remoteMachine !== "cpu_dev_env" && isRemoteMachineConnected("cpu_dev_env")) {
    targets.push("cpu_dev_env");
  }
  if (!targets.length) {
    return {
      ok: false,
      source: "本机",
      fetchedAt: now,
      planType: "",
      windows: [],
      shortWin: null,
      weekly: null,
      credits: null,
      error: localRes?.error || "本机未登录 Codex 且无远端机器",
    };
  }

  let lastErr = localRes?.error || "无法获取 Codex 额度";
  for (const on of targets) {
    try {
      const r = await exec("bash", ["-lc", 'python3 -c "$1"', "_", CODEX_PY_SCRIPT], { on, timeout: 12000 });
      const txt = String(r.stdout || "");
      const mIdx = txt.indexOf("QUOTA_JSON:");
      if (mIdx < 0) {
        lastErr = (r.stderr || txt || `exit ${r.code}`).trim().split(/\r?\n/)[0];
        continue;
      }
      const jsonLine = txt.slice(mIdx + "QUOTA_JSON:".length).trim().split(/\r?\n/)[0];
      const data = JSON.parse(jsonLine);
      if (!data.ok) {
        lastErr = data.error || "Codex 接口返回错误";
        continue;
      }
      return buildCodexSnapshot(data, on, now);
    } catch (e) {
      lastErr = e?.message || String(e);
    }
  }
  return {
    ok: false,
    source: targets[0],
    fetchedAt: now,
    planType: "",
    windows: [],
    shortWin: null,
    weekly: null,
    credits: null,
    error: lastErr,
  };
}

export function refreshAllQuotas(force = false, cx = null, opts = null) {
  const st = quotaStore();
  const now = Date.now();
  healStaleBusy(st, now);

  if (st.busy) {
    // Allow manual "刷新" click to override a request that has been running > 8s
    if (!force || now - (st.busySince || 0) < 8000) {
      return st.inFlight || Promise.resolve(st);
    }
  }
  if (!force && st.updatedAt > 0 && now - st.updatedAt < 45000) {
    return Promise.resolve(st);
  }

  const myReqId = (st.reqId || 0) + 1;
  st.reqId = myReqId;
  st.busy = true;
  st.busySince = now;
  st.lastAttemptAt = now;
  st.wantRefresh = false;
  if (opts?.owner) opts.owner.ownedReqId = myReqId;
  notifyQuotaListeners();

  const remote = pickRemoteMachine();

  const applyAgy = (agy) => {
    if (st.reqId !== myReqId) return;
    if (agy.ok || !st.agy) st.agy = agy;
    else st.agy = { ...st.agy, error: agy.error, fetchedAt: agy.fetchedAt };
    notifyQuotaListeners();
  };

  const applyCodex = (codex) => {
    if (st.reqId !== myReqId) return;
    if (codex.ok || !st.codex) st.codex = codex;
    else st.codex = { ...st.codex, error: codex.error, fetchedAt: codex.fetchedAt };
    notifyQuotaListeners();
  };

  const finish = () => {
    if (st.reqId !== myReqId) return;
    st.updatedAt = Date.now();
    st.busy = false;
    st.busySince = 0;
    st.inFlight = null;
    if (opts?.owner && opts.owner.ownedReqId === myReqId) opts.owner.ownedReqId = 0;
    notifyQuotaListeners();
  };

  const runWork = async (runCx) => {
    let watchdog = null;
    if (runCx?.timer) {
      watchdog = runCx.timer.after(BUSY_STALE_MS, () => {
        if (st.reqId === myReqId && st.busy) {
          st.busy = false;
          st.busySince = 0;
          st.inFlight = null;
          notifyQuotaListeners();
        }
      });
    }
    try {
      const agyP = fetchAntigravityQuota(remote)
        .then(applyAgy)
        .catch((e) => applyAgy({ ok: false, source: remote || "本机", fetchedAt: Date.now(), groups: [], gemini5h: null, geminiWeekly: null, claude5h: null, claudeWeekly: null, error: e?.message || String(e) }));
      const codexP = fetchCodexQuota(remote, runCx)
        .then(applyCodex)
        .catch((e) => applyCodex({ ok: false, source: remote || "本机", fetchedAt: Date.now(), planType: "", windows: [], shortWin: null, weekly: null, credits: null, error: e?.message || String(e) }));
      await Promise.all([agyP, codexP]);
    } finally {
      watchdog?.cancel?.();
      finish();
    }
    return st;
  };

  if (cx?.spawn) {
    let resolveOut;
    const p = new Promise((res) => { resolveOut = res; });
    st.inFlight = p;
    cx.spawn(async (spawnCx) => {
      try {
        await runWork(spawnCx);
      } finally {
        resolveOut(st);
      }
    });
    return p;
  }

  const p = runWork(null);
  st.inFlight = p;
  return p;
}
