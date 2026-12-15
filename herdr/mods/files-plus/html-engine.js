import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { appHome, exec, settings, window } from "herdr";

export const CACHE_REL = "mods/html-viewer/.cache";
const MAX_CACHE_ENTRIES = 40;
const MAX_HTML_BYTES = 30 * 1024 * 1024;
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const SINGLE_SHOT_BYTES = 5 * 1024 * 1024; // ~6.67 MiB base64, safely under Herdr exec's 8 MiB stdout cap
const CHUNK_MB = 4;
const MAX_ASSETS = 16;

let indexQueue = Promise.resolve();

export function isHtmlPath(p) {
  return /\.html?$/i.test(String(p || "").trim().replace(/[?#].*$/, ""));
}

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

export function cacheDirAbs() {
  return `${appHome().replace(/\\/g, "/")}/${CACHE_REL}`;
}

function shortHash(str) {
  return createHash("sha256").update(str).digest("hex").slice(0, 16);
}

function isLocalWindows(on) {
  return !on && window()?.platform === "windows" && !settings()?.wsl;
}

function baseName(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  return s.split(/[\\/]/).pop() || "page.html";
}

function parentDir(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx > 0 ? s.slice(0, idx) : "";
}

function safeFileName(name) {
  const base = String(name || "page.html").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  if (!/\.html?$/i.test(base)) return `${base || "page"}.html`;
  return base;
}

export function extractSuffix(raw) {
  const m = String(raw || "").match(/([?#].*)$/);
  return m ? m[1] : "";
}

export function resolveHtmlPath(raw, cwd) {
  if (!raw) return null;
  let cleaned = String(raw).trim().replace(/[?#].*$/, "");
  if (/^file:\/\//i.test(cleaned)) {
    let rest = cleaned.replace(/^file:\/\//i, "");
    if (!rest.startsWith("/")) {
      const slash = rest.indexOf("/");
      if (slash < 0) return null;
      rest = rest.slice(slash);
    }
    try { rest = decodeURIComponent(rest); } catch {}
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    return rest;
  }
  if (/^sandbox:/i.test(cleaned)) {
    let rest = cleaned.replace(/^sandbox:/i, "");
    if (/^\/\/localhost\//i.test(rest)) {
      rest = rest.slice("//localhost".length);
    } else if (rest.startsWith("///")) {
      rest = rest.slice(2);
    } else if (rest.startsWith("//")) {
      rest = rest.slice(1);
    }
    try { rest = decodeURIComponent(rest); } catch {}
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    cleaned = rest;
  }
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith("/")) return cleaned;
  if (!cwd) return cleaned;
  const base = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd.slice(0, -1) : cwd;
  return `${base}/${cleaned.replace(/^\.[\\/]/, "")}`;
}

export function toFileUrl(localPath, suffix = "") {
  const norm = String(localPath || "").replace(/\\/g, "/");
  const encoded = norm
    .split("/")
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join("/");
  const prefix = /^[A-Za-z]:\//.test(norm) ? "file:///" : "file://";
  return `${prefix}${encoded}${suffix || ""}`;
}

export async function launchInBrowser(localPath, { suffix = "", cx = null } = {}) {
  const fileUrl = toFileUrl(localPath, suffix);
  if (cx && typeof cx.open_url === "function") {
    try {
      cx.open_url(fileUrl);
      return { ok: true, url: fileUrl };
    } catch {}
  }
  const plat = window()?.platform;
  if (plat === "windows") {
    // Use `cmd /c start "" <fileUrl>` so Windows opens via MSEdgeHTM / default browser cleanly.
    const r = await exec("cmd", ["/c", "start", "", fileUrl], { timeout: 10000 });
    if (r.code !== 0) throw new Error(r.stderr || "无法调用系统默认浏览器打开 HTML");
    return { ok: true, url: fileUrl };
  }
  if (plat === "macos") {
    const r = await exec("open", [fileUrl], { timeout: 10000 });
    if (r.code !== 0) throw new Error(r.stderr || "无法打开 HTML");
    return { ok: true, url: fileUrl };
  }
  const r = await exec("xdg-open", [fileUrl], { timeout: 10000 });
  if (r.code !== 0) throw new Error(r.stderr || "无法打开 HTML");
  return { ok: true, url: fileUrl };
}

async function rmDirSafe(dir) {
  try {
    const ents = await fs.readdir(dir, { withFileTypes: true });
    for (const e of ents) {
      const full = `${dir}/${e.name}`;
      if (e.isDirectory()) await rmDirSafe(full);
      else await fs.unlink(full).catch(() => {});
    }
    await fs.rmdir(dir).catch(() => {});
  } catch {}
}

function recordCacheDir(key, meta) {
  indexQueue = indexQueue.then(async () => {
    try {
      await fs.mkdir(cacheDirAbs(), { recursive: true });
      const idxPath = `${cacheDirAbs()}/.index.json`;
      let list = [];
      try {
        if (await fs.exists(idxPath)) {
          const parsed = JSON.parse(await fs.readFile(idxPath, "utf8"));
          if (Array.isArray(parsed)) list = parsed;
        }
      } catch {}
      list = list.filter((it) => it && it.key !== key);
      list.push({ key, at: Date.now(), ...meta });
      if (list.length > MAX_CACHE_ENTRIES) {
        list.sort((a, b) => a.at - b.at);
        const drop = list.slice(0, list.length - MAX_CACHE_ENTRIES);
        list = list.slice(list.length - MAX_CACHE_ENTRIES);
        for (const it of drop) {
          await rmDirSafe(`${cacheDirAbs()}/${it.key}`);
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(list));
    } catch {}
  });
  return indexQueue;
}

export async function readRecentHtmlCache() {
  try {
    const idxPath = `${cacheDirAbs()}/.index.json`;
    if (!(await fs.exists(idxPath))) return [];
    const parsed = JSON.parse(await fs.readFile(idxPath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.slice().sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 20);
  } catch {
    return [];
  }
}

async function statRemoteHtml(cleanPath, on) {
  // Pure POSIX sh with zero backslashes (immune to cross-platform escaping differences).
  const script =
    'p="$1"; [ -f "$p" ] || exit 2; st=$(stat -c "%Y %s" "$p" 2>/dev/null || stat -f "%m %z" "$p" 2>/dev/null || echo "0 0"); set -- $st; m=${1:-0}; s=${2:-0}; if [ "$s" -gt ' +
    MAX_HTML_BYTES +
    ' ]; then echo "BIG|$s"; exit 3; fi; echo "$m|$s"';
  const r = await exec("sh", ["-c", script, "_", cleanPath], { on, timeout: 12000 });
  if (r.code === 2) throw new Error(`找不到 HTML 文件: ${cleanPath}`);
  if (r.code === 3) {
    const sz = Number((r.stdout || "").split("|")[1] || 0);
    throw new Error(`HTML 文件大小 ${(sz / 1048576).toFixed(1)} MB，超过 30 MB 限制`);
  }
  if (r.code !== 0) throw new Error(r.stderr || `读取远端 HTML 失败 (exit ${r.code})`);
  const line = (r.stdout || "").trim().split(/\r?\n/).pop() || "";
  const [m, s] = line.split("|");
  return { mtime: Number(m || 0), size: Number(s || 0) };
}

async function fetchRemoteBytes(cleanPath, on, maxBytes = MAX_HTML_BYTES, knownSize = -1) {
  // Avoid Herdr/LLRT's broken `zlib.gunzipSync` ("IO Error: unexpected end of file"):
  // transfer raw base64 directly (single-shot <= 5 MiB, chunked 4 MiB slices for larger files).
  let fileSize = knownSize;
  if (fileSize < 0) {
    const statScript =
      'p="$1"; [ -f "$p" ] || exit 2; s=$(stat -c "%s" "$p" 2>/dev/null || stat -f "%z" "$p" 2>/dev/null || echo 0); [ "$s" -le ' +
      maxBytes +
      ' ] || exit 3; echo "$s"';
    const sr = await exec("sh", ["-c", statScript, "_", cleanPath], { on, timeout: 12000 });
    if (sr.code === 2) throw new Error(`找不到文件: ${cleanPath}`);
    if (sr.code === 3) throw new Error(`文件超过大小限制: ${cleanPath}`);
    if (sr.code !== 0) throw new Error(sr.stderr || `读取远端文件失败 (exit ${sr.code})`);
    fileSize = Number((sr.stdout || "").trim().split(/\r?\n/).pop() || 0);
  }
  if (fileSize > maxBytes) throw new Error(`文件超过大小限制: ${cleanPath}`);
  if (fileSize === 0) return Buffer.alloc(0);

  if (fileSize <= SINGLE_SHOT_BYTES) {
    const script = 'p="$1"; [ -f "$p" ] || exit 2; base64 -w 0 "$p" 2>/dev/null || base64 "$p"';
    const r = await exec("sh", ["-c", script, "_", cleanPath], { on, timeout: 35000 });
    if (r.code === 2) throw new Error(`找不到文件: ${cleanPath}`);
    if (r.code !== 0) throw new Error(r.stderr || `拉取远端文件失败 (exit ${r.code})`);
    const b64 = (r.stdout || "").replace(/\s+/g, "");
    if (!b64) throw new Error("远端返回内容为空");
    return Buffer.from(b64, "base64");
  }

  // Large file (5 MiB .. 30 MiB): pull in 4 MiB chunks so each exec stays well below 8 MiB stdout cap.
  const chunkBytes = CHUNK_MB * 1024 * 1024;
  const totalChunks = Math.ceil(fileSize / chunkBytes);
  const parts = [];
  const chunkScript =
    'dd if="$1" bs=1048576 skip="$2" count="$3" 2>/dev/null | (base64 -w 0 2>/dev/null || base64)';
  for (let i = 0; i < totalChunks; i++) {
    const r = await exec("sh", ["-c", chunkScript, "_", cleanPath, String(i * CHUNK_MB), String(CHUNK_MB)], {
      on,
      timeout: 35000,
    });
    if (r.code !== 0) throw new Error(r.stderr || `分段拉取远端文件失败 (${i + 1}/${totalChunks})`);
    const b64 = (r.stdout || "").replace(/\s+/g, "");
    if (b64) parts.push(Buffer.from(b64, "base64"));
  }
  return Buffer.concat(parts);
}

function collectRelativeAssets(htmlText) {
  if (!htmlText || htmlText.length > 4 * 1024 * 1024) return [];
  const re = /\b(?:src|href)\s*=\s*["']([^"'?#]+)["']/gi;
  const seen = new Set();
  const out = [];
  let m;
  while ((m = re.exec(htmlText)) !== null && out.length < MAX_ASSETS) {
    const raw = m[1].trim();
    if (!raw || /^(?:https?:|data:|mailto:|javascript:|blob:|file:|sandbox:|\/\/|#|\/)/i.test(raw)) continue;
    const cleaned = raw.replace(/^\.\//, "");
    if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) continue;
    if (!/\.(png|jpe?g|gif|webp|svg|css|js|json|csv|ico)$/i.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

async function fetchRelativeAssets(htmlBytes, remoteHtmlPath, on, cacheEntryDir) {
  const remoteDir = parentDir(remoteHtmlPath);
  if (!remoteDir) return;
  let text = "";
  try {
    text = Buffer.from(htmlBytes).toString("utf8");
  } catch {
    return;
  }
  const assets = collectRelativeAssets(text);
  if (!assets.length) return;
  let idx = 0;
  const workers = Math.min(4, assets.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (idx < assets.length) {
        const rel = assets[idx++];
        try {
          const buf = await fetchRemoteBytes(`${remoteDir}/${rel}`, on, MAX_ASSET_BYTES);
          const dst = `${cacheEntryDir}/${rel}`;
          const dstParent = parentDir(dst);
          if (dstParent) await fs.mkdir(dstParent, { recursive: true });
          await fs.writeFile(dst, buf);
        } catch {
          // Best-effort for optional relative assets
        }
      }
    })
  );
}

export async function prepareAndOpenHtml(path, on, { force = false, suffix = "", cx = null } = {}) {
  const cleanPath = String(path || "").trim();
  if (!cleanPath) throw new Error("HTML 路径为空");

  if (!on) {
    // Local file: verify exists and launch directly in default browser
    const localAbs = isLocalWindows(on) ? cleanPath.replace(/\//g, "\\") : cleanPath;
    if (!(await fs.exists(localAbs))) {
      throw new Error(`找不到本地 HTML 文件: ${cleanPath}`);
    }
    const launched = await launchInBrowser(localAbs, { suffix, cx });
    return { localPath: localAbs, cached: true, url: launched.url, size: 0 };
  }

  const { mtime, size } = await statRemoteHtml(cleanPath, on);
  const key = shortHash(`${on}|${cleanPath}|${mtime}|${size}`);
  const entryDir = `${cacheDirAbs()}/${key}`;
  const localHtml = `${entryDir}/${safeFileName(baseName(cleanPath))}`;

  let cached = false;
  if (!force && (await fs.exists(localHtml))) {
    cached = true;
  } else {
    const bytes = await fetchRemoteBytes(cleanPath, on, MAX_HTML_BYTES, size);
    await fs.mkdir(entryDir, { recursive: true });
    await fs.writeFile(localHtml, bytes);
    await fetchRelativeAssets(bytes, cleanPath, on, entryDir);
  }

  recordCacheDir(key, {
    path: cleanPath,
    on,
    name: baseName(cleanPath),
    size,
    localPath: localHtml,
  });

  const launched = await launchInBrowser(localHtml, { suffix, cx });
  return { localPath: localHtml, cached, url: launched.url, size };
}

export async function findHtmlsInFolder(cwd, on) {
  if (!cwd) return [];
  if (isLocalWindows(on)) {
    const q = "'" + String(cwd).replace(/'/g, "''") + "'";
    const r = await exec(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-ChildItem -LiteralPath ${q} -Recurse -Depth 4 -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\\.html?$' -and $_.FullName -notmatch '\\\\(\\.git|node_modules|\\.cache)\\\\' } | Select-Object -First 120 -ExpandProperty FullName`,
      ],
      { timeout: 12000 }
    );
    if (r.code !== 0) return [];
    return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  const script =
    'find "$1" -maxdepth 4 \\( -name .git -o -name node_modules -o -name .cache \\) -prune -o -type f \\( -iname "*.html" -o -iname "*.htm" \\) -print 2>/dev/null | head -n 120';
  const r = await exec("sh", ["-c", script, "_", cwd], { on, timeout: 12000 });
  if (r.code !== 0) return [];
  return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
