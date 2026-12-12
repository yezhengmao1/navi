import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { createHash } from "crypto";
import { appHome, exec, settings, window } from "herdr";

export const CACHE_REL = "mods/pdf-viewer/.cache";
const IMG_CACHE_REL = "mods/image-viewer/.cache";
const MAX_CACHE_ENTRIES = 80;
const MAX_DOWNLOAD_BYTES = Math.round(5.5 * 1024 * 1024);
const META_TTL_MS = 3000;
const MAX_CONCURRENT_RENDERS = 2;
const PDF_EXT_RE = /\.pdf$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

const SHARED_STATE = (globalThis[Symbol.for("herdr.pdfEngine.state.v2")] ??= {
  pngDims: new Map(),
  imgDims: new Map(),
  metaCache: new Map(),
  pdfIdxHydrated: false,
  imgIdxHydrated: false,
  activeRenders: 0,
  waiters: [],
});

let pdfIndexQueue = Promise.resolve();
let imgIndexQueue = Promise.resolve();

async function withRenderSlot(fn) {
  if (SHARED_STATE.activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise((resolve) => SHARED_STATE.waiters.push(resolve));
  }
  SHARED_STATE.activeRenders += 1;
  try {
    return await fn();
  } finally {
    SHARED_STATE.activeRenders -= 1;
    const next = SHARED_STATE.waiters.shift();
    if (next) next();
  }
}

export function isPdfPath(p) {
  return typeof p === "string" && PDF_EXT_RE.test(p.trim());
}

export function isImagePath(p) {
  return typeof p === "string" && IMAGE_EXT_RE.test(p.trim());
}

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

export function cacheDirAbs(rel = CACHE_REL) {
  return `${appHome().replace(/\\/g, "/")}/${rel}`;
}

function shortHash(str) {
  return createHash("sha256").update(str).digest("hex").slice(0, 16);
}

export function pngSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = ((buf[16] << 24) | (buf[17] << 16) | (buf[18] << 8) | buf[19]) >>> 0;
  const height = ((buf[20] << 24) | (buf[21] << 16) | (buf[22] << 8) | buf[23]) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function jpegSize(buf) {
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
      if (i + 9 < buf.length) {
        const height = (buf[i + 5] << 8) | buf[i + 6];
        const width = (buf[i + 7] << 8) | buf[i + 8];
        if (width > 0 && height > 0) return { width, height };
      }
      break;
    }
    i += 2 + len;
  }
  return null;
}

