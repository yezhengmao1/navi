import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { appHome, exec, settings, window } from "herdr";

export const CACHE_REL = "mods/image-viewer/.cache";
const MAX_CACHE_ENTRIES = 80;
const MAX_BYTES = Math.round(5.5 * 1024 * 1024);

const dimsCache = new Map();
const statCache = new Map();
const STAT_TTL_MS = 2000;
let indexLoaded = false;
let indexQueue = Promise.resolve();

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

function psSingleQuote(s) {
  return `'${String(s).replace(/['‘’‚‛]/g, "$&$&")}'`;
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
    const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const tri = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(tri >> 18) & 63] + B64_CHARS[(tri >> 12) & 63] + (i + 1 < bytes.length ? B64_CHARS[(tri >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64_CHARS[tri & 63] : "=");
  }
  return out;
}

async function runPowerShellScript(script, timeout = 25000) {
  return exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", utf16leToBase64(script)], { timeout });
}

function isLocalWindows(on) {
  return !on && window()?.platform === "windows" && !settings()?.wsl;
}

export function pngSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = ((buf[16] << 24) | (buf[17] << 16) | (buf[18] << 8) | buf[19]) >>> 0;
  const height = ((buf[20] << 24) | (buf[21] << 16) | (buf[22] << 8) | buf[23]) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

export function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = (buf[i + 2] << 8) | buf[i + 3];
    if (len < 2 || i + 2 + len > buf.length) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      const height = (buf[i + 5] << 8) | buf[i + 6];
      const width = (buf[i + 7] << 8) | buf[i + 8];
      if (width > 0 && height > 0) return { width, height };
      break;
    }
    i += 2 + len;
  }
  return null;
}

export function gifSize(buf) {
  if (!buf || buf.length < 10) return null;
  const hdr = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  if (hdr !== "GIF8") return null;
  const width = buf[6] | (buf[7] << 8);
  const height = buf[8] | (buf[9] << 8);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function webpSize(buf) {
  if (!buf || buf.length < 30) return null;
  const riff = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  const webp = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]);
  if (riff !== "RIFF" || webp !== "WEBP") return null;
  const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (chunk === "VP8X" && buf.length >= 30) {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width: w, height: h };
  }
  if (chunk === "VP8 " && buf.length >= 30) {
    const w = (buf[26] | (buf[27] << 8)) & 0x3fff;
    const h = (buf[28] | (buf[29] << 8)) & 0x3fff;
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (chunk === "VP8L" && buf.length >= 25) {
    const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
    const bits = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    return { width: w, height: h };
  }
  return null;
}

