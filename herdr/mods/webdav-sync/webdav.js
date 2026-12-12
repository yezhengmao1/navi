import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { gzipSync, gunzipSync } from "zlib";
import { appHome, exec, window } from "herdr";

const CONFIG_FILE = "webdav.secret.json";
const MEMOS_FILE = "memos.json";
const FALLBACK_SHIPPED_LAYOUTS = new Set(["main.json", "terminals.json", "win98.json"]);
const SHIPPED_THEMES = new Set(["win98.json"]);
const LOCAL_ONLY_SETTINGS = new Set(["core", "wsl"]);
const PORTABLE_SHARED_KEYS = ["layout", "workspace.panels", "space.colors", "sidebar.width", "agents.sort"];
const SKIP_MOD_FILES = new Set(["gpui-kit.d.ts", "herdr.d.ts", "jsconfig.json", "webdav.secret.json"]);
const SKIP_MOD_EXT_RE = /\.(exe|dll|so|dylib|bin|pdb|zip|tar|gz)$/i;
const TEXT_EXT_RE = /\.(js|mjs|cjs|json|svg|md|txt|css|ts|ps1|sh)$/i;
const MAX_MOD_FILE_BYTES = 512 * 1024;
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MEMO_BUS_KEY = Symbol.for("herdr.memoPad.bus.v1");

export const DEFAULT_CONFIG = {
  url: "",
  remoteDir: "herdr-sync",
  username: "",
  password: "",
  autoSync: true,
  syncMemos: true,
  syncMods: true,
  syncKeys: true,
  syncSettings: true,
  syncLayouts: true,
  preferCurl: false,
  lastSyncAt: 0,
  lastStatus: "",
};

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

function configPath() {
  return `${homeDir()}/${CONFIG_FILE}`;
}

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function notifyMemoBus() {
  const b = (globalThis[MEMO_BUS_KEY] ??= { rev: 0, listeners: new Set() });
  const rev = Date.now();
  b.rev = rev;
  for (const fn of [...b.listeners]) {
    try {
      fn(rev, "webdav-sync");
    } catch {}
  }
}

export async function loadWebDavConfig() {
  try {
    const p = configPath();
    if (await fs.exists(p)) {
      const parsed = JSON.parse(await fs.readFile(p, "utf8"));
      if (parsed && typeof parsed === "object") {
        return { ...DEFAULT_CONFIG, ...parsed };
      }
    }
  } catch {}
  return { ...DEFAULT_CONFIG };
}

export async function saveWebDavConfig(cfg) {
  const clean = {
    ...DEFAULT_CONFIG,
    ...cfg,
    url: String(cfg?.url || "").trim().replace(/\/+$/, ""),
    remoteDir: String(cfg?.remoteDir || "herdr-sync").trim().replace(/^\/+|\/+$/g, "") || "herdr-sync",
    username: String(cfg?.username || "").trim(),
    password: String(cfg?.password || ""),
  };
  await fs.writeFile(configPath(), JSON.stringify(clean, null, 2));
  return clean;
}