function gifSize(buf) {
  if (!buf || buf.length < 10) return null;
  if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== "GIF8") return null;
  const width = buf[6] | (buf[7] << 8);
  const height = buf[8] | (buf[9] << 8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function webpSize(buf) {
  if (!buf || buf.length < 30) return null;
  if (String.fromCharCode(buf[0], buf[1], buf[2], buf[3]) !== "RIFF" || String.fromCharCode(buf[8], buf[9], buf[10], buf[11]) !== "WEBP") return null;
  const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (chunk === "VP8X") {
    return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)) };
  }
  if (chunk === "VP8 ") {
    const w = (buf[26] | (buf[27] << 8)) & 0x3fff, h = (buf[28] | (buf[29] << 8)) & 0x3fff;
    return w > 0 && h > 0 ? { width: w, height: h } : null;
  }
  if (chunk === "VP8L") {
    const bits = buf[21] | (buf[22] << 8) | (buf[23] << 16) | (buf[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function svgSize(buf) {
  if (!buf || !buf.length) return null;
  const tag = /<svg\b([^>]*)>/i.exec(Buffer.from(buf).toString("utf8").slice(0, 4096))?.[1] || "";
  if (!tag) return null;
  const vb = /viewBox\s*=\s*["']\s*[-+0-9.]+\s+[-+0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i.exec(tag);
  const wm = /\bwidth\s*=\s*["']\s*([0-9.]+)/i.exec(tag);
  const hm = /\bheight\s*=\s*["']\s*([0-9.]+)/i.exec(tag);
  const w = Number(wm?.[1] || vb?.[1] || 0), h = Number(hm?.[1] || vb?.[2] || 0);
  return w > 0 && h > 0 ? { width: Math.round(w), height: Math.round(h) } : null;
}

function imageSize(buf, ext = "") {
  if (ext === "svg") return svgSize(buf);
  return pngSize(buf) || jpegSize(buf) || gifSize(buf) || webpSize(buf);
}

async function ensureCacheDir(rel = CACHE_REL) {
  await fs.mkdir(cacheDirAbs(rel), { recursive: true });
}

async function hydrateIndex(rel, map, flagKey) {
  if (SHARED_STATE[flagKey]) return;
  SHARED_STATE[flagKey] = true;
  try {
    const idxPath = `${cacheDirAbs(rel)}/.index.json`;
    if (!(await fs.exists(idxPath))) return;
    const parsed = JSON.parse(await fs.readFile(idxPath, "utf8"));
    if (Array.isArray(parsed)) {
      for (const it of parsed) {
        if (it?.name && it.width > 0 && it.height > 0) {
          map.set(it.name, { width: it.width, height: it.height });
        }
      }
    }
  } catch {}
}

function recordCacheEntry(name, dims = null, rel = CACHE_REL) {
  const isImg = rel === IMG_CACHE_REL;
  const map = isImg ? SHARED_STATE.imgDims : SHARED_STATE.pngDims;
  const task = async () => {
    try {
      await ensureCacheDir(rel);
      const dir = cacheDirAbs(rel);
      const idxPath = `${dir}/.index.json`;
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
          const abs = `${dir}/${it.name}`;
          try {
            if (await fs.exists(abs)) await fs.unlink(abs);
          } catch {}
          map.delete(it.name);
        }
      }
      await fs.writeFile(idxPath, JSON.stringify(list));
    } catch {}
  };
  if (isImg) {
    imgIndexQueue = imgIndexQueue.then(task);
    return imgIndexQueue;
  }
  pdfIndexQueue = pdfIndexQueue.then(task);
  return pdfIndexQueue;
}

function isLocalWindows(on) {
  return !on && window()?.platform === "windows" && !settings()?.wsl;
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

async function runPowerShellScript(script, timeout = 30000) {
  return exec("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", utf16leToBase64(script)], { timeout });
}

const WINRT_PREAMBLE = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]
function AwaitOp($op, $resultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
function AwaitAct($act) {
  $netTask = $asTaskAction.Invoke($null, @($act))
  $netTask.Wait(-1) | Out-Null
}
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]
`;

async function inspectLocalWinRt(localPath) {
  const winPath = localPath.replace(/\//g, "\\");
  const script = `
${WINRT_PREAMBLE}
$p = ${psSingleQuote(winPath)}
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
  Write-Output '{"error":"NOT_FOUND"}'
  exit 2
}
$fi = Get-Item -LiteralPath $p -ErrorAction Stop
$mtime = [int64][DateTimeOffset]::new($fi.LastWriteTimeUtc).ToUnixTimeSeconds()
$size = [int64]$fi.Length
$sf = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fi.FullName)) ([Windows.Storage.StorageFile])
$doc = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($sf)) ([Windows.Data.Pdf.PdfDocument])
$pages = [int]$doc.PageCount
$w = 595.0; $h = 842.0
if ($pages -gt 0) {
  $pg = $doc.GetPage(0)
  $w = [Math]::Round([double]$pg.Size.Width * 72.0 / 96.0, 2)
  $h = [Math]::Round([double]$pg.Size.Height * 72.0 / 96.0, 2)
  $pg.Dispose()
}
@{ mtime = $mtime; size = $size; pages = $pages; widthPt = $w; heightPt = $h; fullPath = $fi.FullName } | ConvertTo-Json -Compress
`;
  const r = await runPowerShellScript(script, 20000);
  if (r.code !== 0) {
    if ((r.stdout || "").includes("NOT_FOUND")) throw new Error(`找不到 PDF 文件: ${localPath}`);
    throw new Error(r.stderr || r.stdout || "无法读取本地 PDF");
  }
  const info = JSON.parse((r.stdout || "{}").trim());
  if (info.error === "NOT_FOUND") throw new Error(`找不到 PDF 文件: ${localPath}`);
  return {
    path: localPath,
    on: null,
    mtime: Number(info.mtime || 0),
    size: Number(info.size || 0),
    pages: Math.max(1, Number(info.pages || 1)),
    widthPt: Number(info.widthPt || 595),
    heightPt: Number(info.heightPt || 842),
    title: "",
    backend: "winrt",
    localPath: info.fullPath || winPath,
  };
}

async function renderLocalWinRt(localPath, outAbsPath, page, dpi) {
  const winPdf = localPath.replace(/\//g, "\\");
  const winOut = outAbsPath.replace(/\//g, "\\");
  const script = `