export function svgSize(buf) {
  if (!buf || !buf.length) return null;
  const txt = Buffer.from(buf).toString("utf8").slice(0, 4096);
  const tag = /<svg\b([^>]*)>/i.exec(txt)?.[1] || "";
  if (!tag) return null;
  const vb = /viewBox\s*=\s*["']\s*[-+0-9.]+\s+[-+0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i.exec(tag);
  const wm = /\bwidth\s*=\s*["']\s*([0-9.]+)/i.exec(tag);
  const hm = /\bheight\s*=\s*["']\s*([0-9.]+)/i.exec(tag);
  const w = Number(wm?.[1] || vb?.[1] || 0);
  const h = Number(hm?.[1] || vb?.[2] || 0);
  return w > 0 && h > 0 ? { width: Math.round(w), height: Math.round(h) } : null;
}

export function detectImageSize(buf, ext) {
  if (ext === "svg") return svgSize(buf);
  return pngSize(buf) || jpegSize(buf) || gifSize(buf) || webpSize(buf);
}

async function ensureCacheDir() {
  await fs.mkdir(cacheDirAbs(), { recursive: true });
}

async function hydrateDimsIndex() {
  if (indexLoaded) return;
  indexLoaded = true;
  try {
    const idxPath = `${cacheDirAbs()}/.index.json`;
    if (!(await fs.exists(idxPath))) return;
    const parsed = JSON.parse(await fs.readFile(idxPath, "utf8"));
    if (Array.isArray(parsed)) {
      for (const it of parsed) {
        if (it?.name && it.width > 0 && it.height > 0) {
          dimsCache.set(it.name, { width: it.width, height: it.height });
        }
      }
    }
  } catch {}
}

function recordCacheEntry(name, dims = null) {
  indexQueue = indexQueue.then(async () => {
    try {
      await ensureCacheDir();
      const idxPath = `${cacheDirAbs()}/.index.json`;
      let list = [];
      try {
        if (await fs.exists(idxPath)) {
          const parsed = JSON.parse(await fs.readFile(idxPath, "utf8"));
          if (Array.isArray(parsed)) list = parsed;
        }
      } catch {}
      list = list.filter((it) => it && it.name && it.name !== name);
      list.push({ name, at: Date.now(), width: dims?.width ?? null, height: dims?.height ?? null });
      if (list.length > MAX_CACHE_ENTRIES) {
        list.sort((a, b) => a.at - b.at);
        const dropCount = list.length - MAX_CACHE_ENTRIES;
        const drop = list.slice(0, dropCount);
        list = list.slice(dropCount);
        for (const it of drop) {
          const abs = `${cacheDirAbs()}/${it.name}`;
          try {
            if (await fs.exists(abs)) await fs.unlink(abs);
          } catch {}
          dimsCache.delete(it.name);
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(list));
    } catch {}
  });
  return indexQueue;
}

async function statImage(cleanPath, on) {
  if (isLocalWindows(on)) {
    const winPath = cleanPath.replace(/\//g, "\\");
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$p = ${psSingleQuote(winPath)}
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { exit 2 }
$fi = Get-Item -LiteralPath $p
if ($fi.Length -gt ${MAX_BYTES}) { Write-Output "BIG|$($fi.Length)"; exit 3 }
$mtime = [int64][DateTimeOffset]::new($fi.LastWriteTimeUtc).ToUnixTimeSeconds()
Write-Output "$mtime|$($fi.Length)"
`, 10000);
    if (r.code === 2) throw new Error(`找不到图片文件: ${cleanPath}`);
    if (r.code === 3) {
      const sz = Number((r.stdout || "").split("|")[1] || 0);
      throw new Error(`图片大小为 ${(sz / 1048576).toFixed(1)} MB，超过 5.5 MB 预览上限`);
    }
    if (r.code !== 0) throw new Error(r.stderr || "读取本地图片失败");
    const [m, s] = (r.stdout || "").trim().split("|");
    return { mtime: Number(m || 0), size: Number(s || 0) };
  }

  const r = await exec("sh", ["-c", `
p="$1"
[ -f "$p" ] || exit 2
st=$(stat -c '%Y %s' "$p" 2>/dev/null || stat -f '%m %z' "$p" 2>/dev/null || echo "0 0")
mtime=$(printf '%s' "$st" | awk '{print $1}')
size=$(printf '%s' "$st" | awk '{print $2}')
if [ "$size" -gt ${MAX_BYTES} ]; then
  printf 'BIG|%s\\n' "$size"
  exit 3
fi
printf '%s|%s\\n' "$mtime" "$size"
`, "img-stat", cleanPath], { on, timeout: 10000 });
  if (r.code === 2) throw new Error(`找不到图片文件: ${cleanPath}`);
  if (r.code === 3) {
    const sz = Number((r.stdout || "").split("|")[1] || 0);
    throw new Error(`图片大小为 ${(sz / 1048576).toFixed(1)} MB，超过 5.5 MB 预览上限`);
  }
  if (r.code !== 0) throw new Error(r.stderr || `读取远端图片失败 (exit ${r.code})`);
  const [m, s] = (r.stdout || "").trim().split("|");
  return { mtime: Number(m || 0), size: Number(s || 0) };
}

async function downloadImageBytes(cleanPath, on) {
  if (isLocalWindows(on)) {
    const winPath = cleanPath.replace(/\//g, "\\");
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$p = ${psSingleQuote(winPath)}
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { exit 2 }
Write-Output ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes($p)))
`, 25000);
    if (r.code !== 0) throw new Error(r.stderr || "读取本地图片内容失败");
    return Buffer.from((r.stdout || "").trim(), "base64");
  }
  const r = await exec("sh", ["-c", '(base64 -w 0 "$1" 2>/dev/null || base64 "$1" | tr -d "\\n")', "img-dl", cleanPath], { on, timeout: 25000 });
  if (r.code !== 0) throw new Error(r.stderr || `下载远端图片失败 (exit ${r.code})`);
  return Buffer.from((r.stdout || "").trim(), "base64");
}

export async function loadImageAsset(path, on = null, force = false) {
  if (!path) throw new Error("未指定图片路径");
  const cleanPath = String(path).trim();
  const extMatch = /\.([A-Za-z0-9]+)(?:[?#].*)?$/.exec(cleanPath);
  const ext = (extMatch?.[1] || "png").toLowerCase();
  await ensureCacheDir();
  await hydrateDimsIndex();

  const statKey = `${on ?? "local"}|${cleanPath}`;
  let mtime, size;
  const cachedStat = !force ? statCache.get(statKey) : null;
  if (cachedStat && Date.now() - cachedStat.at < STAT_TTL_MS) {
    mtime = cachedStat.mtime;
    size = cachedStat.size;
  } else {
    ({ mtime, size } = await statImage(cleanPath, on));
    statCache.set(statKey, { at: Date.now(), mtime, size });
  }
  const filename = `img-${shortHash(`${on ?? "local"}|${cleanPath}|${mtime}|${size}`)}.${ext}`;
  const absPath = `${cacheDirAbs()}/${filename}`;

  if (!force && (await fs.exists(absPath))) {
    let dims = dimsCache.get(filename) ?? null;
    if (!dims) {
      try {
        const buf = await fs.readFile(absPath);
        dims = detectImageSize(buf, ext);
        if (dims) {
          dimsCache.set(filename, dims);
          recordCacheEntry(filename, dims);
        }
      } catch {}
    }
    return {
      src: `${CACHE_REL}/${filename}`,
      width: dims?.width ?? null,
      height: dims?.height ?? null,
      size,
      mtime,
      ext,
    };
  }

  const buf = await downloadImageBytes(cleanPath, on);
  if (!buf.length) throw new Error("图片数据为空");
  await fs.writeFile(absPath, buf);
  const dims = detectImageSize(buf, ext);
  if (dims) dimsCache.set(filename, dims);
  await recordCacheEntry(filename, dims);

  return {
    src: `${CACHE_REL}/${filename}`,
    width: dims?.width ?? null,
    height: dims?.height ?? null,
    size,
    mtime,
    ext,
  };
}

export async function findImagesInFolder(cwd, on = null) {
  if (!cwd) return [];
  if (isLocalWindows(on)) {
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = ${psSingleQuote(cwd.replace(/\//g, "\\"))}
if (-not (Test-Path -LiteralPath $root -PathType Container)) { Write-Output '[]'; exit 0 }
$list = @(Get-ChildItem -LiteralPath $root -Include *.png,*.jpg,*.jpeg,*.gif,*.webp,*.bmp,*.svg -File -Recurse -Depth 3 -ErrorAction SilentlyContinue |
  Where-Object { $_.FullName -notmatch '\\\\(\\.git|node_modules)\\\\' } |
  Select-Object -First 80 -ExpandProperty FullName)
$list | ConvertTo-Json -Compress
`, 12000);
    if (r.code !== 0) return [];
    try {
      const parsed = JSON.parse((r.stdout || "[]").trim());
      return Array.isArray(parsed) ? parsed : typeof parsed === "string" ? [parsed] : [];
    } catch { return []; }
  }
  const r = await exec("sh", ["-c", `
root="$1"
[ -d "$root" ] || exit 0
find "$root" -maxdepth 4 \\( -name .git -o -name node_modules \\) -prune -o -type f \\( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.gif' -o -iname '*.webp' -o -iname '*.bmp' -o -iname '*.svg' \\) -print 2>/dev/null | head -n 80
`, "find-imgs", cwd], { on, timeout: 12000 });
  if (r.code !== 0) return [];
  return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
}