function encodeRelPath(rel) {
  return String(rel || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function buildUrl(cfg, relPath = "") {
  const base = String(cfg?.url || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("请先填写 WebDAV 地址");
  const dir = encodeRelPath(cfg?.remoteDir || "");
  const sub = encodeRelPath(relPath);
  const parts = [base];
  if (dir) parts.push(dir);
  if (sub) parts.push(sub);
  return parts.join("/");
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes) {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const tri = (a << 16) | (b << 8) | c;
    out +=
      B64_CHARS[(tri >> 18) & 63] +
      B64_CHARS[(tri >> 12) & 63] +
      (i + 1 < len ? B64_CHARS[(tri >> 6) & 63] : "=") +
      (i + 2 < len ? B64_CHARS[tri & 63] : "=");
  }
  return out;
}

export function utf8ToBase64(str) {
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
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return bytesToBase64(bytes);
}

function buildHeaders(cfg, extra = {}) {
  const headers = { ...extra };
  if (cfg?.username || cfg?.password) {
    headers["Authorization"] = `Basic ${utf8ToBase64(`${cfg.username || ""}:${cfg.password || ""}`)}`;
  }
  return headers;
}

const PREFER_CURL_KEY = Symbol.for("herdr.webdav.preferCurl.v1");
let tmpSeq = 0;

function getPreferCurl(cfg) {
  return Boolean(cfg?.preferCurl || globalThis[PREFER_CURL_KEY]);
}

function markPreferCurl() {
  globalThis[PREFER_CURL_KEY] = true;
}

function curlQuote(v) {
  return `"${String(v ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function curlRequest(cfg, method, url, extraHeaders = {}, body = null) {
  const tmpDir = `${homeDir()}/mods/webdav-sync/.tmp`;
  await fs.mkdir(tmpDir, { recursive: true });
  const id = `${Date.now().toString(36)}_${++tmpSeq}`;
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
    `max-time = 30`,
  ];
  if (cfg?.username || cfg?.password) {
    lines.push(`user = ${curlQuote(`${cfg.username || ""}:${cfg.password || ""}`)}`);
  }
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    lines.push(`header = ${curlQuote(`${k}: ${v}`)}`);
  }
  if (body !== null && body !== undefined) {
    await fs.writeFile(bodyFile, typeof body === "string" ? body : Buffer.from(body));
    lines.push(`data-binary = ${curlQuote(`@${bodyFile}`)}`);
  }
  await fs.writeFile(cfgFile, lines.join("\n"));

  const curlBin = window()?.platform === "windows" ? "curl.exe" : "curl";
  try {
    const r = await exec(curlBin, ["-K", cfgFile, "-w", "%{http_code}"], { timeout: 35000 });
    const status = Number((r.stdout || "").trim().slice(-3)) || 0;
    if (r.code !== 0 && !status) {
      throw new Error((r.stderr || `curl exit ${r.code}`).trim());
    }
    let text = "";
    if (await fs.exists(outFile)) {
      text = await fs.readFile(outFile, "utf8");
    }
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  } finally {
    await Promise.all([
      fs.unlink(cfgFile).catch(() => {}),
      fs.unlink(bodyFile).catch(() => {}),
      fs.unlink(outFile).catch(() => {}),
    ]);
  }
}

async function davRequest(cfg, method, url, extraHeaders = {}, body = null) {
  const hasAuth = Boolean(cfg?.username || cfg?.password);
  if (!getPreferCurl(cfg)) {
    try {
      const opts = { method, headers: buildHeaders(cfg, extraHeaders) };
      if (body !== null && body !== undefined) opts.body = body;
      const res = await fetch(url, opts);
      if (hasAuth && (res.status === 401 || res.status === 403)) {
        const cr = await curlRequest(cfg, method, url, extraHeaders, body);
        if (cr.status !== 401 && cr.status !== 403) {
          markPreferCurl();
        }
        return cr;
      }
      return res;
    } catch {
      markPreferCurl();
    }
  }
  return curlRequest(cfg, method, url, extraHeaders, body);
}

export async function testWebDavConnection(cfg) {
  const base = String(cfg?.url || "").trim().replace(/\/+$/, "");
  if (!base) throw new Error("请先填写 WebDAV 服务地址");
  let res;
  try {
    res = await davRequest(cfg, "PROPFIND", base + "/", { Depth: "0" });
  } catch {
    res = await davRequest(cfg, "OPTIONS", base + "/");
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`认证失败 (HTTP ${res.status})，请检查用户名或密码`);
  }
  if (res.status === 404) {
    throw new Error(`地址不存在 (HTTP 404): ${base}`);
  }
  if (res.status >= 200 && res.status < 400) {
    return { ok: true, status: res.status };
  }
  if (res.status === 405) {
    const r2 = await davRequest(cfg, "PROPFIND", buildUrl(cfg) + "/", { Depth: "0" });
    if (r2.status === 401 || r2.status === 403) throw new Error(`认证失败 (HTTP ${r2.status})`);
    if (r2.status === 404 || (r2.status >= 200 && r2.status < 400)) return { ok: true, status: r2.status };
  }
  throw new Error(`服务返回异常状态码 HTTP ${res.status}`);
}

async function ensureRemoteDir(cfg, subDir = "") {
  const base = String(cfg?.url || "").trim().replace(/\/+$/, "");
  const segs = [
    ...String(cfg?.remoteDir || "").split("/").filter(Boolean),
    ...String(subDir || "").split("/").filter(Boolean),
  ];
  let cur = base;
  for (const seg of segs) {
    cur = `${cur}/${encodeURIComponent(seg)}`;
    const res = await davRequest(cfg, "MKCOL", `${cur}/`);
    if (res.status === 401 || res.status === 403) {
      throw new Error(`创建目录认证失败 (HTTP ${res.status})`);
    }
    if (res.status >= 500) {
      throw new Error(`创建远端目录失败 (HTTP ${res.status})`);
    }
  }
}

async function davGetText(cfg, relPath) {
  const url = buildUrl(cfg, relPath);
  const res = await davRequest(cfg, "GET", url);
  if (res.status === 404) return null;
  if (res.status === 401 || res.status === 403) {
    throw new Error(`拉取 ${relPath} 认证失败 (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`拉取 ${relPath} 失败 (HTTP ${res.status})`);
  return await res.text();
}

async function davPutText(cfg, relPath, text, contentType = "application/json; charset=utf-8") {
  const url = buildUrl(cfg, relPath);
  let res = await davRequest(cfg, "PUT", url, { "Content-Type": contentType }, text);
  if (res.status === 404 || res.status === 409) {
    const parent = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
    await ensureRemoteDir(cfg, parent);
    res = await davRequest(cfg, "PUT", url, { "Content-Type": contentType }, text);
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(`上传 ${relPath} 认证失败 (HTTP ${res.status})`);
  }
  if (!res.ok && res.status !== 201 && res.status !== 204) {
    throw new Error(`上传 ${relPath} 失败 (HTTP ${res.status})`);
  }
}

async function readJsonSafe(absPath, fallback = null) {
  try {
    if (await fs.exists(absPath)) return JSON.parse(await fs.readFile(absPath, "utf8"));
  } catch {}
  return fallback;
}

async function loadShippedSets() {
  const installed = await readJsonSafe(`${homeDir()}/installed.json`, {});
  const shippedMods = new Set();
  const shippedLayouts = new Set(FALLBACK_SHIPPED_LAYOUTS);
  if (installed && typeof installed === "object") {
    for (const k of Object.keys(installed)) {
      if (k.startsWith("layout:")) {
        shippedLayouts.add(`${k.slice("layout:".length)}.json`);
      } else {
        shippedMods.add(k);
      }
    }
  }
  return { shippedMods, shippedLayouts };
}

// ---- 1. Memos (field-level merge + deletion tombstones) ----

function memoVersionTs(m) {
  return Math.max(Number(m?.updatedAt || 0), Number(m?.deletedAt || 0));
}

function normalizeMemoRecord(m) {
  const now = Date.now();
  return {
    id: String(m?.id || `m_${now.toString(36)}`),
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

export function mergeMemoRecords(localList, remoteList) {
  const now = Date.now();
  const byId = new Map();
  let pulledCount = 0;
  let pushedCount = 0;

  for (const raw of localList || []) {
    if (!raw?.id) continue;
    byId.set(String(raw.id), { rec: normalizeMemoRecord(raw), src: "local" });
  }
  for (const raw of remoteList || []) {
    if (!raw?.id) continue;
    const rem = normalizeMemoRecord(raw);
    const ex = byId.get(rem.id);
    if (!ex) {
      byId.set(rem.id, { rec: rem, src: "remote" });
      pulledCount += 1;
    } else {
      const lTs = memoVersionTs(ex.rec);
      const rTs = memoVersionTs(rem);
      if (rTs > lTs) {
        byId.set(rem.id, { rec: rem, src: "remote" });
        pulledCount += 1;
      } else if (lTs > rTs) {
        pushedCount += 1;
      } else if (rem.deleted !== ex.rec.deleted) {
        if (rem.deleted) {
          byId.set(rem.id, { rec: rem, src: "remote" });
          pulledCount += 1;
        } else {
          pushedCount += 1;
        }
      } else if (rem.body !== ex.rec.body || rem.title !== ex.rec.title || rem.pinned !== ex.rec.pinned) {
        if ((rem.body || "").length > (ex.rec.body || "").length) {
          byId.set(rem.id, { rec: rem, src: "remote" });
          pulledCount += 1;
        } else {
          pushedCount += 1;
        }
      }
    }
  }

  const remoteIds = new Set((remoteList || []).filter((r) => r?.id).map((r) => String(r.id)));
  for (const [id, entry] of byId) {
    if (entry.src === "local" && !remoteIds.has(id)) {
      pushedCount += 1;
    }
  }

  const merged = [];
  for (const { rec } of byId.values()) {
    if (rec.deleted && rec.deletedAt > 0 && now - rec.deletedAt > TOMBSTONE_TTL_MS) continue;
    merged.push(rec);
  }
  merged.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0));
  return { merged, pulledCount, pushedCount };
}

export async function syncMemosOnly(cfg, mode = "both") {
  const localPath = `${homeDir()}/${MEMOS_FILE}`;
  const localRaw = (await readJsonSafe(localPath, [])) || [];
  const localArr = Array.isArray(localRaw) ? localRaw : [];

  if (mode === "push") {
    const normalized = localArr.map(normalizeMemoRecord);
    await davPutText(cfg, "memos.json", JSON.stringify(normalized, null, 2));
    return `memos.json: 已上传 ${normalized.filter((m) => !m.deleted).length} 条备忘`;
  }

  const remoteText = await davGetText(cfg, "memos.json");
  let remoteArr = [];
  if (remoteText) {
    try {
      const parsed = JSON.parse(remoteText);
      if (Array.isArray(parsed)) remoteArr = parsed;
    } catch {
      throw new Error("云端 memos.json 格式损坏");
    }
  }

  if (mode === "pull") {
    if (!remoteText) return "memos.json: 云端尚无备忘文件";
    const normalized = remoteArr.map(normalizeMemoRecord);
    await fs.writeFile(localPath, JSON.stringify(normalized, null, 2));
    notifyMemoBus();
    return `memos.json: 已拉取覆盖 ${normalized.filter((m) => !m.deleted).length} 条备忘`;
  }

  const { merged, pulledCount, pushedCount } = mergeMemoRecords(localArr, remoteArr);
  const localJson = JSON.stringify(localArr.map(normalizeMemoRecord), null, 2);
  const mergedJson = JSON.stringify(merged, null, 2);
  if (pulledCount > 0 || localJson !== mergedJson) {
    await fs.writeFile(localPath, mergedJson);
    notifyMemoBus();
  }
  if (!remoteText || pushedCount > 0 || pulledCount > 0) {
    await davPutText(cfg, "memos.json", mergedJson);
  }
  const activeCount = merged.filter((m) => !m.deleted).length;
  return `memos.json: 共 ${activeCount} 条（拉取 ${pulledCount} / 上传 ${pushedCount}）`;
}

// ---- 2. Custom Mods (single-bundle JSON snapshot, SHA-256 delta writes) ----

async function collectCustomModsBundle(shippedMods) {
  const modsRoot = `${homeDir()}/mods`;
  const files = {};
  const modNames = [];
  if (!(await fs.exists(modsRoot))) return { modNames, files };

  const entries = await fs.readdir(modsRoot, { withFileTypes: true });
  const pending = [];
  for (const d of entries) {
    if (!d.isDirectory() || d.name.startsWith(".") || shippedMods.has(d.name)) continue;
    modNames.push(d.name);
    const walk = async (relSub) => {
      const absDir = relSub ? `${modsRoot}/${d.name}/${relSub}` : `${modsRoot}/${d.name}`;
      const list = await fs.readdir(absDir, { withFileTypes: true });
      for (const item of list) {
        if (item.name.startsWith(".") || item.name === ".cache") continue;
        const rel = relSub ? `${relSub}/${item.name}` : item.name;
        const abs = `${absDir}/${item.name}`;
        if (item.isDirectory()) {
          await walk(rel);
        } else {
          if (SKIP_MOD_FILES.has(item.name) || SKIP_MOD_EXT_RE.test(item.name)) continue;
          pending.push({ key: `${d.name}/${rel}`, name: item.name, abs });
        }
      }
    };
    await walk("");
  }
  await Promise.all(
    pending.map(async ({ key, name, abs }) => {
      const bytes = await fs.readFile(abs);
      if (bytes.length > MAX_MOD_FILE_BYTES) return;
      const isText = TEXT_EXT_RE.test(name);
      files[key] = {
        encoding: isText ? "utf8" : "base64",
        content: isText ? Buffer.from(bytes).toString("utf8") : Buffer.from(bytes).toString("base64"),
        sha256: sha256Hex(bytes),
      };
    })
  );
  modNames.sort();
  return { modNames, files };
}

async function writeBundleFileIfChanged(relKey, entry) {
  if (!relKey || relKey.includes("..") || relKey.startsWith("/")) return false;
  const abs = `${homeDir()}/mods/${relKey}`;
  const parent = abs.slice(0, abs.lastIndexOf("/"));
  const bytes = entry.encoding === "base64" ? Buffer.from(entry.content || "", "base64") : Buffer.from(entry.content || "", "utf8");
  const targetHash = entry.sha256 || sha256Hex(bytes);
  if (await fs.exists(abs)) {
    try {
      const cur = await fs.readFile(abs);
      if (sha256Hex(cur) === targetHash) return false;
    } catch {}
  }
  await fs.mkdir(parent, { recursive: true });
  await fs.writeFile(abs, bytes);
  return true;
}

function computeModsTreeHash(files) {
  const keys = Object.keys(files).sort();
  return sha256Hex(keys.map((k) => `${k}:${files[k]?.sha256 || ""}`).join("\n"));
}

function encodeGzipPayload(obj) {
  const raw = JSON.stringify(obj);
  const gz = gzipSync(raw);
  return `GZ1:${Buffer.from(gz).toString("base64")}`;
}

function decodeGzipPayload(text) {
  if (!text) return null;
  if (text.startsWith("GZ1:")) {
    const gz = Buffer.from(text.slice(4), "base64");
    return JSON.parse(Buffer.from(gunzipSync(gz)).toString("utf8"));
  }
  return JSON.parse(text);
}

async function syncMods(cfg, mode, shippedMods, manifestPromise = null) {
  const [local, remoteManifest] = await Promise.all([
    collectCustomModsBundle(shippedMods),
    manifestPromise || Promise.resolve(null),
  ]);
  const localHash = computeModsTreeHash(local.files);

  if (mode === "push") {
    const payload = { updatedAt: Date.now(), modNames: local.modNames, hash: localHash, files: local.files };
    const encoded = encodeGzipPayload(payload);
    await davPutText(cfg, "mods.bundle.gz.txt", encoded, "text/plain; charset=utf-8");
    return {
      log: `mods/: 已压缩上传 ${local.modNames.length} 个插件 (${Math.round(encoded.length / 1024)} KB)`,
      hash: localHash,
    };
  }

  // Fast-path: in "both" mode, if remote manifest already has the exact same modsHash, skip 100% of bundle transfer!
  if (mode === "both" && remoteManifest?.modsHash && remoteManifest.modsHash === localHash) {
    return {
      log: `mods/: 共 ${local.modNames.length} 个插件（指纹一致，零流量跳过）`,
      hash: localHash,
    };
  }

  let remoteText = await davGetText(cfg, "mods.bundle.gz.txt");
  if (!remoteText) remoteText = await davGetText(cfg, "mods.bundle.json");
  let remote = null;
  if (remoteText) {
    try {
      const parsed = decodeGzipPayload(remoteText);
      if (parsed && typeof parsed.files === "object") remote = parsed;
    } catch {
      throw new Error("云端 mods 插件包格式损坏");
    }
  }

  if (mode === "pull") {
    if (!remote) return { log: "mods/: 云端尚无插件包", hash: localHash };
    let written = 0;
    await Promise.all(
      Object.entries(remote.files).map(async ([k, entry]) => {
        const topMod = k.split("/")[0];
        if (shippedMods.has(topMod)) return;
        if (await writeBundleFileIfChanged(k, entry)) written += 1;
      })
    );
    return {
      log: `mods/: 已拉取 ${remote.modNames?.length || 0} 个插件（更新 ${written} 个文件）`,
      hash: remote.hash || computeModsTreeHash(remote.files),
    };
  }

  const mergedFiles = { ...(remote?.files || {}), ...local.files };
  let pulledFiles = 0;
  if (remote?.files) {
    await Promise.all(
      Object.entries(remote.files).map(async ([k, entry]) => {
        const topMod = k.split("/")[0];
        if (shippedMods.has(topMod) || local.files[k]) return;
        if (await writeBundleFileIfChanged(k, entry)) pulledFiles += 1;
      })
    );
  }
  const mergedNames = [...new Set([...(remote?.modNames || []), ...local.modNames])].filter((n) => !shippedMods.has(n)).sort();
  const mergedHash = computeModsTreeHash(mergedFiles);
  const changedRemote = !remote || (remote.hash || computeModsTreeHash(remote.files)) !== mergedHash;

  if (changedRemote) {
    const encoded = encodeGzipPayload({ updatedAt: Date.now(), modNames: mergedNames, hash: mergedHash, files: mergedFiles });
    await davPutText(cfg, "mods.bundle.gz.txt", encoded, "text/plain; charset=utf-8");
  }
  return {
    log: `mods/: 共 ${mergedNames.length} 个插件（拉取 ${pulledFiles} 文件 / ${changedRemote ? "已压缩上传" : "云端已是最新"}）`,
    hash: mergedHash,
  };
}

// ---- 3. Keys ----

async function syncKeys(cfg, mode) {
  const localPath = `${homeDir()}/keys.json`;
  const hasLocal = await fs.exists(localPath);
  const localText = hasLocal ? await fs.readFile(localPath, "utf8") : null;

  if (mode === "push") {
    if (!localText) return "keys.json: 本地不存在，已跳过";
    await davPutText(cfg, "keys.json", localText);
    return "keys.json: 已上传";
  }

  const remoteText = await davGetText(cfg, "keys.json");
  if (mode === "pull") {
    if (!remoteText) return "keys.json: 云端不存在，已跳过";
    JSON.parse(remoteText);
    if (localText) await fs.writeFile(`${localPath}.bak`, localText);
    await fs.writeFile(localPath, remoteText);
    return "keys.json: 已拉取（已备份 keys.json.bak）";
  }

  if (!remoteText && localText) {
    await davPutText(cfg, "keys.json", localText);
    return "keys.json: 首次上传";
  }
  if (remoteText && !localText) {
    JSON.parse(remoteText);
    await fs.writeFile(localPath, remoteText);
    return "keys.json: 已从云端初始化";
  }
  if (remoteText && localText) {
    const loc = JSON.parse(localText);
    const rem = JSON.parse(remoteText);
    const merged = {
      ...rem,
      ...loc,
      global: { ...(rem.global || {}), ...(loc.global || {}) },
      terminal: { ...(rem.terminal || {}), ...(loc.terminal || {}) },
    };
    const mergedStr = JSON.stringify(merged, null, 2);
    if (mergedStr !== JSON.stringify(loc, null, 2)) {
      await fs.writeFile(`${localPath}.bak`, localText);
      await fs.writeFile(localPath, mergedStr);
    }
    if (mergedStr !== JSON.stringify(rem, null, 2)) {
      await davPutText(cfg, "keys.json", mergedStr);
    }
    return "keys.json: 已双向合并";
  }
  return "keys.json: 无变化";
}

// ---- 4. Settings + Portable UI Preferences (shared.json) ----

function stripLocalSettings(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!LOCAL_ONLY_SETTINGS.has(k)) out[k] = v;
  }
  return out;
}