${WINRT_PREAMBLE}
$p = ${psSingleQuote(winPdf)}
$outPath = ${psSingleQuote(winOut)}
$pageIdx = ${Math.max(0, page - 1)}
$dpi = ${dpi}
$sf = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile])
$doc = AwaitOp ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($sf)) ([Windows.Data.Pdf.PdfDocument])
if ($pageIdx -ge $doc.PageCount) { $pageIdx = [int]$doc.PageCount - 1 }
$pg = $doc.GetPage([uint32]$pageIdx)
try {
  $destW = [uint32][Math]::Max(64, [Math]::Round(([double]$pg.Size.Width / 96.0) * $dpi))
  $opt = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
  $opt.DestinationWidth = $destW
  $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
  try {
    AwaitAct ($pg.RenderToStreamAsync($stream, $opt))
    $sz = [uint32]$stream.Size
    $stream.Seek(0)
    $dr = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0))
    $loaded = AwaitOp ($dr.LoadAsync($sz)) ([uint32])
    $bytes = New-Object byte[] $loaded
    $dr.ReadBytes($bytes)
    $dr.Dispose()
    [System.IO.File]::WriteAllBytes($outPath, $bytes)
  } finally { $stream.Dispose() }
} finally { $pg.Dispose() }
`;
  const r = await runPowerShellScript(script, 30000);
  if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Windows PDF 渲染失败");
}

export async function inspectPdf(path, on = null, force = false) {
  if (!path) throw new Error("未指定 PDF 路径");
  const mKey = `${on ?? "local"}|${path}`;
  if (!force) {
    const cached = SHARED_STATE.metaCache.get(mKey);
    if (cached && Date.now() - cached.at < META_TTL_MS) return cached.meta;
  }

  let meta;
  if (isLocalWindows(on)) {
    meta = await inspectLocalWinRt(path);
  } else {
    const script = `
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
p="$1"
if [ ! -f "$p" ]; then echo "ERR=NOT_FOUND"; exit 2; fi
st=$(stat -c '%Y %s' "$p" 2>/dev/null || stat -f '%m %z' "$p" 2>/dev/null || echo "0 0")
mtime=$(printf '%s' "$st" | awk '{print $1}')
size=$(printf '%s' "$st" | awk '{print $2}')
backend="none"
if command -v pdftoppm >/dev/null 2>&1; then backend="pdftoppm"
elif command -v mutool >/dev/null 2>&1; then backend="mutool"
elif command -v gs >/dev/null 2>&1; then backend="gs"
fi
pages=""; w_pt=""; h_pt=""; title=""
if command -v pdfinfo >/dev/null 2>&1; then
  info=$(pdfinfo "$p" 2>/dev/null)
  pages=$(printf '%s\n' "$info" | awk -F: '/^Pages:/ {gsub(/^[ \t]+/, "", $2); print $2; exit}')
  title=$(printf '%s\n' "$info" | awk -F: '/^Title:/ {sub(/^Title:[ \t]*/, ""); print; exit}')
  ps=$(printf '%s\n' "$info" | awk -F: '/^Page size:/ {sub(/^Page size:[ \t]*/, ""); print; exit}')
  w_pt=$(printf '%s' "$ps" | awk '{print $1}')
  h_pt=$(printf '%s' "$ps" | awk '{print $3}')
fi
if [ -z "$pages" ] && command -v mutool >/dev/null 2>&1; then
  pages=$(mutool info "$p" 2>/dev/null | awk -F: '/^Pages:/ {gsub(/^[ \t]+/, "", $2); print $2; exit}')
fi
if [ -z "$pages" ] && command -v gs >/dev/null 2>&1; then
  pages=$(gs -q -dNODISPLAY -dNOSAFER -c "($p) (r) file runpdfbegin pdfpagecount = quit" 2>/dev/null | tail -n 1 | tr -dc '0-9')
fi
printf 'MTIME=%s\nSIZE=%s\nBACKEND=%s\nPAGES=%s\nWIDTH_PT=%s\nHEIGHT_PT=%s\nTITLE=%s\n' \
  "$mtime" "$size" "$backend" "$pages" "$w_pt" "$h_pt" "$title"
