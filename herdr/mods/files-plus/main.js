// A lazy file browser for the focused pane's folder: opens code files in Neovim (RPC split reuse) + inline PDF & image previews.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, props, checking, openOverlay, run, layout, shared } from "herdr";
import { isPdfPath, isImagePath, inspectAndRenderFirstPage, renderPdfPage, fetchImageToCache, withAlpha } from "./pdf-engine.js";
import { isHtmlPath, prepareAndOpenHtml } from "./html-engine.js";
import { isMdPath, parseMarkdown, renderMarkdownBlocks } from "./md-view.js";
import { openInNvim, isBinaryPath } from "./nvim-bridge.js";
import { Scroller } from "./scroller.js";

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
const ZOOM_STEPS = [0.6, 0.75, 0.9, 1.0, 1.25, 1.5, 2.0];

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async cx => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const under = (root, path) => {
  if (!root) return path;
  const sep = root.endsWith("/") || root.endsWith("\\") ? "" : "/";
  return `${root}${sep}${path}`;
};
const baseName = (p) => String(p || "").split(/[\\/]/).pop() || p;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findLayoutNode(c, id);
      if (hit) return hit;
    }
  }
  return null;
}

export default class Files extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.treeVer = 0;
    this.flatMemo = { ver: -1, root: null, rows: [], sizes: [] };
    this.treeScroll = new Scroller("files-tree-scroll");
    this.pdf = null;
    this.pdfPage = 1;
    this.pdfZoom = "fit";
    this.pdfPages = new Map();
    this.img = null;
    this.imgPaperLight = true;
    this.mdBlocks = null;
    this.mdRaw = null;
    this.mdShowRaw = false;
    this.mdAbsPath = null;
    this.mdOn = null;
    this.mdCopyTip = false;
    this.lastOpenMdSeq = 0;
    this.previewWidth = 340;
    this.previewGen = 0;
    this.activeNvimPath = null;
    this.nvimStatus = null;
    this.nvimGen = 0;
    this.wasPanelHidden = false;
    if (!checking()) {
      if (this.given?.openMd?.path) {
        this.openMarkdownAbs(this.given.openMd.path, this.given.openMd.on ?? null, cx);
      } else {
        if (this.isPanelVisible()) this.refresh(cx);
        else this.wasPanelHidden = true;
        this.consumeExternalOpenRequest(cx);
      }
      cx.timer.every(1000, cx => this.refreshIfDue(cx));
    }
  }

  close() {
    this.code?.release();
    this.code = null;
    this.context?.watch?.pending?.cancel();
    this.context?.watch?.stop?.();
  }

  isPanelVisible() {
    if (!this.given?.bare) return true;
    const root = layout();
    const panel = findLayoutNode(root, "panel");
    const body = findLayoutNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && body?.active === "files");
  }

  refreshIfDue(cx) {
    if (checking()) return;
    if (window()?.visible === false) return;
    if (!this.isPanelVisible()) {
      this.wasPanelHidden = true;
      return;
    }
    const reopened = this.wasPanelHidden;
    this.wasPanelHidden = false;
    if (reopened && !this.context) {
      this.refresh(cx);
      return;
    }
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (reopened || (refocused && (context.dirtyAt || !context.watch))) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    const sliced = entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)));
    for (const e of sliced) e._k = e.name.toLowerCase();
    sliced.sort((a, b) => Number(b.dir) - Number(a.dir) || (a._k < b._k ? -1 : a._k > b._k ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.entries.set(path, sliced);
    this.treeVer += 1;
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file, activeNvimPath: this.activeNvimPath });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.treeVer += 1;
      this.treeScroll?.resetTop();
      this.pending = new Set(); this.marks = {}; this.show(null); this.activeNvimPath = saved?.activeNvimPath ?? null; this.nvimStatus = null; this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file && (isPdfPath(saved.file) || isImagePath(saved.file) || isMdPath(saved.file))) this.show(saved.file, cx);
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        const folderQueue = ["", ...this.folders];
        const concurrency = Math.min(4, folderQueue.length);
        let qIdx = 0;
        await Promise.all(Array.from({ length: concurrency }, async () => {
          while (qIdx < folderQueue.length) {
            const p = folderQueue[qIdx++];
            if (!this.current(context)) return;
            await this.loadFolder(p, context);
          }
        }));
        if (!this.current(context)) return;
        if (context.gitTop === undefined) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
          if (!this.current(context)) return;
          context.gitTop = top?.code === 0 ? top.stdout.trim() : null;
        }
        const marks = {};
        let covered = dirtyAtListing;
        if (context.gitTop) {
          const root = context.gitTop;
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[under(root, entry.slice(3))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks; this.error = null;
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
      this.treeVer += 1;
    } else {
      this.folders.add(path);
      this.treeVer += 1;
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  ensurePdfPage(pageNum, cx, force = false, prefetchNext = false) {
    if (!this.pdf) return;
    const total = this.pdf.pages;
    const p = Math.max(1, Math.min(total, pageNum));
    const dpi = this.pdfZoom !== "fit" && this.pdfZoom >= 1.3 ? 190 : 140;
    const cur = this.pdfPages.get(p);
    if (!force && cur && !cur.error && (cur.loading || (cur.src && cur.dpi >= dpi))) return;
    const gen = this.previewGen;
    const targetPath = this.file;
    this.pdfPages.set(p, { loading: true, error: null, dpi, src: cur?.src ?? null, width: cur?.width ?? null, height: cur?.height ?? null });
    cx.notify();

    cx.spawn(async cx => {
      try {
        const rendered = await renderPdfPage(this.pdf, p, dpi, force);
        if (this.previewGen !== gen || this.file !== targetPath) return;
        this.pdfPages.set(p, { ...rendered, loading: false, error: null });
        cx.notify();
        if (prefetchNext && p + 1 <= total) {
          this.ensurePdfPage(p + 1, cx, false, false);
        }
      } catch (e) {
        if (this.previewGen !== gen || this.file !== targetPath) return;
        this.pdfPages.set(p, { loading: false, error: e?.message || String(e), dpi });
        cx.notify();
      }
    });
  }

  setPdfPage(next, cx) {
    if (!this.pdf) return;
    const clamped = Math.max(1, Math.min(this.pdf.pages, next));
    if (clamped === this.pdfPage) return;
    this.pdfPage = clamped;
    this.ensurePdfPage(clamped, cx, false, true);
    cx.notify();
  }

  stepPdfZoom(delta, cx) {
    if (this.pdfZoom === "fit") {
      this.pdfZoom = delta > 0 ? 1.25 : 0.9;
    } else {
      let idx = ZOOM_STEPS.findIndex(z => z >= this.pdfZoom - 0.01);
      if (idx < 0) idx = 3;
      this.pdfZoom = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + delta))];
    }
    this.ensurePdfPage(this.pdfPage, cx, false, false);
    cx.notify();
  }

  openPdfFullWindow() {
    if (!this.file || !this.root) return;
    openOverlay({
      mod: "pdf-viewer",
      kind: "dialog",
      width: 0.9,
      height: 0.92,
      props: { path: under(this.root, this.file), on: this.on, page: this.pdfPage },
    });
  }

  openPdfInTab() {
    if (!this.file || !this.root) return;
    run("tab.new", {
      name: baseName(this.file),
      mod: "pdf-viewer",
      props: { path: under(this.root, this.file), on: this.on, page: this.pdfPage },
    });
  }

  openImgFullWindow() {
    if (!this.file || !this.root) return;
    openOverlay({
      mod: "image-viewer",
      kind: "dialog",
      width: 0.88,
      height: 0.9,
      props: { path: under(this.root, this.file), on: this.on },
    });
  }

  openImgInTab() {
    if (!this.file || !this.root) return;
    run("tab.new", {
      name: baseName(this.file),
      mod: "image-viewer",
      props: { path: under(this.root, this.file), on: this.on },
    });
  }

  setNvimStatus(text, tone, cx, ttlMs = 3600) {
    const gen = ++this.nvimGen;
    this.nvimStatus = text ? { text, tone, gen } : null;
    cx?.notify();
    if (text && ttlMs > 0 && cx) {
      cx.timer.after(ttlMs, cx => {
        if (this.nvimGen === gen) {
          this.nvimStatus = null;
          cx.notify();
        }
      });
    }
  }

  openTextFallback(path, cx) {
    this.code?.release(); this.code = null;
    this.file = path;
    this.fileError = null;
    this.pdf = null;
    this.img = null;
    const gen = ++this.previewGen;
    const context = this.context, root = this.root, on = this.on;
    const fullPath = under(root, path);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(fullPath, { on });
        if (this.previewGen !== gen || this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.previewGen === gen && this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  openCodeInNvim(path, cx, { shift = false } = {}) {
    if (!this.root) return;
    if (isBinaryPath(path)) {
      this.setNvimStatus(`跳过二进制文件：${baseName(path)}`, "warn", cx, 3200);
      return;
    }
    const context = this.context, root = this.root, on = this.on;
    const fullPath = path ? under(root, path) : root;
    const label = path ? baseName(path) : baseName(root) || ".";
    if (path) this.activeNvimPath = path;
    this.setNvimStatus(`正在用 nvim 打开 ${label}…`, "dim", cx, 6000);
    cx.spawn(async cx => {
      try {
        const res = await openInNvim({ fullPath, root, on, shift }, cx);
        if (!this.current(context)) return;
        if (res.mode === "fallback" && path) {
          this.setNvimStatus(res.message || "已回退内置预览", "warn", cx, 3200);
          this.openTextFallback(path, cx);
          return;
        }
        if (res.ok) {
          const tag = res.mode === "reused" ? "已切换" : res.mode === "tab" ? "新标签" : "右侧分屏";
          this.setNvimStatus(`nvim ${tag} · ${label}`, "ok", cx, 3200);
        } else {
          this.setNvimStatus(res.message || `打开 ${label} 失败`, "err", cx, 4200);
        }
      } catch (e) {
        if (this.current(context)) {
          this.setNvimStatus(`nvim 错误：${e?.message || String(e)}`, "err", cx, 4500);
        }
      }
    });
  }

  openHtmlPreview(path, cx) {
    if (!this.root || !path) return;
    const context = this.context, root = this.root, on = this.on;
    const fullPath = under(root, path);
    const label = baseName(path);
    this.activeNvimPath = path;
    this.setNvimStatus(`正在用浏览器打开 ${label}…`, "dim", cx, 8000);
    cx.spawn(async cx => {
      try {
        const res = await prepareAndOpenHtml(fullPath, on, { cx });
        if (!this.current(context)) return;
        this.setNvimStatus(`浏览器已打开 · ${label}${res.cached ? " (缓存)" : ""}`, "ok", cx, 3600);
      } catch (e) {
        if (this.current(context)) {
          this.setNvimStatus(`HTML 打开失败：${e?.message || String(e)}`, "err", cx, 4800);
        }
      }
    });
  }

  openMarkdownAbs(absPath, on, cx) {
    if (!absPath || !cx) return;
    this.code?.release(); this.code = null;
    const relLabel = this.root && absPath.startsWith(this.root + "/") ? absPath.slice(this.root.length + 1) : baseName(absPath);
    this.file = relLabel;
    this.fileError = null;
    this.pdf = null;
    this.img = null;
    this.mdBlocks = null;
    this.mdRaw = null;
    this.mdShowRaw = false;
    this.mdAbsPath = absPath;
    this.mdOn = on ?? null;
    this.mdCopyTip = false;
    const gen = ++this.previewGen;
    cx.notify();

    cx.spawn(async cx => {
      try {
        const text = await readTextFile(absPath, { on: this.mdOn });
        if (this.previewGen !== gen) return;
        if (text === null) {
          this.fileError = `找不到 Markdown 文件：${absPath}`;
          return;
        }
        const clipped = text.length > 400000 ? text.slice(0, 400000) + "\n\n… (文件过长已截断)" : text;
        this.mdRaw = clipped;
        this.mdBlocks = parseMarkdown(clipped);
        const t = theme();
        this.code = EditorState.new({
          language: "markdown",
          readonly: true,
          value: clipped,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 },
        });
      } catch (e) {
        if (this.previewGen === gen) {
          this.fileError = `无法读取 Markdown：${e?.message || String(e)}`;
        }
      } finally {
        cx.notify();
      }
    });
  }

  openMdInTab() {
    const abs = this.mdAbsPath || (this.file && this.root ? under(this.root, this.file) : null);
    if (!abs) return;
    run("tab.new", {
      name: baseName(abs),
      mod: "files-plus",
      props: { openMd: { path: abs, on: this.mdOn ?? this.on ?? null } },
    });
  }

  openMdInNvim(cx) {
    const abs = this.mdAbsPath || (this.file && this.root ? under(this.root, this.file) : null);
    if (!abs) return;
    const on = this.mdOn ?? this.on ?? null;
    const idx = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
    const root = this.root || (idx > 0 ? abs.slice(0, idx) : "");
    cx.spawn(async cx => {
      await openInNvim({ fullPath: abs, root, on, shift: false }, cx);
    });
  }

  consumeExternalOpenRequest(cx) {
    const seq = Number(shared("files-plus.openMdSeq") || 0);
    if (!seq || seq === this.lastOpenMdSeq) return;
    const req = globalThis[Symbol.for("herdr.filesOpenMdReq.v1")];
    if (!req?.path || req.seq !== seq) return;
    this.lastOpenMdSeq = seq;
    this.openMarkdownAbs(req.path, req.on ?? null, cx);
  }

  show(path, cx, { shift = false } = {}) {
    if (!path) {
      this.code?.release(); this.code = null;
      this.file = null;
      this.fileError = null;
      this.pdf = null;
      this.pdfPage = 1;
      this.pdfZoom = "fit";
      this.pdfPages = new Map();
      this.img = null;
      this.mdBlocks = null;
      this.mdRaw = null;
      this.mdShowRaw = false;
      this.mdAbsPath = null;
      this.mdOn = null;
      this.previewGen += 1;
      return;
    }
    if (!cx) return;

    // Markdown files (.md/.markdown/.mdx) render directly inside right-side Files panel (Shift+Click opens Neovim).
    if (isMdPath(path)) {
      if (shift) this.openCodeInNvim(path, cx, { shift: false });
      else this.openMarkdownAbs(under(this.root, path), this.on, cx);
      return;
    }

    // HTML files open directly in system browser on click (Shift+Click edits source in Neovim).
    if (isHtmlPath(path)) {
      if (shift) this.openCodeInNvim(path, cx, { shift: false });
      else this.openHtmlPreview(path, cx);
      return;
    }

    // Non-PDF/image files open directly in Neovim (RPC single-instance split reuse), keeping the Files tree open!
    if (!isPdfPath(path) && !isImagePath(path)) {
      this.openCodeInNvim(path, cx, { shift });
      return;
    }

    this.code?.release(); this.code = null;
    this.file = path;
    this.fileError = null;
    this.pdf = null;
    this.pdfPage = 1;
    this.pdfZoom = "fit";
    this.pdfPages = new Map();
    this.img = null;
    const gen = ++this.previewGen;
    const context = this.context, root = this.root, on = this.on;
    const fullPath = under(root, path);

    if (isPdfPath(path)) {
      cx.spawn(async cx => {
        try {
          const { meta, firstPage } = await inspectAndRenderFirstPage(fullPath, on, 1, 140, false);
          if (this.previewGen !== gen || this.file !== path || !this.current(context)) return;
          this.pdf = meta;
          this.pdfPage = firstPage?.page || 1;
          if (firstPage?.src) {
            this.pdfPages.set(this.pdfPage, { ...firstPage, loading: false, error: null });
          }
          cx.notify();
          if (this.pdfPage + 1 <= meta.pages) {
            this.ensurePdfPage(this.pdfPage + 1, cx, false, false);
          }
        } catch (e) {
          if (this.previewGen !== gen || this.file !== path || !this.current(context)) return;
          this.fileError = e?.message || String(e);
          cx.notify();
        }
      });
      return;
    }

    cx.spawn(async cx => {
      try {
        const img = await fetchImageToCache(fullPath, on);
        if (this.previewGen !== gen || this.file !== path || !this.current(context)) return;
        this.img = img;
      } catch (e) {
        if (this.previewGen !== gen || this.file !== path || !this.current(context)) return;
        this.fileError = e?.message || String(e);
      } finally {
        cx.notify();
      }
    });
  }

  flatEntries() {
    if (this.flatMemo.ver === this.treeVer && this.flatMemo.root === this.root) return this.flatMemo;
    const flat = [];
    const walk = (prefix, depth) => {
      if (flat.length >= TOTAL || depth > 40) return;
      for (const entry of this.entries.get(prefix) ?? []) {
        if (flat.length >= TOTAL) break;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        const open = entry.dir && this.folders.has(path);
        flat.push({
          path,
          fullPath: under(this.root, path),
          name: entry.name,
          dir: entry.dir,
          depth,
          open,
          isPdf: !entry.dir && isPdfPath(entry.name),
          isImg: !entry.dir && isImagePath(entry.name),
          isHtml: !entry.dir && isHtmlPath(entry.name),
          isMd: !entry.dir && isMdPath(entry.name),
          isBin: !entry.dir && !isPdfPath(entry.name) && !isImagePath(entry.name) && !isHtmlPath(entry.name) && !isMdPath(entry.name) && isBinaryPath(entry.name),
        });
        if (open) walk(path, depth + 1);
      }
    };
    walk("", 0);
    this.flatMemo = { ver: this.treeVer, root: this.root, rows: flat, sizes: flat.map(() => 28) };
    return this.flatMemo;
  }

  renderRow(it, t) {
    const mark = this.marks[it.fullPath];
    const isActive = !it.dir && this.activeNvimPath === it.path;
    const tip = it.dir
      ? null
      : it.isPdf
        ? "点击在侧栏预览 PDF"
        : it.isImg
          ? "点击在侧栏预览图片"
          : it.isHtml
            ? "点击用浏览器预览 HTML · Shift+点击用 Neovim 编辑源码"
            : it.isMd
              ? "点击在侧栏渲染预览 Markdown · Shift+点击用 Neovim 编辑"
              : it.isBin
                ? "二进制文件（跳过 Neovim）"
                : "点击用 Neovim 右侧分屏打开 · Shift+点击新标签打开";
    return h_flex().id(`file-${it.path}`).h(28).flex_none().pl(8 + it.depth * 18).pr(10).gap(7).items_center().rounded(7).cursor_pointer()
      .when(isActive, el => el.bg(withAlpha(t.accent, "20")).text_color(t.foreground))
      .when(!isActive, el => el.hover(s => s.bg(t.hover)))
      .when(Boolean(tip), el => el.tooltip(tip))
      .on_click((e, cx) => it.dir ? this.toggle(it.path, cx) : this.show(it.path, cx, { shift: Boolean(e?.modifiers?.shift) }))
      .child(it.dir ? svg(`mods/files-plus/chevron-${it.open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
      .child(svg(`mods/files-plus/${it.dir ? "folder" : "file"}.svg`).size(14).flex_none().text_color(it.isPdf ? t.ansi1 : it.isImg ? t.ansi4 : it.isHtml ? t.ansi3 : it.isMd ? t.ansi5 : isActive ? t.accent : it.isBin ? t.dim : t.muted))
      .child(div().flex_1().min_w(0).truncate().when(it.isBin, el => el.text_color(t.dim)).child(it.name))
      .when(it.isPdf, el => el.child(div().px(4).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi1, "24")).text_color(t.ansi1).child("PDF")))
      .when(it.isImg, el => el.child(div().px(4).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi4, "24")).text_color(t.ansi4).child("IMG")))
      .when(it.isHtml, el => el.child(div().px(4).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi3, "24")).text_color(t.ansi3).child("HTML")))
      .when(it.isMd, el => el.child(div().px(4).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi5, "24")).text_color(t.ansi5).child("MD")))
      .when(it.isBin, el => el.child(div().px(4).py(1).rounded(4).text_size(9).bg(withAlpha(t.border, "66")).text_color(t.dim).child("BIN")))
      .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  miniBtn(id, label, active, disabled, onClick, t) {
    return div()
      .id(id)
      .px(6)
      .h(22)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_size(11)
      .when(active, el => el.bg(t.accent).text_color(t.accent_foreground).font_semibold())
      .when(!active && !disabled, el => el.bg(withAlpha(t.raised || t.hover, "cc")).text_color(t.foreground).border_1().border_color(t.border).cursor_pointer().hover(s => s.bg(t.hover)))
      .when(disabled, el => el.text_color(t.dim).opacity(0.45))
      .when(!disabled, el => el.on_click(onClick))
      .child(label);
  }

  renderPdfBody(t, cx) {
    if (!this.pdf) {
      return div().p(12).text_size(12.5).text_color(this.fileError ? t.ansi1 : t.dim).child(this.fileError || "正在加载 PDF…");
    }
    const p = this.pdfPages.get(this.pdfPage);
    const maxW = Math.max(180, (this.previewWidth || 340) - 24);
    const ptW = this.pdf.widthPt || 595;
    const ptH = this.pdf.heightPt || 842;
    const dispW = this.pdfZoom === "fit" ? maxW : Math.max(180, Math.round(ptW * (96 / 72) * this.pdfZoom));
    const zoomLabel = this.pdfZoom === "fit" ? "适应" : `${Math.round(this.pdfZoom * 100)}%`;

    return v_flex()
      .id("files-pdf-wrap")
      .flex_1()
      .min_h(0)
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .px(8)
          .py(6)
          .gap(4)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .child(this.miniBtn("f-pdf-prev", "‹", false, this.pdfPage <= 1, (_e, cx) => this.setPdfPage(this.pdfPage - 1, cx), t))
              .child(div().px(4).text_size(11).text_color(t.foreground).child(`${this.pdfPage}/${this.pdf.pages}`))
              .child(this.miniBtn("f-pdf-next", "›", false, this.pdfPage >= this.pdf.pages, (_e, cx) => this.setPdfPage(this.pdfPage + 1, cx), t))
          )
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .child(this.miniBtn("f-pdf-zm", "-", false, false, (_e, cx) => this.stepPdfZoom(-1, cx), t))
              .child(this.miniBtn("f-pdf-fit", zoomLabel, this.pdfZoom === "fit", false, (_e, cx) => { this.pdfZoom = "fit"; this.ensurePdfPage(this.pdfPage, cx); cx.notify(); }, t))
              .child(this.miniBtn("f-pdf-zp", "+", false, false, (_e, cx) => this.stepPdfZoom(1, cx), t))
          )
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .child(this.miniBtn("f-pdf-pop", "大窗", true, false, () => this.openPdfFullWindow(), t))
              .child(this.miniBtn("f-pdf-tab", "标签", false, false, () => this.openPdfInTab(), t))
          )
      )
      .child(
        v_flex()
          .id("files-pdf-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_scroll()
          .bg(t.canvas || t.chrome)
          .on_size_change((size, cx) => {
            const z = settings()?.zoom || 1;
            const w = Math.round((size?.width || 340) / z);
            if (Math.abs(w - this.previewWidth) > 8) {
              this.previewWidth = w;
              cx.notify();
            }
          })
          .child(
            v_flex()
              .w_full()
              .p(10)
              .items_center()
              .when(!p || (p.loading && !p.src), el => {
                const estH = Math.min(480, Math.round(dispW * (ptH / ptW)));
                return el.child(
                  v_flex()
                    .w(dispW)
                    .h(estH)
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .bg(t.surface || t.raised)
                    .border_1()
                    .border_color(t.border)
                    .child(div().text_size(12).text_color(t.dim).child(`正在渲染第 ${this.pdfPage} 页…`))
                );
              })
              .when(Boolean(p?.error && !p?.src), el =>
                el.child(
                  v_flex()
                    .p(12)
                    .gap(8)
                    .items_center()
                    .child(div().text_size(12).text_color(t.ansi1).child(p.error))
                    .child(this.miniBtn("f-pdf-retry", "重试", false, false, (_e, cx) => this.ensurePdfPage(this.pdfPage, cx, true), t))
                )
              )
              .when(Boolean(p?.src), el => {
                const dispH = Math.max(80, Math.round((dispW * p.height) / p.width));
                return el.child(
                  div()
                    .w(dispW)
                    .h(dispH)
                    .bg("#ffffff")
                    .rounded(3)
                    .overflow_hidden()
                    .border_1()
                    .border_color(withAlpha(t.border, "aa"))
                    .child(image(p.src).w(dispW).h(dispH))
                );
              })
          )
      );
  }

  renderImageBody(t, cx) {
    if (!this.img) {
      return div().p(12).text_size(12.5).text_color(this.fileError ? t.ansi1 : t.dim).child(this.fileError || "正在加载图片…");
    }
    const maxW = Math.max(160, (this.previewWidth || 340) - 24);
    const dispW = this.img.width ? Math.min(maxW, Math.max(160, this.img.width)) : maxW;
    const dispH = this.img.width && this.img.height ? Math.max(60, Math.round((dispW * this.img.height) / this.img.width)) : Math.round(maxW * 0.75);
    const dimsTxt = this.img.width && this.img.height ? `${this.img.width}×${this.img.height}` : "图片预览";
    return v_flex()
      .id("files-img-wrap")
      .flex_1()
      .min_h(0)
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .px(8)
          .py(6)
          .gap(4)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(11).text_color(t.dim).child(dimsTxt))
          .child(
            h_flex()
              .gap(3)
              .items_center()
              .child(this.miniBtn("f-img-bg", this.imgPaperLight ? "白底" : "深底", this.imgPaperLight, false, (_e, cx) => { this.imgPaperLight = !this.imgPaperLight; cx.notify(); }, t))
              .child(this.miniBtn("f-img-pop", "大窗", true, false, () => this.openImgFullWindow(), t))
              .child(this.miniBtn("f-img-tab", "标签", false, false, () => this.openImgInTab(), t))
          )
      )
      .child(
        v_flex()
          .id("files-img-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_scroll()
          .bg(t.canvas || t.chrome)
          .p(12)
          .items_center()
          .on_size_change((size, cx) => {
            const z = settings()?.zoom || 1;
            const w = Math.round((size?.width || 340) / z);
            if (Math.abs(w - this.previewWidth) > 8) {
              this.previewWidth = w;
              cx.notify();
            }
          })
          .child(
            div()
              .w(dispW)
              .h(dispH)
              .bg(this.imgPaperLight ? "#ffffff" : t.background)
              .rounded(4)
              .overflow_hidden()
              .border_1()
              .border_color(withAlpha(t.border, "aa"))
              .child(image(this.img.src).w(dispW).h(dispH))
          )
      );
  }

  renderMdBody(t, cx) {
    if (!this.mdBlocks) {
      return div().p(12).text_size(12.5).text_color(this.fileError ? t.ansi1 : t.dim).child(this.fileError || "正在加载 Markdown…");
    }
    const font = settings();
    const abs = this.mdAbsPath || (this.file && this.root ? under(this.root, this.file) : "");
    return v_flex()
      .id("files-md-wrap")
      .flex_1()
      .min_h(0)
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .px(8)
          .py(6)
          .gap(4)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(this.miniBtn("f-md-mode", this.mdShowRaw ? "渲染" : "源码", !this.mdShowRaw, false, (_e, cx) => { this.mdShowRaw = !this.mdShowRaw; cx.notify(); }, t))
              .child(this.miniBtn("f-md-reload", "刷新", false, false, (_e, cx) => this.openMarkdownAbs(abs, this.mdOn ?? this.on, cx), t))
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(this.miniBtn("f-md-nvim", "nvim 编辑", false, false, (_e, cx) => this.openMdInNvim(cx), t))
              .child(
                this.miniBtn(
                  "f-md-copy",
                  this.mdCopyTip ? "已复制" : "路径",
                  false,
                  false,
                  (_e, cx) => {
                    if (abs) cx.write_to_clipboard(abs);
                    this.mdCopyTip = true;
                    cx.notify();
                  },
                  t
                )
              )
              .when(!this.given?.openMd, (el) => el.child(this.miniBtn("f-md-tab", "标签", true, false, () => this.openMdInTab(), t)))
          )
      )
      .when(this.mdShowRaw && Boolean(this.code), (el) =>
        el.child(Editor.new(this.code).font_family(font.font_family).text_size(Math.min(13.5, font.font_size || 13)).flex_1().min_h(0))
      )
      .when(!this.mdShowRaw, (el) =>
        el.child(
          v_flex()
            .id("files-md-scroll")
            .flex_1()
            .min_h(0)
            .w_full()
            .overflow_y_scrollbar()
            .bg(t.background)
            .p(14)
            .gap(8)
            .children(renderMarkdownBlocks(this.mdBlocks, t, font?.font_family))
        )
      );
  }

  render(cx) {
    if (!checking()) {
      if (!this.given?.openMd) {
        if (key() !== this.context?.key) this.refresh(cx);
        else this.refreshIfDue(cx);
      }
      this.consumeExternalOpenRequest(cx);
    }
    const t = theme();
    const font = this.code ? settings() : null;
    const bare = this.given?.bare === true;
    const isPdf = Boolean(this.file && isPdfPath(this.file));
    const isImg = Boolean(this.file && isImagePath(this.file));
    const isMd = Boolean(this.file && (isMdPath(this.file) || this.mdAbsPath));
    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, el => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(12).gap(6).items_center()
        .when(bare, el => el.text_size(12.5))
        .when(!bare, el => el.border_b(1).border_color(t.border))
        .when(Boolean(this.file) && !this.given?.openMd, el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
        .when(!this.file && Boolean(this.root), el =>
          el.child(
            div()
              .id("files-open-nvim-root")
              .px(5)
              .py(1)
              .rounded(4)
              .text_size(10)
              .font_medium()
              .bg(withAlpha(t.ansi2, "1e"))
              .text_color(t.ansi2)
              .cursor_pointer()
              .hover(s => s.bg(withAlpha(t.ansi2, "36")))
              .tooltip("点击在右侧分屏用 Neovim 打开目录 · Shift+点击在新标签打开")
              .on_click((e, cx) => this.openCodeInNvim("", cx, { shift: Boolean(e?.modifiers?.shift) }))
              .child("nvim")
          )
        )
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(bare ? 12 : 12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? "")))
      .when(!this.file, el => {
        const { rows: flat, sizes } = this.flatEntries();
        this.treeScroll.measure(sizes);
        const st = this.nvimStatus;
        const stColor = !st ? t.dim : st.tone === "ok" ? t.ansi2 : st.tone === "warn" ? t.ansi3 : st.tone === "err" ? t.ansi1 : t.muted;
        return el.child(
          v_flex().id("files-tree").flex_1().min_h(0)
            .child(
              v_flex().flex_1().min_h(0).p(6)
                .when(flat.length > 0, b => b.child(this.treeScroll.view(t, i => this.renderRow(flat[i], t))))
                .when(Boolean(this.error) || !flat.length, b => b.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
                .when(this.limited, b => b.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))
            )
            .child(
              h_flex()
                .h(24)
                .flex_none()
                .px(10)
                .items_center()
                .border_t(1)
                .border_color(withAlpha(t.border, "99"))
                .bg(withAlpha(t.chrome, "88"))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(10.5)
                    .text_color(stColor)
                    .child(st ? st.text : "单击右侧 nvim 分屏 · Shift+单击新标签 · PDF/图内置预览")
                )
            )
        );
      })
      .when(Boolean(this.file && isPdf), el => el.child(this.renderPdfBody(t, cx)))
      .when(Boolean(this.file && isImg), el => el.child(this.renderImageBody(t, cx)))
      .when(Boolean(this.file && isMd), el => el.child(this.renderMdBody(t, cx)))
      .when(Boolean(this.file && !isPdf && !isImg && !isMd), el => el.child(this.code
        ? Editor.new(this.code).font_family(font.font_family).text_size(font.font_size).flex_1().min_h(0)
        : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
