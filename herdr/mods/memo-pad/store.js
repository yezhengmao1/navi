import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { appHome, exec, window } from "herdr";

const STORE_FILE = "memos.json";
const WEBDAV_CONFIG_FILE = "webdav.secret.json";
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const BUS_KEY = Symbol.for("herdr.memoPad.bus.v1");

function bus() {
  return (globalThis[BUS_KEY] ??= { rev: 0, listeners: new Set() });
}

export function memoBusRev() {
  return bus().rev;
}

export function subscribeMemoBus(fn) {
  const b = bus();
  b.listeners.add(fn);
  return () => b.listeners.delete(fn);
}

function notifyMemoBus(rev, sourceId) {
  const b = bus();
  b.rev = rev;
  for (const fn of [...b.listeners]) {
    try {
      fn(rev, sourceId);
    } catch {}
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

function homeDir() {
  return appHome().replace(/\\/g, "/");
}

function storePath() {
  return `${homeDir()}/${STORE_FILE}`;
}

export function newId() {
  return `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function starterMemo() {
  const now = Date.now();
  return {
    id: newId(),
    title: "欢迎使用 Herdr 备忘录",
    body: `# 快速备忘录使用说明

- [ ] 点击顶栏 **Memo** 或按 \`Ctrl + Shift + J\` 随时呼出/收起悬浮便签
- [x] 支持 Markdown 语法高亮、实时预览与分屏视图
- [ ] 支持直接勾选这里的 \`- [ ]\` 待办事项
- [ ] 点击顶栏 **云同步** 可配置 WebDAV 跨设备同步备忘录与 Herdr 配置

### 常用技巧
1. 按住顶栏空白处可随意拖动悬浮窗位置，下次打开自动记住位置。
2. 点击 **+ 上下文** 自动插入当前工作区、目录与 Git 分支信息。
3. 所有数据保存在本地 \`~/.config/herdr-app/memos.json\`。`,
    pinned: true,
    spaceId: null,
    spaceName: "全局",
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: 0,
  };
}

export function sortMemos(list) {
  return [...list].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0));
}

function normalizeMemo(m) {
  const now = Date.now();
  return {
    id: String(m?.id || newId()),
    title: typeof m?.title === "string" ? m.title : "",
    body: typeof m?.body === "string" ? m.body : "",
    pinned: Boolean(m?.pinned),
    spaceId: m?.spaceId ? String(m.spaceId) : null,
    spaceName: typeof m?.spaceName === "string" ? m.spaceName : m?.spaceId ? "工作区" : "全局",
    createdAt: Number(m?.createdAt || now),
    updatedAt: Number(m?.updatedAt || now),
    deleted: Boolean(m?.deleted),
    deletedAt: m?.deleted ? Number(m?.deletedAt || m?.updatedAt || now) : 0,
  };
}

export async function loadAllRecords() {
  const p = storePath();
  try {
    if (await fs.exists(p)) {
      const raw = await fs.readFile(p, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const now = Date.now();
        return sortMemos(
          parsed
            .map(normalizeMemo)
            .filter((m) => !m.deleted || now - (m.deletedAt || 0) <= TOMBSTONE_TTL_MS)
        );
      }
    }
  } catch {}
  return [starterMemo()];
}

export async function loadMemos() {
  const all = await loadAllRecords();
  return {
    memos: all.filter((m) => !m.deleted),
    tombstones: all.filter((m) => m.deleted),
  };
}

export async function saveMemos(activeMemos, tombstones = [], sourceId = null) {
  const p = storePath();
  const now = Date.now();
  const active = sortMemos((activeMemos || []).map((m) => normalizeMemo({ ...m, deleted: false, deletedAt: 0 })));
  const activeIds = new Set(active.map((m) => m.id));
  const keptTombs = (tombstones || [])
    .map(normalizeMemo)
    .filter((t) => t.deleted && !activeIds.has(t.id) && now - (t.deletedAt || 0) <= TOMBSTONE_TTL_MS);
  await fs.writeFile(p, JSON.stringify([...active, ...keptTombs], null, 2));
  const rev = Date.now();
  notifyMemoBus(rev, sourceId);
  return { memos: active, tombstones: keptTombs, rev };
}