`;
    const r = await exec("sh", ["-c", script, "pdf-inspect", path], { on, timeout: 15000 });
    if (r.code !== 0) {
      if ((r.stdout || "").includes("ERR=NOT_FOUND")) throw new Error(`找不到 PDF 文件: ${path}`);
      throw new Error(r.stderr || r.stdout || `无法检查 PDF (${path})`);
    }
    const kv = {};
    for (const line of (r.stdout || "").split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
    }
    const mtime = Number(kv.MTIME || 0);
    const size = Number(kv.SIZE || 0);
    const backend = kv.BACKEND || "none";
    if (backend === "none") {
      if (window()?.platform === "windows" && !settings()?.wsl && size > 0 && size <= MAX_DOWNLOAD_BYTES) {
        await ensureCacheDir(CACHE_REL);
        const docName = `doc-${shortHash(`${on ?? "local"}|${path}|${mtime}|${size}`)}.pdf`;
        const localCached = `${cacheDirAbs(CACHE_REL)}/${docName}`;
        if (!(await fs.exists(localCached))) {
          const dl = await exec("sh", ["-c", 'base64 "$1" | tr -d "\\n"', "pdf-dl", path], { on, timeout: 30000 });
          if (dl.code !== 0) throw new Error(dl.stderr || "下载远端 PDF 失败");
          const bytes = Buffer.from((dl.stdout || "").trim(), "base64");
          if (!bytes.length) throw new Error("下载的 PDF 内容为空");
          await fs.writeFile(localCached, bytes);
          await recordCacheEntry(docName, null, CACHE_REL);
        }
        const winMeta = await inspectLocalWinRt(localCached);
        meta = { ...winMeta, path, on, mtime, size, backend: "winrt-cached", localPath: localCached };
      } else {
        throw new Error("远端机器未安装 pdftoppm / mutool / gs，且文件超过 5.5 MB 缓存上限。请在远端安装 poppler-utils。");
      }
    } else {
      meta = {
        path,
        on,
        mtime,
        size,
        pages: Math.max(1, Number(kv.PAGES || 1) || 1),
        widthPt: Number(kv.WIDTH_PT || 595) || 595,
        heightPt: Number(kv.HEIGHT_PT || 842) || 842,
        title: (kv.TITLE || "").trim(),
        backend,
      };
    }
  }
  SHARED_STATE.metaCache.set(mKey, { at: Date.now(), meta });
  return meta;
}

export async function renderPdfPage(meta, page, dpi = 150, force = false) {
  if (!meta) throw new Error("PDF 元信息为空");
  const total = Math.max(1, meta.pages || 1);
  const clampedPage = Math.max(1, Math.min(total, Math.round(page)));
  const clampedDpi = Math.max(72, Math.min(240, Math.round(dpi)));
  const cacheKey = `${meta.on ?? "local"}|${meta.path}|${meta.mtime}|${meta.size}|${clampedPage}|${clampedDpi}`;
  const filename = `p-${shortHash(cacheKey)}.png`;
  const absPath = `${cacheDirAbs(CACHE_REL)}/${filename}`;
  const relPath = `${CACHE_REL}/${filename}`;

  await ensureCacheDir(CACHE_REL);
  await hydrateIndex(CACHE_REL, SHARED_STATE.pngDims, "pdfIdxHydrated");

  if (!force && (await fs.exists(absPath))) {
    let dims = SHARED_STATE.pngDims.get(filename);
    if (!dims) {
      try {
        const buf = await fs.readFile(absPath);
        dims = pngSize(buf);
        if (dims) {
          SHARED_STATE.pngDims.set(filename, dims);
          recordCacheEntry(filename, dims, CACHE_REL);
        }
      } catch {}
    }
    if (dims) return { src: relPath, width: dims.width, height: dims.height, page: clampedPage, dpi: clampedDpi };
  }

  return withRenderSlot(async () => {
    let dims = null;
    if (meta.backend === "winrt" || meta.backend === "winrt-cached") {
      await renderLocalWinRt(meta.localPath, absPath, clampedPage, clampedDpi);
      const buf = await fs.readFile(absPath);
      dims = pngSize(buf);
    } else {
      let cmdScript;
      if (meta.backend === "pdftoppm") {
        cmdScript = 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; pdftoppm -png -r "$2" -f "$3" -l "$3" "$1" | (base64 -w 0 2>/dev/null || base64 | tr -d "\\n")';
      } else if (meta.backend === "mutool") {
        cmdScript = 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; mutool draw -F png -r "$2" -o - "$1" "$3" | (base64 -w 0 2>/dev/null || base64 | tr -d "\\n")';
      } else if (meta.backend === "gs") {
        cmdScript = 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; gs -q -dNOPAUSE -dBATCH -sDEVICE=png16m -r"$2" -dFirstPage="$3" -dLastPage="$3" -sOutputFile=- "$1" | (base64 -w 0 2>/dev/null || base64 | tr -d "\\n")';
      } else {
        throw new Error(`未知 PDF 渲染后端: ${meta.backend}`);
      }
      const r = await exec("sh", ["-c", cmdScript, "pdf-render", meta.path, String(clampedDpi), String(clampedPage)], {
        on: meta.on,
        timeout: 30000,
      });
      if (r.code !== 0) throw new Error(r.stderr || `第 ${clampedPage} 页渲染失败 (exit ${r.code})`);
      const rawB64 = (r.stdout || "").trim();
      if (!rawB64) throw new Error(`第 ${clampedPage} 页输出为空`);
      const buf = Buffer.from(rawB64, "base64");
      dims = pngSize(buf);
      if (!dims) throw new Error(`第 ${clampedPage} 页生成的图像不是有效 PNG`);
      await fs.writeFile(absPath, buf);
    }
    if (!dims) dims = { width: Math.round((meta.widthPt || 595) * clampedDpi / 72), height: Math.round((meta.heightPt || 842) * clampedDpi / 72) };
    SHARED_STATE.pngDims.set(filename, dims);
    await recordCacheEntry(filename, dims, CACHE_REL);
    return { src: relPath, width: dims.width, height: dims.height, page: clampedPage, dpi: clampedDpi };
  });
}

// Single-RTT cold open for remote pdftoppm PDFs: inspects metadata AND renders startPage in one SSH call
export async function inspectAndRenderFirstPage(path, on = null, startPage = 1, dpi = 150, force = false) {
  const mKey = `${on ?? "local"}|${path}`;
  if (!force) {
    const cached = SHARED_STATE.metaCache.get(mKey);
    if (cached && Date.now() - cached.at < META_TTL_MS) {
      const rendered = await renderPdfPage(cached.meta, startPage, dpi, false);
      return { meta: cached.meta, firstPage: rendered };
    }
  }
  if (isLocalWindows(on)) {
    const meta = await inspectPdf(path, on, force);
    const firstPage = await renderPdfPage(meta, startPage, dpi, force);
    return { meta, firstPage };
  }
  const wantPage = Math.max(1, Math.round(startPage || 1));
  const wantDpi = Math.max(72, Math.min(240, Math.round(dpi || 150)));
  const script = `
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
p="$1"; dpi="$2"; pg="$3"
if [ ! -f "$p" ]; then echo "ERR=NOT_FOUND"; exit 2; fi
st=$(stat -c '%Y %s' "$p" 2>/dev/null || stat -f '%m %z' "$p" 2>/dev/null || echo "0 0")
mtime=$(printf '%s' "$st" | awk '{print $1}')
size=$(printf '%s' "$st" | awk '{print $2}')
backend="none"
if command -v pdftoppm >/dev/null 2>&1; then backend="pdftoppm"
elif command -v mutool >/dev/null 2>&1; then backend="mutool"
elif command -v gs >/dev/null 2>&1; then backend="gs"
fi
pages=""; w_pt=""; h_pt=""; title=""
if command -v pdfinfo >/dev/null 2>&1; then
  info=$(pdfinfo "$p" 2>/dev/null)
  pages=$(printf '%s\\n' "$info" | awk -F: '/^Pages:/ {gsub(/^[ \t]+/, "", $2); print $2; exit}')
  title=$(printf '%s\\n' "$info" | awk -F: '/^Title:/ {sub(/^Title:[ \t]*/, ""); print; exit}')
  ps=$(printf '%s\\n' "$info" | awk -F: '/^Page size:/ {sub(/^Page size:[ \t]*/, ""); print; exit}')
  w_pt=$(printf '%s' "$ps" | awk '{print $1}')
  h_pt=$(printf '%s' "$ps" | awk '{print $3}')
