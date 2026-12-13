// Neovim RPC single-instance bridge for files-plus.
// Click code file -> reuse (or spawn) a side-by-side right split pane next to the current Agent.
// Shift+Click -> reuse (or spawn) a dedicated Neovim tab in the current Space.
// Gracefully falls back to built-in read-only preview on local Windows if nvim is not installed.

import { spaces, panes, focused, exec, run, window, settings } from "herdr";

const state = (globalThis[Symbol.for("herdr.filesNvimBridge.v1")] ??= {
  // sock -> { paneId: string | null, tabId: string | null, spawnedAt: number }
  tracked: new Map(),
  // cached check for local Windows nvim availability
  localWinNvim: null,
});

// Well-known non-text / large binary extensions skipped so accidental clicks never choke Neovim.
const BINARY_EXTS = new Set([
  "pt", "pth", "ckpt", "safetensors", "onnx", "pb", "tflite", "gguf", "ggml", "bin",
  "npy", "npz", "parquet", "feather", "arrow", "h5", "hdf5", "pkl", "pickle", "joblib",
  "so", "dylib", "dll", "exe", "o", "a", "lib", "class", "jar", "pyc", "pyo", "wasm",
  "zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "lz4", "7z", "rar",
  "db", "sqlite", "sqlite3", "mdb",
  "mp3", "wav", "flac", "ogg", "m4a", "mp4", "mkv", "mov", "avi", "webm",
  "ttf", "otf", "woff", "woff2", "eot",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx",
]);

export function isBinaryPath(path) {
  if (!path) return false;
  const name = String(path).split(/[\\/]/).pop() || "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return BINARY_EXTS.has(name.slice(dot + 1).toLowerCase());
}