function pickPortableShared(obj) {
  const out = {};
  for (const k of PORTABLE_SHARED_KEYS) {
    if (obj && obj[k] !== undefined) out[k] = obj[k];
  }
  return out;
}

async function syncSettings(cfg, mode) {
  const localPath = `${homeDir()}/settings.json`;
  const sharedPath = `${homeDir()}/shared.json`;
  const localObj = (await readJsonSafe(localPath, {})) || {};
  const sharedObj = (await readJsonSafe(sharedPath, {})) || {};
  const portableLocal = stripLocalSettings(localObj);
  const portableShared = pickPortableShared(sharedObj);

  if (mode === "push") {
    await Promise.all([
      davPutText(cfg, "settings.portable.json", JSON.stringify(portableLocal, null, 2)),
      davPutText(cfg, "shared.portable.json", JSON.stringify(portableShared, null, 2)),
    ]);
    return "settings & 偏好: 已上传（已剥离本机 core/wsl）";
  }

  const [remoteSetText, remoteSharedText] = await Promise.all([
    davGetText(cfg, "settings.portable.json"),
    davGetText(cfg, "shared.portable.json"),
  ]);

  if (!remoteSetText) {
    if (mode === "pull") return "settings & 偏好: 云端不存在，已跳过";
    await davPutText(cfg, "settings.portable.json", JSON.stringify(portableLocal, null, 2));
    await davPutText(cfg, "shared.portable.json", JSON.stringify(portableShared, null, 2));
    return "settings & 偏好: 首次上传";
  }

  const remoteObj = stripLocalSettings(JSON.parse(remoteSetText));
  const remoteShared = remoteSharedText ? pickPortableShared(JSON.parse(remoteSharedText)) : {};

  if (mode === "pull") {
    const next = { ...remoteObj };
    for (const k of LOCAL_ONLY_SETTINGS) {
      if (localObj[k] !== undefined) next[k] = localObj[k];
    }
    await fs.writeFile(`${localPath}.bak`, JSON.stringify(localObj, null, 2));
    await fs.writeFile(localPath, JSON.stringify(next, null, 2));
    if (Object.keys(remoteShared).length > 0) {
      await fs.writeFile(sharedPath, JSON.stringify({ ...sharedObj, ...remoteShared }));
    }
    return "settings & 偏好: 已拉取并保留本机 core/wsl";
  }

  const next = { ...remoteObj, ...portableLocal };
  for (const k of LOCAL_ONLY_SETTINGS) {
    if (localObj[k] !== undefined) next[k] = localObj[k];
  }
  if (JSON.stringify(next) !== JSON.stringify(localObj)) {
    await fs.writeFile(`${localPath}.bak`, JSON.stringify(localObj, null, 2));
    await fs.writeFile(localPath, JSON.stringify(next, null, 2));
  }
  const nextPortable = stripLocalSettings(next);
  if (JSON.stringify(nextPortable) !== JSON.stringify(remoteObj)) {
    await davPutText(cfg, "settings.portable.json", JSON.stringify(nextPortable, null, 2));
  }
  const nextShared = { ...remoteShared, ...portableShared };
  if (JSON.stringify(nextShared) !== JSON.stringify(remoteShared)) {
    await davPutText(cfg, "shared.portable.json", JSON.stringify(nextShared, null, 2));
  }
  return "settings & 偏好: 已同步通用项（保留本机 core）";
}