fi
[ -z "$pages" ] && pages=1
if [ "$pg" -gt "$pages" ] 2>/dev/null; then pg="$pages"; fi
printf 'MTIME=%s\\nSIZE=%s\\nBACKEND=%s\\nPAGES=%s\\nWIDTH_PT=%s\\nHEIGHT_PT=%s\\nTITLE=%s\\nPAGE=%s\\n' \
  "$mtime" "$size" "$backend" "$pages" "$w_pt" "$h_pt" "$title" "$pg"
if [ "$backend" = "pdftoppm" ]; then
  printf '__PNG_B64__\\n'
  pdftoppm -png -r "$dpi" -f "$pg" -l "$pg" "$p" | (base64 -w 0 2>/dev/null || base64 | tr -d '\\n')
fi
`;
  const r = await exec("sh", ["-c", script, "pdf-open", path, String(wantDpi), String(wantPage)], { on, timeout: 30000 });
  if (r.code !== 0) {
    if ((r.stdout || "").includes("ERR=NOT_FOUND")) throw new Error(`找不到 PDF 文件: ${path}`);
    const meta = await inspectPdf(path, on, force);
    const firstPage = await renderPdfPage(meta, wantPage, wantDpi, force);
    return { meta, firstPage };
  }
  const sep = "__PNG_B64__";
  const sepIdx = (r.stdout || "").indexOf(sep);
  const head = sepIdx >= 0 ? r.stdout.slice(0, sepIdx) : r.stdout || "";
  const pngB64 = sepIdx >= 0 ? r.stdout.slice(sepIdx + sep.length).trim() : "";
  const kv = {};
  for (const line of head.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const backend = kv.BACKEND || "none";
  if (backend !== "pdftoppm" || !pngB64) {
    const meta = await inspectPdf(path, on, force);
    const firstPage = await renderPdfPage(meta, wantPage, wantDpi, force);
    return { meta, firstPage };
  }
  const meta = {
    path,
    on,
    mtime: Number(kv.MTIME || 0),
    size: Number(kv.SIZE || 0),
    pages: Math.max(1, Number(kv.PAGES || 1) || 1),
    widthPt: Number(kv.WIDTH_PT || 595) || 595,
    heightPt: Number(kv.HEIGHT_PT || 842) || 842,
    title: (kv.TITLE || "").trim(),
    backend,
  };
  SHARED_STATE.metaCache.set(mKey, { at: Date.now(), meta });
  const actualPage = Math.max(1, Math.min(meta.pages, Number(kv.PAGE || wantPage) || 1));
  const buf = Buffer.from(pngB64, "base64");
  const dims = pngSize(buf);
  if (!dims) {
    const firstPage = await renderPdfPage(meta, actualPage, wantDpi, force);
    return { meta, firstPage };
  }
  const cacheKey = `${meta.on ?? "local"}|${meta.path}|${meta.mtime}|${meta.size}|${actualPage}|${wantDpi}`;
  const filename = `p-${shortHash(cacheKey)}.png`;
  const absPath = `${cacheDirAbs(CACHE_REL)}/${filename}`;
  const relPath = `${CACHE_REL}/${filename}`;
  await ensureCacheDir(CACHE_REL);
  await fs.writeFile(absPath, buf);
  SHARED_STATE.pngDims.set(filename, dims);
  await recordCacheEntry(filename, dims, CACHE_REL);
  return { meta, firstPage: { src: relPath, width: dims.width, height: dims.height, page: actualPage, dpi: wantDpi } };
}

export async function fetchImageToCache(path, on = null) {
  if (!path) throw new Error("未指定图片路径");
  const cleanPath = String(path).trim();
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(cleanPath);
  const ext = (extMatch?.[1] || "png").toLowerCase();
  await ensureCacheDir(IMG_CACHE_REL);
  await hydrateIndex(IMG_CACHE_REL, SHARED_STATE.imgDims, "imgIdxHydrated");

  let mtime = 0;
  let size = 0;
  if (isLocalWindows(on)) {
    const winPath = cleanPath.replace(/\//g, "\\");
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$p = ${psSingleQuote(winPath)}
if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { exit 2 }
$fi = Get-Item -LiteralPath $p
if ($fi.Length -gt ${MAX_DOWNLOAD_BYTES}) { exit 3 }
$mtime = [int64][DateTimeOffset]::new($fi.LastWriteTimeUtc).ToUnixTimeSeconds()
Write-Output "$mtime|$($fi.Length)"
`, 10000);
    if (r.code === 2) throw new Error(`找不到图片: ${cleanPath}`);
    if (r.code === 3) throw new Error("图片超过 5.5 MB 预览上限");
    if (r.code !== 0) throw new Error(r.stderr || "读取本地图片失败");
    const [m, s] = (r.stdout || "").trim().split("|");
    mtime = Number(m || 0);
    size = Number(s || 0);
  } else {
    const r = await exec("sh", ["-c", `
p="$1"
[ -f "$p" ] || exit 2
st=$(stat -c '%Y %s' "$p" 2>/dev/null || stat -f '%m %z' "$p" 2>/dev/null || echo "0 0")
mtime=$(printf '%s' "$st" | awk '{print $1}')
size=$(printf '%s' "$st" | awk '{print $2}')
[ "$size" -gt ${MAX_DOWNLOAD_BYTES} ] && exit 3
printf '%s|%s\\n' "$mtime" "$size"
`, "img-stat", cleanPath], { on, timeout: 10000 });
    if (r.code === 2) throw new Error(`找不到图片: ${cleanPath}`);
    if (r.code === 3) throw new Error("图片超过 5.5 MB 预览上限");
    if (r.code !== 0) throw new Error(r.stderr || "读取远端图片失败");
    const [m, s] = (r.stdout || "").trim().split("|");
    mtime = Number(m || 0);
    size = Number(s || 0);
  }

  const filename = `img-${shortHash(`${on ?? "local"}|${cleanPath}|${mtime}|${size}`)}.${ext}`;
  const absPath = `${cacheDirAbs(IMG_CACHE_REL)}/${filename}`;
  if (await fs.exists(absPath)) {
    let dims = SHARED_STATE.imgDims.get(filename) ?? null;
    if (!dims) {
      try {
        dims = imageSize(await fs.readFile(absPath), ext);
        if (dims) {
          SHARED_STATE.imgDims.set(filename, dims);
          recordCacheEntry(filename, dims, IMG_CACHE_REL);
        }
      } catch {}
    }
    return { src: `${IMG_CACHE_REL}/${filename}`, width: dims?.width ?? null, height: dims?.height ?? null, size };
  }

  let buf;
  if (isLocalWindows(on)) {
    const winPath = cleanPath.replace(/\//g, "\\");
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Write-Output ([Convert]::ToBase64String([System.IO.File]::ReadAllBytes(${psSingleQuote(winPath)})))
`, 20000);
    if (r.code !== 0) throw new Error(r.stderr || "读取本地图片失败");
    buf = Buffer.from((r.stdout || "").trim(), "base64");
  } else {
    const r = await exec("sh", ["-c", 'base64 "$1" | tr -d "\\n"', "img-dl", cleanPath], { on, timeout: 25000 });
    if (r.code !== 0) throw new Error(r.stderr || "下载远端图片失败");
    buf = Buffer.from((r.stdout || "").trim(), "base64");
  }
  await fs.writeFile(absPath, buf);
  const dims = imageSize(buf, ext);
  if (dims) SHARED_STATE.imgDims.set(filename, dims);
  await recordCacheEntry(filename, dims, IMG_CACHE_REL);
  return { src: `${IMG_CACHE_REL}/${filename}`, width: dims?.width ?? null, height: dims?.height ?? null, size };
}

export async function findPdfsInFolder(cwd, on = null) {
  if (!cwd) return [];
  if (isLocalWindows(on)) {
    const r = await runPowerShellScript(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$root = ${psSingleQuote(cwd.replace(/\//g, "\\"))}
if (-not (Test-Path -LiteralPath $root -PathType Container)) { Write-Output '[]'; exit 0 }
$list = @(Get-ChildItem -LiteralPath $root -Filter '*.pdf' -File -Recurse -Depth 3 -ErrorAction SilentlyContinue |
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
find "$root" -maxdepth 4 \\( -name .git -o -name node_modules \\) -prune -o -type f -iname '*.pdf' -print 2>/dev/null | head -n 80
`, "find-pdfs", cwd], { on, timeout: 12000 });
  if (r.code !== 0) return [];
  return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
}