// Lightweight background WebDAV auto-sync for memos.json (uses webdav.secret.json when autoSync=true)
function davEncode(rel) {
  return String(rel || "")
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8ToBase64(str) {
  const bytes = [];
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    let code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const tri = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(tri >> 18) & 63] + B64_CHARS[(tri >> 12) & 63] + (i + 1 < bytes.length ? B64_CHARS[(tri >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64_CHARS[tri & 63] : "=");
  }
  return out;
}

function davHeaders(cfg, extra = {}) {
  const h = { ...extra };
  if (cfg?.username || cfg?.password) {
    h["Authorization"] = `Basic ${utf8ToBase64(`${cfg.username || ""}:${cfg.password || ""}`)}`;
  }
  return h;
}

const PREFER_CURL_KEY = Symbol.for("herdr.webdav.preferCurl.v1");
let memoTmpSeq = 0;

function shouldPreferCurl(cfg) {
  return Boolean(cfg?.preferCurl || globalThis[PREFER_CURL_KEY]);
}

function markPreferCurl() {
  globalThis[PREFER_CURL_KEY] = true;
}

function curlQuote(v) {
  return `"${String(v ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function memoCurl(cfg, method, url, extraHeaders = {}, body = null) {
  const tmpDir = `${homeDir()}/mods/webdav-sync/.tmp`;
  await fs.mkdir(tmpDir, { recursive: true });
  const id = `m_${Date.now().toString(36)}_${++memoTmpSeq}`;
  const cfgFile = `${tmpDir}/c_${id}.cfg`;
  const bodyFile = `${tmpDir}/b_${id}.dat`;
  const outFile = `${tmpDir}/o_${id}.dat`;
  const lines = [
    `request = ${curlQuote(method)}`,
    `url = ${curlQuote(url)}`,
    `output = ${curlQuote(outFile)}`,
    `silent`,
    `show-error`,
    `location`,
    `connect-timeout = 12`,
    `max-time = 25`,
  ];
  if (cfg?.username || cfg?.password) lines.push(`user = ${curlQuote(`${cfg.username || ""}:${cfg.password || ""}`)}`);
  for (const [k, v] of Object.entries(extraHeaders || {})) lines.push(`header = ${curlQuote(`${k}: ${v}`)}`);
  if (body !== null && body !== undefined) {
    await fs.writeFile(bodyFile, body);
    lines.push(`data-binary = ${curlQuote(`@${bodyFile}`)}`);
  }
  await fs.writeFile(cfgFile, lines.join("\n"));
  const curlBin = window()?.platform === "windows" ? "curl.exe" : "curl";
  try {
    const r = await exec(curlBin, ["-K", cfgFile, "-w", "%{http_code}"], { timeout: 30000 });
    const status = Number((r.stdout || "").trim().slice(-3)) || 0;
    const text = (await fs.exists(outFile)) ? await fs.readFile(outFile, "utf8") : "";
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  } finally {
    await Promise.all([fs.unlink(cfgFile).catch(() => {}), fs.unlink(bodyFile).catch(() => {}), fs.unlink(outFile).catch(() => {})]);
  }
}

async function memoDavReq(cfg, method, url, extraHeaders = {}, body = null) {
  const hasAuth = Boolean(cfg?.username || cfg?.password);
  if (!shouldPreferCurl(cfg)) {
    try {
      const opts = { method, headers: davHeaders(cfg, extraHeaders) };
      if (body !== null && body !== undefined) opts.body = body;
      const res = await fetch(url, opts);
      if (hasAuth && (res.status === 401 || res.status === 403)) {
        const cr = await memoCurl(cfg, method, url, extraHeaders, body);
        if (cr.status !== 401 && cr.status !== 403) markPreferCurl();
        return cr;
      }
      return res;
    } catch {
      markPreferCurl();
    }
  }
  return memoCurl(cfg, method, url, extraHeaders, body);
}

function davUrl(cfg, rel) {
  const base = String(cfg?.url || "").trim().replace(/\/+$/, "");
  const dir = davEncode(cfg?.remoteDir || "herdr-sync");
  const sub = davEncode(rel);
  return [base, dir, sub].filter(Boolean).join("/");
}

function versionTs(m) {
  return Math.max(Number(m?.updatedAt || 0), Number(m?.deletedAt || 0));
}

export async function autoSyncMemosIfEnabled(sourceId = null) {
  const cfgPath = `${homeDir()}/${WEBDAV_CONFIG_FILE}`;
  if (!(await fs.exists(cfgPath))) return null;
  let cfg;
  try {
    cfg = JSON.parse(await fs.readFile(cfgPath, "utf8"));
  } catch {
    return null;
  }
  if (!cfg?.url || !cfg?.autoSync || cfg?.syncMemos === false) return null;

  const url = davUrl(cfg, "memos.json");
  const getRes = await memoDavReq(cfg, "GET", url);
  if (getRes.status === 401 || getRes.status === 403) throw new Error(`WebDAV 认证失败 (${getRes.status})`);
  if (!getRes.ok && getRes.status !== 404) throw new Error(`WebDAV 拉取失败 (${getRes.status})`);

  let remoteArr = [];
  if (getRes.ok) {
    try {
      const parsed = JSON.parse(await getRes.text());
      if (Array.isArray(parsed)) remoteArr = parsed.map(normalizeMemo);
    } catch {}
  }

  const localArr = await loadAllRecords();
  const byId = new Map();
  let pulled = 0;
  let pushed = 0;
  for (const m of localArr) byId.set(m.id, { rec: m, src: "local" });
  for (const rem of remoteArr) {
    const ex = byId.get(rem.id);
    if (!ex) {
      byId.set(rem.id, { rec: rem, src: "remote" });
      pulled += 1;
    } else {
      const lTs = versionTs(ex.rec), rTs = versionTs(rem);
      if (rTs > lTs) {
        byId.set(rem.id, { rec: rem, src: "remote" });
        pulled += 1;
      } else if (lTs > rTs) {
        pushed += 1;
      } else if (rem.deleted !== ex.rec.deleted && rem.deleted) {
        byId.set(rem.id, { rec: rem, src: "remote" });
        pulled += 1;
      }
    }
  }
  for (const [id, e] of byId) {
    if (e.src === "local" && !remoteArr.some((r) => r.id === id)) pushed += 1;
  }

  const now = Date.now();
  const merged = sortMemos([...byId.values()].map((x) => x.rec).filter((m) => !m.deleted || now - (m.deletedAt || 0) <= TOMBSTONE_TTL_MS));
  const mergedJson = JSON.stringify(merged, null, 2);

  if (pulled > 0) {
    await fs.writeFile(storePath(), mergedJson);
    notifyMemoBus(Date.now(), sourceId);
  }
  if (getRes.status === 404 || pushed > 0 || pulled > 0) {
    let putRes = await memoDavReq(cfg, "PUT", url, { "Content-Type": "application/json; charset=utf-8" }, mergedJson);
    if (putRes.status === 404 || putRes.status === 409) {
      const base = String(cfg.url).trim().replace(/\/+$/, "");
      let cur = base;
      for (const seg of String(cfg.remoteDir || "herdr-sync").split("/").filter(Boolean)) {
        cur = `${cur}/${encodeURIComponent(seg)}`;
        await memoDavReq(cfg, "MKCOL", `${cur}/`);
      }
      putRes = await memoDavReq(cfg, "PUT", url, { "Content-Type": "application/json; charset=utf-8" }, mergedJson);
    }
    if (!putRes.ok && putRes.status !== 201 && putRes.status !== 204) {
      throw new Error(`WebDAV 上传失败 (${putRes.status})`);
    }
  }
  return { pulled, pushed, memos: merged.filter((m) => !m.deleted), tombstones: merged.filter((m) => m.deleted) };
}

const todoCache = new WeakMap();

export function extractTodos(body, memoRef = null) {
  if (typeof body !== "string" || !body) return [];
  if (memoRef) {
    const cached = todoCache.get(memoRef);
    if (cached && cached.body === body) return cached.todos;
  }
  const lines = body.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*[-*]\s+)\[([ xX])\]\s*(.*)$/.exec(lines[i]);
    if (m) {
      out.push({
        lineIndex: i,
        checked: m[2].toLowerCase() === "x",
        text: m[3] || "(空白待办)",
      });
    }
  }
  if (memoRef) todoCache.set(memoRef, { body, todos: out });
  return out;
}

export function toggleTodoLine(body, lineIndex) {
  const lines = String(body || "").split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return body;
  const line = lines[lineIndex];
  const m = /^(\s*[-*]\s+\[)([ xX])(\]\s*.*)$/.exec(line);
  if (!m) return body;
  const nextMark = m[2].toLowerCase() === "x" ? " " : "x";
  lines[lineIndex] = `${m[1]}${nextMark}${m[3]}`;
  return lines.join("\n");
}

export function formatTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const diff = Date.now() - ts;
  if (diff >= 0 && diff < 60 * 1000) return "刚刚";
  if (diff >= 0 && diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`;
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