// ---- 5. Custom Layouts & Custom Themes ----

async function syncJsonFolder(cfg, mode, folderName, shippedSet) {
  const dir = `${homeDir()}/${folderName}`;
  await fs.mkdir(dir, { recursive: true });
  const localNames = (await fs.readdir(dir)).filter((n) => n.endsWith(".json") && !shippedSet.has(n));

  if (mode === "push") {
    if (!localNames.length) return `${folderName}: 无自定义项`;
    const hashes = {};
    await Promise.all(
      localNames.map(async (name) => {
        const txt = await fs.readFile(`${dir}/${name}`, "utf8");
        hashes[name] = sha256Hex(txt);
        await davPutText(cfg, `${folderName}/${name}`, txt);
      })
    );
    await davPutText(cfg, `${folderName}/index.json`, JSON.stringify({ files: localNames.sort(), hashes }, null, 2));
    return `${folderName}: 已上传 ${localNames.join(", ")}`;
  }

  const remoteIdxTxt = await davGetText(cfg, `${folderName}/index.json`);
  let remoteNames = [];
  let remoteHashes = {};
  if (remoteIdxTxt) {
    try {
      const p = JSON.parse(remoteIdxTxt);
      if (Array.isArray(p)) {
        remoteNames = p.filter((n) => typeof n === "string" && n.endsWith(".json") && !shippedSet.has(n));
      } else if (p && typeof p === "object") {
        remoteNames = (Array.isArray(p.files) ? p.files : []).filter((n) => typeof n === "string" && n.endsWith(".json") && !shippedSet.has(n));
        if (p.hashes && typeof p.hashes === "object") remoteHashes = p.hashes;
      }
    } catch {}
  }

  if (mode === "pull") {
    if (!remoteNames.length) return `${folderName}: 云端无自定义项`;
    const pulled = [];
    await Promise.all(
      remoteNames.map(async (name) => {
        const txt = await davGetText(cfg, `${folderName}/${name}`);
        if (txt) {
          JSON.parse(txt);
          await fs.writeFile(`${dir}/${name}`, txt);
          pulled.push(name);
        }
      })
    );
    return `${folderName}: 已拉取 ${pulled.join(", ") || "0 个"}`;
  }

  const allSet = new Set([...localNames, ...remoteNames]);
  const nextHashes = { ...remoteHashes };
  const synced = [];
  let indexChanged = false;
  await Promise.all([
    ...localNames.map(async (name) => {
      const txt = await fs.readFile(`${dir}/${name}`, "utf8");
      const h = sha256Hex(txt);
      if (remoteHashes[name] !== h) {
        await davPutText(cfg, `${folderName}/${name}`, txt);
        nextHashes[name] = h;
        indexChanged = true;
        synced.push(`↑${name}`);
      }
    }),
    ...remoteNames
      .filter((name) => !localNames.includes(name))
      .map(async (name) => {
        const txt = await davGetText(cfg, `${folderName}/${name}`);
        if (txt) {
          JSON.parse(txt);
          await fs.writeFile(`${dir}/${name}`, txt);
          nextHashes[name] = sha256Hex(txt);
          synced.push(`↓${name}`);
        }
      }),
  ]);
  if (allSet.size > 0 && (indexChanged || !remoteIdxTxt)) {
    await davPutText(cfg, `${folderName}/index.json`, JSON.stringify({ files: [...allSet].sort(), hashes: nextHashes }, null, 2));
  }
  return `${folderName}: ${synced.length ? synced.join(" ") : "已是最新"}`;
}