function shortHash(str) {
  let h = 0x811c9dc5;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function repoLabel(root) {
  if (!root) return "";
  return String(root).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
}

function isNvimPane(p) {
  if (!p || !p.terminal) return false;
  const key = (p.program?.key || "").toLowerCase();
  if (key === "nvim" || key === "neovim") return true;
  const pname = p.program?.name || "";
  if (/\bn?vim\b/i.test(pname)) return true;
  const title = p.title || "";
  if (/^nvim\b|\bNVIM\b/i.test(title)) return true;
  const name = p.name || "";
  if (/^nvim\b/i.test(name)) return true;
  return false;
}

function isLocalWindows(on) {
  return !on && window()?.platform === "windows" && !settings()?.wsl;
}

async function hasLocalWindowsNvim() {
  if (state.localWinNvim !== null) return state.localWinNvim;
  try {
    const r = await exec("where.exe", ["nvim"]);
    state.localWinNvim = r?.code === 0 && Boolean(r.stdout?.trim());
  } catch {
    state.localWinNvim = false;
  }
  return state.localWinNvim;
}

// Single-line POSIX sh scripts (no newlines, no `then;`/`else;`) so dash/bash and remote argv transport always parse cleanly.
const POSIX_SPAWN_SCRIPT =
  'export PATH="$PATH:/usr/local/bin:$HOME/.local/bin"; cd "$3" 2>/dev/null || true; rm -f "$1" 2>/dev/null || true; if command -v nvim >/dev/null 2>&1; then exec nvim --listen "$1" -- "$2"; elif command -v vim >/dev/null 2>&1; then exec vim -- "$2"; elif command -v vi >/dev/null 2>&1; then exec vi -- "$2"; else exec "${SHELL:-sh}"; fi';

const POSIX_REMOTE_SCRIPT =
  'export PATH="$PATH:/usr/local/bin:$HOME/.local/bin"; if [ -S "$1" ] && command -v nvim >/dev/null 2>&1 && nvim --server "$1" --remote "$2" >/dev/null 2>&1; then printf REUSED; else printf NEED_SPAWN; fi';

function buildPosixArgv(sock, fullPath, root) {
  return ["sh", "-c", POSIX_SPAWN_SCRIPT, "_", sock, fullPath, root || ""];
}

function buildWinArgv(fullPath, root) {
  const q = (s) => "'" + String(s || "").replace(/'/g, "''") + "'";
  const cmd = `${root ? `Set-Location -LiteralPath ${q(root)}; ` : ""}nvim -- ${q(fullPath)}`;
  return ["powershell", "-NoProfile", "-Command", cmd];
}

async function tryRemoteOpen(sock, fullPath, on) {
  try {
    const r = await exec("sh", ["-c", POSIX_REMOTE_SCRIPT, "_", sock, fullPath], { on });
    return r?.code === 0 && r.stdout.trim() === "REUSED";
  } catch {
    return false;
  }
}

function unzoomOtherPaneIfNeeded(tabPanes, targetPaneId) {
  const zoomed = tabPanes.find(p => p.zoomed && p.pane !== targetPaneId);
  if (zoomed) {
    run("pane.zoom", { pane: zoomed.pane });
  }
}

function findTrackedOrNvimPane(tabPanes, sock) {
  const rec = state.tracked.get(sock);
  if (rec?.paneId) {
    const exact = tabPanes.find(p => p.pane === rec.paneId);
    if (exact) return exact;
  }
  return tabPanes.find(isNvimPane) || null;
}

function pickSplitHostPane(tabPanes, focusInfo) {
  const focusedPane = focusInfo?.pane ? tabPanes.find(p => p.pane === focusInfo.pane) : null;
  if (focusedPane && !isNvimPane(focusedPane)) return focusedPane;
  const agentPane = tabPanes.find(p => p.program?.agent && !isNvimPane(p));
  if (agentPane) return agentPane;
  const nonNvim = tabPanes.find(p => !isNvimPane(p));
  if (nonNvim) return nonNvim;
  return focusedPane || tabPanes[0] || null;
}

function trackNewPane(cx, tabId, beforeIds, sock) {
  if (!cx) return;
  cx.spawn(async cx => {
    for (let i = 0; i < 12; i++) {
      await cx.sleep(100);
      const added = panes().find(p => p.tab === tabId && !beforeIds.has(p.pane));
      if (added) {
        state.tracked.set(sock, { paneId: added.pane, tabId, spawnedAt: Date.now() });
        return;
      }
    }
  });
}

function trackNewTab(cx, spaceId, beforeTabIds, sock) {
  if (!cx) return;
  cx.spawn(async cx => {
    for (let i = 0; i < 12; i++) {
      await cx.sleep(100);
      const sp = spaces().find(s => s.id === spaceId);
      const addedTab = (sp?.tabs ?? []).find(tb => !beforeTabIds.has(tb.id));
      if (addedTab) {
        const p = panes().find(x => x.tab === addedTab.id);
        state.tracked.set(sock, { paneId: p?.pane ?? null, tabId: addedTab.id, spawnedAt: Date.now() });
        return;
      }
    }
  });
}

/**
 * Open a file (or directory) in Neovim with RPC single-instance reuse.
 * @returns {Promise<{ ok: boolean, mode?: "reused" | "split" | "tab" | "fallback", message?: string }>}
 */
export async function openInNvim({ fullPath, root, on, shift = false }, cx = null) {
  const localWin = isLocalWindows(on);
  if (localWin) {
    const installed = await hasLocalWindowsNvim();
    if (!installed) {
      return { ok: false, mode: "fallback", message: "本机未安装 nvim，已回退只读预览" };
    }
  }

  const space = spaces().find(s => s.active);
  const activeTab = space?.tabs?.find(tb => tb.active) ?? null;
  const allPanes = panes();
  const focusInfo = focused();
  const repo = repoLabel(root);
  const tabSock = `/tmp/herdr-nvim-t-${shortHash(space?.id || root || "global")}.sock`;

  // Mode 2: Shift+Click (or no active tab) -> dedicated Neovim tab in this Space
  if (shift || !activeTab) {
    const rec = state.tracked.get(tabSock);
    const spaceTabs = space?.tabs ?? [];
    const nvimTab =
      (rec?.tabId ? spaceTabs.find(tb => tb.id === rec.tabId) : null) ||
      spaceTabs.find(tb => /^nvim\b/i.test(tb.name || "")) ||
      spaceTabs.find(tb => {
        const tp = allPanes.filter(p => p.tab === tb.id);
        return tp.length === 1 && isNvimPane(tp[0]);
      }) ||
      null;

    if (!localWin && nvimTab) {
      const recentlySpawned = rec && Date.now() - rec.spawnedAt < 1800;
      const attempts = cx && recentlySpawned ? 4 : 1;
      for (let i = 0; i < attempts; i++) {
        if (await tryRemoteOpen(tabSock, fullPath, on)) {
          run("tab.select", { id: nvimTab.id });
          const tp = panes().find(p => p.tab === nvimTab.id && isNvimPane(p)) || panes().find(p => p.tab === nvimTab.id);
          if (tp) run("pane.focus", { pane: tp.pane });
          return { ok: true, mode: "reused" };
        }
        if (cx && i + 1 < attempts) await cx.sleep(250);
      }
    }

    const beforeTabIds = new Set(spaceTabs.map(tb => tb.id));
    state.tracked.set(tabSock, { paneId: null, tabId: null, spawnedAt: Date.now() });
    const argv = localWin ? buildWinArgv(fullPath, root) : buildPosixArgv(tabSock, fullPath, root);
    const args = { name: repo ? `nvim · ${repo}` : "nvim", argv };
    if (root) args.folder = root;
    run("tab.new", args);
    if (!localWin && space?.id) {
      trackNewTab(cx, space.id, beforeTabIds, tabSock);
    }
    return { ok: true, mode: "tab" };
  }

  // Mode 1 (Default): Side-by-side right split pane next to the current Agent in activeTab
  const tabId = activeTab.id;
  const tabPanes = allPanes.filter(p => p.tab === tabId);
  const splitSock = `/tmp/herdr-nvim-s-${shortHash(tabId)}.sock`;

  // If the user is currently viewing a dedicated single-pane Neovim tab, reuse its tabSock first!
  const isDedicatedNvimTab = tabPanes.length === 1 && (isNvimPane(tabPanes[0]) || /^nvim\b/i.test(activeTab.name || ""));
  if (!localWin && isDedicatedNvimTab) {
    if (await tryRemoteOpen(tabSock, fullPath, on)) {
      run("pane.focus", { pane: tabPanes[0].pane });
      return { ok: true, mode: "reused" };
    }
  }

  const rec = state.tracked.get(splitSock);
  const existingNvim = findTrackedOrNvimPane(tabPanes, splitSock);
  const recentlySpawned = Boolean(rec && Date.now() - rec.spawnedAt < 1800);

  if (!localWin && (existingNvim || recentlySpawned)) {
    const attempts = cx && recentlySpawned ? 4 : 1;
    for (let i = 0; i < attempts; i++) {
      if (await tryRemoteOpen(splitSock, fullPath, on)) {
        const latestTabPanes = panes().filter(p => p.tab === tabId);
        const paneToFocus = findTrackedOrNvimPane(latestTabPanes, splitSock) || existingNvim;
        if (paneToFocus) {
          unzoomOtherPaneIfNeeded(latestTabPanes, paneToFocus.pane);
          run("pane.focus", { pane: paneToFocus.pane });
        }
        return { ok: true, mode: "reused" };
      }
      if (cx && i + 1 < attempts) await cx.sleep(250);
    }
  }

  // Spawn a fresh Neovim split pane on the right of the active non-nvim pane
  const hostPane = pickSplitHostPane(tabPanes, focusInfo);
  const argv = localWin ? buildWinArgv(fullPath, root) : buildPosixArgv(splitSock, fullPath, root);

  if (!hostPane) {
    const args = { name: repo ? `nvim · ${repo}` : "nvim", argv };
    if (root) args.folder = root;
    run("tab.new", args);
    return { ok: true, mode: "tab" };
  }

  const beforeIds = new Set(tabPanes.map(p => p.pane));
  state.tracked.set(splitSock, { paneId: null, tabId, spawnedAt: Date.now() });
  if (hostPane.zoomed) {
    run("pane.zoom", { pane: hostPane.pane });
  }
  run("pane.split", { direction: "right", pane: hostPane.pane, argv });
  if (!localWin) {
    trackNewPane(cx, tabId, beforeIds, splitSock);
  }
  return { ok: true, mode: "split" };
}