export async function runWebDavSync(cfg, mode = "both") {
  const t0 = Date.now();
  const { shippedMods, shippedLayouts } = await loadShippedSets();

  // Fetch tiny manifest.json IN PARALLEL with all other sync groups so unchanged mods bundle skips with 0 transfer and 0 extra RTT!
  const manifestPromise =
    mode === "both"
      ? davGetText(cfg, "manifest.json")
          .then((t) => (t ? JSON.parse(t) : null))
          .catch(() => null)
      : Promise.resolve(null);

  const tasks = [];
  let modsHash = "";
  if (cfg.syncMemos) tasks.push(syncMemosOnly(cfg, mode));
  if (cfg.syncMods) {
    tasks.push(
      syncMods(cfg, mode, shippedMods, manifestPromise).then((res) => {
        modsHash = res.hash || modsHash;
        return res.log;
      })
    );
  }
  if (cfg.syncLayouts) {
    tasks.push(syncJsonFolder(cfg, mode, "layouts", shippedLayouts));
    tasks.push(syncJsonFolder(cfg, mode, "themes", SHIPPED_THEMES));
  }
  if (cfg.syncKeys) tasks.push(syncKeys(cfg, mode));
  if (cfg.syncSettings) tasks.push(syncSettings(cfg, mode));

  const [logs, remoteManifest] = await Promise.all([Promise.all(tasks), manifestPromise]);
  if (!modsHash && remoteManifest?.modsHash) modsHash = remoteManifest.modsHash;
  const elapsedMs = Date.now() - t0;

  const manifest = {
    updatedAt: Date.now(),
    platform: window()?.platform || "unknown",
    mode,
    elapsedMs,
    modsHash,
    logs,
  };
  try {
    await davPutText(cfg, "manifest.json", JSON.stringify(manifest, null, 2));
  } catch {}

  const updated = await saveWebDavConfig({
    ...cfg,
    preferCurl: getPreferCurl(cfg),
    lastSyncAt: Date.now(),
    lastStatus: `${mode === "push" ? "上传" : mode === "pull" ? "拉取" : "双向同步"}成功 (${(elapsedMs / 1000).toFixed(1)}s)`,
  });
  return { config: updated, logs };
}
