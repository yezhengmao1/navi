// Review Board v2: gitview-inspired native Herdr Code Review Board.
// Side-by-side & unified syntax-highlighted diff with word-level emphasis,
// inline review note cards & multi-line composer, hash-tracked Viewed state,
// and structured JSON handoff (.herdr-review/latest.json) to Herdr agents.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  focused,
  exec,
  hc,
  readTextFile,
  writeTextFile,
  theme,
  settings,
  props,
  run,
  closeOverlay,
  checking,
  notify,
  window as appWindow,
} from "herdr";
import { Scroller } from "./scroller.js";
import { readable, roleColor, withAlpha } from "./highlight.js";
import { buildDisplayItems, buildSidebarFileRows, buildSplitRows, displayColumns, parseDiff } from "./diffmodel.js";
import {
  SEVERITIES,
  icon,
  iconButton,
  keyFooter,
  letter,
  lineCounts,
  noteLinesLabel,
  pathLabel,
  pill,
  segmented,
  severityColor,
  severityLabel,
  spinner,
} from "./chrome.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const countLines = (text) => (text ? text.split("\n").length - Number(text.endsWith("\n")) : 0);
const rowHeight = (size) => Math.max(20, Math.ceil(size * 1.62));
const charWidth = (size) => size * 0.63;
const NOTE_LINE_H = 17;
const COMPOSER_H = 122;
const FILE_ROW_H = 28;
const SEC_HDR_H = 26;
const NOTE_LIST_ROW_H = 48;

function utf8ToBase64(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alpha[a >> 2];
    out += alpha[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? alpha[((b & 15) << 2) | (c >> 6)] : "=";
    out += i + 2 < bytes.length ? alpha[c & 63] : "=";
  }
  return out;
}

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null && f.terminal
      ? f.terminal.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  const tabIds = new Set((space?.tabs ?? []).map((tb) => tb.id));
  const candidates = [];
  const push = (d) => {
    if (d && !candidates.includes(d)) candidates.push(d);
  };
  push(pane?.cwd);
  push(f?.cwd);
  push(space?.folder);
  for (const p of panes() ?? []) {
    if (tabIds.has(p.tab) && p.cwd) push(p.cwd);
  }
  return {
    cwd: candidates[0] || "",
    candidates,
    on,
    spaceId: space?.id ?? "",
    spaceName: space?.name ?? "",
  };
}

export default class ReviewBoard extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    if (!checking() && this.given.overlay) {
      this.redirected = true;
      const space = spaces().find((s) => s.active);
      const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
      const existing = panes().find((p) => p.mod === "review-board" && tabIds.has(p.tab));
      if (existing) run("tab.select", { id: existing.tab });
      else run("tab.new", { name: "Review", mod: "review-board" });
      closeOverlay(this.given.overlay);
      return;
    }
    this.handle = cx.focus_handle();

    // Preferences
    let savedMode = "split";
    let savedTree = false;
    try {
      const m = localStorage.getItem("herdr.reviewBoard.diffMode");
      if (m === "split" || m === "unified") savedMode = m;
      savedTree = localStorage.getItem("herdr.reviewBoard.tree") === "1";
    } catch {}
    this.diffMode = savedMode; // "split" | "unified"
    this.tree = savedTree;
    this.diffSource = "uncommitted"; // "uncommitted" | "last_commit"
    this.sidebarMode = "files"; // "files" | "notes"

    // Repo & Diff state
    this.files = [];
    this.rows = [];
    this.splitRows = [];
    this.diffCache = new Map();
    this.longest = 0;
    this.gutterChars = 4;
    this.open = null;
    this.root = null;
    this.on = null;
    this.branch = "";
    this.hasHead = true;
    this.loading = false;
    this.loadingStep = "";
    this.diffLoading = false;
    this.busy = false;
    this.error = null;
    this.notice = null; // { kind: "ok" | "err" | "info", text: string }

    // Scrollers & interactive states
    this.diffScroll = new Scroller("rv-diff-scroller", { horizontal: true });
    this.fileScroll = new Scroller("rv-file-scroller");
    this.noteScroll = new Scroller("rv-note-scroller");
    this.collapsed = new Set();
    this.hoverFile = null;
    this.hoverNote = null;
    this.hoverDiff = null; // { index, side }
    this.cursor = 0;
    this.cursorSide = "new"; // "new" | "old"
    this.anchor = null; // index for range selection
    this.draggingSelect = false;
    this.pendingReveal = null; // { kind: "base", index, center, margin } | { kind: "composer", margin }

    // Review state (persisted per [on, root])
    this.comments = [];
    this.reviewedBySource = { uncommitted: new Map(), last_commit: new Map() };
    this.updatedFiles = new Set();
    this.fileFingerprints = new Map();
    this.targetTerminal = "";

    // Inline note composer state
    this.composerOpen = false;
    this.composerAfter = null; // baseRow index, or -1 for top of file/global
    this.composerTarget = null; // { scope, file, side?, line?, end_line?, hunk?, code?, altSide?, altLine?, altEndLine?, altCode? }
    this.draftSeverity = "major";
    this.draftText = "";
    this.typing = false;

    this.composerInput = TextareaState.new({ placeholder: "输入评审意见…（Enter 保存，Shift+Enter 换行，Esc 取消）", rows: 3 });
    this.composerInput.on("change", (_e, cx) => {
      this.draftText = this.composerInput.value();
      cx.notify();
    });
    this.composerInput.on("submit", (_e, cx) => this.saveComposerComment(cx));
    this.composerInput.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.composerInput.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });

    this.handle.focus();
    this.pickDefaultTargetTerminal();
    if (!checking()) {
      this.refresh(cx, true, false);
    }
  }

  // ---- Storage & Viewed State (Content-Hash Tracked) ----

  storageKey(root = this.root, on = this.on) {
    if (!root) return "";
    return `herdr.reviewBoard.v1:${on ?? "local"}:${root}`;
  }

  reviewedMap(source = this.diffSource) {
    if (!this.reviewedBySource[source]) this.reviewedBySource[source] = new Map();
    return this.reviewedBySource[source];
  }

  isReviewed(path, source = this.diffSource) {
    return this.reviewedMap(source).has(path);
  }

  reviewedCountInFiles() {
    const rev = this.reviewedMap();
    let n = 0;
    for (const f of this.files) if (rev.has(f.path)) n++;
    return n;
  }

  loadDraft() {
    const k = this.storageKey();
    if (!k) return;
    try {
      const raw = localStorage.getItem(k);
      if (!raw) {
        this.comments = [];
        this.reviewedBySource = { uncommitted: new Map(), last_commit: new Map() };
        this.updatedFiles = new Set();
        return;
      }
      const data = JSON.parse(raw);
      this.comments = Array.isArray(data.comments) ? data.comments : [];
      const unc = new Map();
      const lc = new Map();
      if (Array.isArray(data.reviewed)) {
        for (const p of data.reviewed) if (typeof p === "string") unc.set(p, "");
      } else if (data.reviewed && typeof data.reviewed === "object") {
        if (data.reviewed.uncommitted && typeof data.reviewed.uncommitted === "object") {
          for (const [p, fp] of Object.entries(data.reviewed.uncommitted)) {
            if (typeof fp === "string") unc.set(p, fp);
          }
        }
        if (data.reviewed.last_commit && typeof data.reviewed.last_commit === "object") {
          for (const [p, fp] of Object.entries(data.reviewed.last_commit)) {
            if (typeof fp === "string") lc.set(p, fp);
          }
        }
      }
      this.reviewedBySource = { uncommitted: unc, last_commit: lc };
      this.updatedFiles = new Set();
    } catch {
      this.comments = [];
      this.reviewedBySource = { uncommitted: new Map(), last_commit: new Map() };
      this.updatedFiles = new Set();
    }
  }

  saveDraft() {
    const k = this.storageKey();
    if (!k) return;
    try {
      const toObj = (m) => {
        const o = {};
        for (const [p, fp] of m.entries()) {
          if (fp !== "__pending__") o[p] = fp;
        }
        return o;
      };
      localStorage.setItem(
        k,
        JSON.stringify({
          comments: this.comments,
          reviewed: {
            uncommitted: toObj(this.reviewedMap("uncommitted")),
            last_commit: toObj(this.reviewedMap("last_commit")),
          },
        }),
      );
    } catch {}
  }

  async computeFingerprints(fileList, source = this.diffSource) {
    const out = new Map();
    if (!this.root || !fileList || fileList.length === 0) return out;
    const git = (args) => exec("git", [...READ, ...args], { cwd: this.root, on: this.on, timeout: 15000 });

    if (source === "last_commit") {
      const rawMap = new Map();
      for (let i = 0; i < fileList.length; i += 80) {
        const chunk = fileList.slice(i, i + 80).map((f) => f.path);
        const r = await git(["diff", "HEAD~1", "HEAD", "--raw", "-z", "--no-renames", "--", ...chunk]).catch(() => null);
        if (r && r.code === 0) {
          const toks = r.stdout.split("\0").filter(Boolean);
          for (let j = 0; j + 1 < toks.length; j += 2) rawMap.set(toks[j + 1], toks[j]);
        }
      }
      for (const f of fileList) {
        const raw = rawMap.get(f.path);
        if (raw !== undefined) out.set(f.path, `lc|${f.status}|${f.add}|${f.del}|${raw}`);
      }
      return out;
    }

    const headMap = new Map();
    const wtMap = new Map();
    const trackedPaths = fileList.filter((f) => !f.fresh).map((f) => f.path);
    const livePaths = fileList.filter((f) => f.status !== "D").map((f) => f.path);

    const headTask = async () => {
      if (!this.hasHead || trackedPaths.length === 0) return;
      for (let i = 0; i < trackedPaths.length; i += 80) {
        const chunk = trackedPaths.slice(i, i + 80);
        const r = await git(["ls-tree", "-z", "HEAD", "--", ...chunk]).catch(() => null);
        if (r && r.code === 0) {
          for (const rec of r.stdout.split("\0")) {
            const tab = rec.indexOf("\t");
            if (tab < 0) continue;
            const meta = rec.slice(0, tab).split(/\s+/);
            const path = rec.slice(tab + 1);
            if (meta.length >= 3) headMap.set(path, `${meta[0]}:${meta[2]}`);
          }
        }
      }
    };

    const wtTask = async () => {
      if (livePaths.length === 0) return;
      if (this.on) {
        const script = [
          'for p in "$@"; do',
          '  if [ -f "$p" ]; then',
          '    h=$(git --no-optional-locks hash-object -- "$p" 2>/dev/null || echo err)',
          '    printf "f:%s\\t%s\\n" "$h" "$p"',
          '  elif [ -d "$p" ]; then',
          '    if git -C "$p" --no-optional-locks rev-parse --git-dir >/dev/null 2>&1; then',
          '      h=$(git -C "$p" --no-optional-locks rev-parse HEAD 2>/dev/null || echo dir)',
          '      d=$(git -C "$p" --no-optional-locks status --porcelain 2>/dev/null | cksum | tr " " ":")',
          '      printf "sm:%s:%s\\t%s\\n" "$h" "$d" "$p"',
          '    else',
          '      d=$(git --no-optional-locks ls-files --others --exclude-standard -- "$p" 2>/dev/null | cksum | tr " " ":")',
          '      printf "ud:%s\\t%s\\n" "$d" "$p"',
          '    fi',
          '  else',
          '    printf "gone\\t%s\\n" "$p"',
          '  fi',
          'done',
        ].join("\n");
        for (let i = 0; i < livePaths.length; i += 60) {
          const chunk = livePaths.slice(i, i + 60);
          const r = await exec("sh", ["-c", script, "_", ...chunk], { cwd: this.root, on: this.on, timeout: 15000 }).catch(() => null);
          if (r && r.code === 0) {
            for (const line of r.stdout.split("\n")) {
              const tab = line.indexOf("\t");
              if (tab < 0) continue;
              wtMap.set(line.slice(tab + 1), line.slice(0, tab));
            }
          }
        }
      } else {
        await Promise.all(
          livePaths.map(async (p) => {
            if (p.endsWith("/")) {
              const r = await git(["ls-files", "--others", "--exclude-standard", "--", p]).catch(() => null);
              if (r && r.code === 0) {
                let h = 2166136261;
                for (let idx = 0; idx < r.stdout.length; idx++) h = Math.imul(h ^ r.stdout.charCodeAt(idx), 16777619);
                wtMap.set(p, `ud:${(h >>> 0).toString(16)}:${r.stdout.length}`);
              }
              return;
            }
            const r = await git(["hash-object", "--", p]).catch(() => null);
            if (r && r.code === 0 && r.stdout.trim()) {
              wtMap.set(p, `f:${r.stdout.trim()}`);
            } else {
              const sm = await exec("git", [...READ, "-C", p, "rev-parse", "HEAD"], { cwd: this.root, timeout: 10000 }).catch(() => null);
              if (sm && sm.code === 0 && sm.stdout.trim()) {
                const st = await exec("git", [...READ, "-C", p, "status", "--porcelain"], { cwd: this.root, timeout: 10000 }).catch(() => null);
                wtMap.set(p, `sm:${sm.stdout.trim()}:${st?.stdout?.length ?? 0}`);
              } else {
                wtMap.set(p, "gone");
              }
            }
          }),
        );
      }
    };

    await Promise.all([headTask(), wtTask()]);
    for (const f of fileList) {
      const wt = f.status === "D" ? "del" : wtMap.get(f.path);
      if (wt === undefined) continue;
      const hd = headMap.get(f.path) || "";
      out.set(f.path, `uc|${f.status}|${f.add}|${f.del}|h=${hd}|w=${wt}`);
    }
    return out;
  }

  async reconcileReviewed(files, locKey, source) {
    const rev = this.reviewedMap(source);
    let dirty = false;
    const currentSet = new Set(files.map((f) => f.path));
    for (const p of Array.from(rev.keys())) {
      if (!currentSet.has(p)) {
        rev.delete(p);
        this.updatedFiles.delete(p);
        dirty = true;
      }
    }
    const toCheck = files.filter((f) => rev.has(f.path));
    if (toCheck.length === 0) {
      if (dirty) this.saveDraft();
      return [];
    }
    const fpMap = await this.computeFingerprints(toCheck, source);
    if (this.locKey !== locKey) return [];
    const invalidated = [];
    for (const f of toCheck) {
      const curFp = fpMap.get(f.path);
      if (!curFp) continue;
      this.fileFingerprints.set(f.path, curFp);
      const savedFp = rev.get(f.path);
      if (!savedFp || savedFp === "__pending__") {
        rev.set(f.path, curFp);
        dirty = true;
      } else if (savedFp !== curFp) {
        rev.delete(f.path);
        this.updatedFiles.add(f.path);
        invalidated.push(f.path);
        dirty = true;
      } else {
        this.updatedFiles.delete(f.path);
      }
    }
    if (dirty) this.saveDraft();
    return invalidated;
  }

  // ---- Agent Targets ----

  availableTargets() {
    const space = spaces().find((s) => s.active);
    const tabIds = new Set((space?.tabs ?? []).map((tb) => tb.id));
    const allAgents = agents() ?? [];
    const spaceAgents = allAgents.filter((a) => a.space === space?.id);
    const out = [];
    const seen = new Set();
    for (const a of spaceAgents) {
      if (!a.address || seen.has(a.address)) continue;
      seen.add(a.address);
      const shortId = a.address.includes("/") ? a.address.split("/").pop() : a.address;
      const label = String(a.pane_name || a.title || shortId).replace(/^π\s*-\s*/, "").trim() || shortId;
      out.push({ address: a.address, label, status: a.status || "idle", isAgent: true });
    }
    for (const p of panes() ?? []) {
      if (!p.terminal || !tabIds.has(p.tab) || seen.has(p.terminal)) continue;
      seen.add(p.terminal);
      const shortId = p.terminal.includes("/") ? p.terminal.split("/").pop() : p.terminal;
      const label = String(p.name || p.title || shortId).replace(/^π\s*-\s*/, "").trim() || shortId;
      out.push({ address: p.terminal, label, status: p.status || "idle", isAgent: Boolean(p.app) });
    }
    return out;
  }

  pickDefaultTargetTerminal() {
    const list = this.availableTargets();
    const f = focused();
    if (f?.terminal && list.some((x) => x.address === f.terminal)) {
      this.targetTerminal = f.terminal;
      return;
    }
    if (!this.targetTerminal || !list.some((x) => x.address === this.targetTerminal)) {
      this.targetTerminal = list[0]?.address ?? "";
    }
  }

  // ---- Git Refresh & Diff Loading ----

  baseRows() {
    return this.diffMode === "split" ? this.splitRows : this.rows;
  }

  setLines(lines, filePath = this.open) {
    this.rows = parseDiff(lines, filePath);
    this.splitRows = buildSplitRows(this.rows);
    this.longest = Math.max(0, ...this.rows.map((r) => displayColumns(r.text)));
    this.gutterChars = Math.max(4, String(Math.max(0, ...this.rows.map((r) => Math.max(r.number ?? 0, r.oldNumber ?? 0)))).length);
    const base = this.baseRows();
    const firstChange = base.findIndex((r) =>
      this.diffMode === "split"
        ? r.kind === "pair" && (r.left?.kind === "-" || r.right?.kind === "+")
        : r.kind === "+" || r.kind === "-",
    );
    this.cursor = firstChange >= 0 ? firstChange : 0;
    this.anchor = null;
    this.diffScroll.resetX();
    this.diffScroll.resetTop();
    if (firstChange > 6) this.pendingReveal = { kind: "base", index: firstChange, center: true, margin: 0 };
  }

  setDiffMode(mode, cx) {
    if (this.diffMode === mode) return;
    this.diffMode = mode;
    this.closeComposer(cx, false);
    this.anchor = null;
    this.cursor = Math.min(this.cursor, Math.max(0, this.baseRows().length - 1));
    this.diffScroll.resetX();
    try {
      localStorage.setItem("herdr.reviewBoard.diffMode", mode);
    } catch {}
    cx.notify();
  }

  toggleTree(cx) {
    this.tree = !this.tree;
    try {
      localStorage.setItem("herdr.reviewBoard.tree", this.tree ? "1" : "0");
    } catch {}
    cx.notify();
  }

  toggleDiffSource(cx) {
    this.diffSource = this.diffSource === "uncommitted" ? "last_commit" : "uncommitted";
    this.open = null;
    this.closeComposer(cx, false);
    this.refresh(cx, true, true);
  }

  refresh(cx, force = false, notifyStart = true) {
    const loc = location();
    const locKey = JSON.stringify([loc.on, loc.cwd, this.diffSource]);
    if (!force && this.loading) return;
    this.diffCache.clear();
    this.locKey = locKey;
    if (!loc.cwd) {
      this.root = null;
      this.files = [];
      this.setLines([], "");
      this.error = "当前聚焦的 Pane 没有工作目录";
      if (notifyStart) cx.notify();
      return;
    }

    this.loading = true;
    this.loadingStep = `正在定位仓库 (${loc.on || "local"})…`;
    this.error = null;
    if (notifyStart) cx.notify();

    cx.spawn(async (cx) => {
      try {
        let top = { code: 1, stdout: "", stderr: "" };
        let lastErr = "";
        for (const cand of loc.candidates) {
          try {
            const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: cand, on: loc.on, timeout: 15000 });
            if (this.locKey !== locKey) return;
            if (r.code === 0 && r.stdout.trim()) {
              top = r;
              break;
            }
            if (r.stderr) lastErr = r.stderr.trim();
          } catch (err) {
            lastErr = String(err?.message || err);
          }
        }
        if (this.locKey !== locKey) return;
        if (top.code !== 0) {
          this.root = null;
          this.files = [];
          this.setLines([], "");
          this.error = `当前目录不是 Git 仓库（${loc.cwd}${lastErr ? `: ${lastErr}` : ""}）`;
          return;
        }
        const root = top.stdout.trim();
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on: loc.on, timeout: 25000 });
        const repoChanged = root !== this.root || loc.on !== this.on;
        this.root = root;
        this.on = loc.on;
        if (repoChanged) {
          this.open = null;
          this.closeComposer(cx, false);
          this.loadDraft();
        }
        this.loadingStep = "正在扫描 Git 改动…";
        cx.notify();

        const files = [];
        if (this.diffSource === "last_commit") {
          const [br, chk] = await Promise.all([
            git(["rev-parse", "--abbrev-ref", "HEAD"]),
            git(["rev-parse", "--verify", "HEAD~1"]),
          ]);
          if (this.locKey !== locKey) return;
          this.branch = br.code === 0 ? br.stdout.trim() : "";
          if (chk.code !== 0) {
            this.files = [];
            this.setLines([], "");
            this.error = "仓库还没有足够提交（缺少 HEAD~1）";
            return;
          }
          const [nsRes, stRes] = await Promise.all([
            git(["diff", "HEAD~1", "HEAD", "--numstat", "-z", "--no-renames"]),
            git(["diff", "HEAD~1", "HEAD", "--name-status", "-z", "--no-renames"]),
          ]);
          if (nsRes.code !== 0) throw new Error(nsRes.stderr);
          const stats = {};
          for (const entry of nsRes.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t");
            stats[path] = { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
          }
          const tokens = stRes.stdout.split("\0").filter(Boolean);
          for (let i = 0; i + 1 < tokens.length; i += 2) {
            const status = tokens[i][0] || "M";
            const path = tokens[i + 1];
            files.push({ path, status, fresh: false, ...(stats[path] ?? { add: 0, del: 0 }) });
          }
          this.hasHead = true;
        } else {
          const [br, st] = await Promise.all([
            git(["rev-parse", "--abbrev-ref", "HEAD"]),
            git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"]),
          ]);
          if (this.locKey !== locKey) return;
          this.branch = br.code === 0 ? br.stdout.trim() : "";
          if (st.code !== 0) throw new Error(st.stderr);
          const entries = st.stdout.split("\0").filter(Boolean).slice(0, 1000);
          const tracked = entries.some((e) => !e.startsWith("??"));
          const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
          this.hasHead = hasHead;
          const stats = {};
          const results = !tracked
            ? []
            : hasHead
              ? [await git(["diff", "HEAD", "--numstat", "-z", "--no-renames"])]
              : await Promise.all([
                  git(["diff", "--cached", "--numstat", "-z", "--no-renames"]),
                  git(["diff", "--numstat", "-z", "--no-renames"]),
                ]);
          for (const res of results) {
            if (res.code !== 0) throw new Error(res.stderr);
            for (const entry of res.stdout.split("\0")) {
              const [a, d, ...parts] = entry.split("\t");
              if (!parts.length) continue;
              const path = parts.join("\t");
              const old = stats[path] ?? { add: 0, del: 0 };
              stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
            }
          }
          for (const entry of entries) {
            const xy = entry.slice(0, 2);
            const path = entry.slice(3);
            const fresh = xy === "??";
            const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
            const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
            files.push({ path, status: s, fresh, ...(stats[path] ?? { add: 0, del: 0 }) });
          }
          files.sort((a, b) => Number(a.fresh) - Number(b.fresh) || Number(a.path.endsWith("/")) - Number(b.path.endsWith("/")));
        }

        if (this.locKey !== locKey) return;
        this.files = files;
        this.fileFingerprints = new Map();
        const invalidated = await this.reconcileReviewed(files, locKey, this.diffSource);
        if (this.locKey !== locKey) return;
        if (invalidated.length > 0) {
          const preview = invalidated.slice(0, 2).map((p) => p.split("/").pop()).join("、");
          this.notice = {
            kind: "info",
            text: `检测到 ${invalidated.length} 个已阅文件有新修改，已自动取消已阅：${preview}${invalidated.length > 2 ? " 等" : ""}`,
          };
        }
        if (this.open && !files.some((f) => f.path === this.open)) {
          this.open = null;
          this.setLines([], "");
        }
        if (!this.open && files.length > 0) {
          this.open = (
            files.find((f) => !this.isReviewed(f.path) && this.updatedFiles.has(f.path)) ||
            files.find((f) => !this.isReviewed(f.path)) ||
            files[0]
          ).path;
        }
        this.pickDefaultTargetTerminal();
        if (this.open) {
          this.diffLoading = true;
          this.loadingStep = "正在加载 Diff…";
          cx.notify();
          await this.loadDiff(this.open, locKey);
        } else {
          this.setLines([], "");
        }
      } catch (e) {
        if (this.locKey === locKey) this.error = String(e?.message || e);
      } finally {
        if (this.locKey === locKey) {
          this.loading = false;
          this.diffLoading = false;
          this.loadingStep = "";
        }
        cx.notify();
      }
    });
  }

  async loadDiff(path, locKey, jumpLine = null, jumpSide = "new") {
    const file = this.files.find((f) => f.path === path);
    if (!file || !this.root) return;
    let lines;
    if (this.diffSource === "last_commit") {
      const r = await exec("git", [...READ, "diff", "HEAD~1", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color", "--", path], {
        cwd: this.root,
        on: this.on,
        timeout: 25000,
      });
      if (r.code !== 0) throw new Error(r.stderr);
      const rawText = r.stdout.replace(/\n$/, "");
      const all = rawText ? rawText.split("\n") : [];
      const first = all.findIndex((l) => l.startsWith("@@"));
      lines = first >= 0 ? all.slice(first) : all.length > 0 ? all : [file.binary ? "Binary file changed" : "No text diff available"];
    } else if (file.fresh && path.endsWith("/")) {
      const r = await exec("git", [...READ, "ls-files", "--others", "--exclude-standard", "--", path], {
        cwd: this.root,
        on: this.on,
        timeout: 15000,
      }).catch(() => ({ code: 1, stdout: "" }));
      const items = r.code === 0 ? r.stdout.split("\n").filter(Boolean) : [];
      if (items.length === 0) {
        lines = [`@@ -0,0 +1,1 @@ 未跟踪目录: ${path}`, " (空目录或文件列表不可读)"];
      } else {
        const shown = items.slice(0, 200);
        lines = [
          `@@ -0,0 +1,${shown.length} @@ 未跟踪目录 (${items.length} 个文件${items.length > 200 ? "，仅展示前 200 项" : ""})`,
          ...shown.map((f) => `+${f}`),
        ];
      }
    } else if (file.fresh || (!this.hasHead && file.status === "A")) {
      const text = await readTextFile(`${this.root}/${path}`, { on: this.on }).catch(() => null);
      if (text === null) lines = ["无法预览此文件（二进制、过大或不可读）"];
      else if (text.includes("\0")) lines = ["Binary file · no text diff"];
      else {
        file.add = countLines(text);
        lines = [
          `@@ -0,0 +1,${file.add} @@`,
          ...text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500).map((l) => `+${l}`),
        ];
      }
    } else {
      const r = await exec(
        "git",
        [...READ, "diff", ...(this.hasHead ? ["HEAD"] : []), "--no-ext-diff", "--no-textconv", "--no-color", "--", path],
        { cwd: this.root, on: this.on, timeout: 25000 },
      );
      if (r.code !== 0) throw new Error(r.stderr);
      const rawText = r.stdout.replace(/\n$/, "");
      const all = rawText ? rawText.split("\n") : [];
      const first = all.findIndex((l) => l.startsWith("@@"));
      lines = first >= 0 ? all.slice(first) : all.length > 0 ? all : [file.binary ? "Binary file changed" : "No text diff available"];
    }
    if (this.locKey === locKey && this.open === path) {
      this.setLines(
        lines.slice(0, 2000).map((l) => (l.length > 4000 ? l.slice(0, 4000) + "… (line truncated)" : l)),
        path,
      );
      const cacheKey = `${this.diffSource}|${path}`;
      if (this.diffCache.size >= 25) {
        const firstKey = this.diffCache.keys().next().value;
        if (firstKey !== undefined) this.diffCache.delete(firstKey);
      }
      this.diffCache.set(cacheKey, {
        rows: this.rows,
        splitRows: this.splitRows,
        longest: this.longest,
        gutterChars: this.gutterChars,
      });
      if (jumpLine !== null) this.jumpToLine(jumpLine, jumpSide);
    }
  }

  pickFile(path, cx, { jumpLine = null, jumpSide = "new" } = {}) {
    if (this.open === path && !this.diffLoading && this.rows.length > 0) {
      if (jumpLine !== null) this.jumpToLine(jumpLine, jumpSide);
      cx.notify();
      return;
    }
    const cacheKey = `${this.diffSource}|${path}`;
    const cached = this.diffCache.get(cacheKey);
    if (cached) {
      this.open = path;
      this.diffLoading = false;
      this.closeComposer(cx, false);
      this.rows = cached.rows;
      this.splitRows = cached.splitRows;
      this.longest = cached.longest;
      this.gutterChars = cached.gutterChars;
      this.cursor = 0;
      this.anchor = null;
      this.diffScroll.resetTop();
      this.diffScroll.resetX();
      if (jumpLine !== null) this.jumpToLine(jumpLine, jumpSide);
      cx.notify();
      return;
    }
    this.open = path;
    this.diffLoading = true;
    this.closeComposer(cx, false);
    const locKey = this.locKey;
    cx.spawn(async (cx) => {
      try {
        await this.loadDiff(path, locKey, jumpLine, jumpSide);
      } catch (e) {
        if (this.locKey === locKey && this.open === path) {
          this.setLines([`无法加载 diff: ${e?.message || e}`], path);
        }
      } finally {
        if (this.locKey === locKey && this.open === path) {
          this.diffLoading = false;
        }
        cx.notify();
      }
    });
    cx.notify();
  }

  stepFile(delta, cx) {
    const ordered = buildSidebarFileRows(this.files, {
      reviewedMap: this.reviewedMap(),
      updatedFiles: this.updatedFiles,
      tree: this.tree,
      collapsed: new Set(),
    }).filter((r) => r.kind === "file");
    if (!ordered.length) return;
    const at = ordered.findIndex((r) => r.file.path === this.open);
    const next = at < 0 ? ordered[0] : ordered[(at + delta + ordered.length) % ordered.length];
    if (next) this.pickFile(next.file.path, cx);
  }

  jumpToLine(lineNum, side = "new") {
    const base = this.baseRows();
    const idx = base.findIndex((r) => {
      if (this.diffMode === "split" && r.kind === "pair") {
        if (side === "old" && r.left?.number === lineNum) return true;
        if (side === "new" && r.right?.number === lineNum) return true;
        return r.right?.number === lineNum || r.left?.number === lineNum;
      }
      if (side === "old" && (r.side === "old" ? r.number === lineNum : r.oldNumber === lineNum)) return true;
      return r.number === lineNum;
    });
    if (idx >= 0) {
      this.cursor = idx;
      this.cursorSide = side;
      this.anchor = null;
      this.pendingReveal = { kind: "base", index: idx, center: true, margin: 0 };
    }
  }

  // ---- Selection & Inline Composer ----

  selectionRange() {
    if (this.anchor === null) return null;
    const a = Math.min(this.anchor, this.cursor);
    const b = Math.max(this.anchor, this.cursor);
    return [a, b];
  }

  buildLineTargetFromRange(a, b, preferSide = this.cursorSide) {
    const base = this.baseRows();
    const nums = [];
    const altNums = [];
    const snippets = [];
    const altSnippets = [];
    let hunk = "";
    let chosenSide = preferSide;

    if (this.diffMode === "split") {
      // Decide side: preferSide if any row in [a,b] has it, else fallback to the other side
      let hasPrefer = false;
      for (let i = a; i <= b; i++) {
        const r = base[i];
        if (!r || r.kind !== "pair") continue;
        if (preferSide === "old" && r.left) hasPrefer = true;
        if (preferSide === "new" && r.right) hasPrefer = true;
      }
      if (!hasPrefer) chosenSide = preferSide === "old" ? "new" : "old";
      for (let i = a; i <= b; i++) {
        const r = base[i];
        if (!r || r.kind !== "pair") continue;
        if (!hunk && r.hunk) hunk = r.hunk;
        const primary = chosenSide === "old" ? r.left : r.right;
        const other = chosenSide === "old" ? r.right : r.left;
        if (primary && primary.number !== undefined) {
          nums.push(primary.number);
          if (snippets.length < 10) snippets.push((primary.raw ?? primary.text ?? "").trim());
        }
        if (other && other.number !== undefined) {
          altNums.push(other.number);
          if (altSnippets.length < 10) altSnippets.push((other.raw ?? other.text ?? "").trim());
        }
      }
    } else {
      for (let i = a; i <= b; i++) {
        const r = base[i];
        if (!r || r.kind === "@" || r.kind === "" || r.number === undefined) continue;
        if (!hunk && r.hunk) hunk = r.hunk;
        if (nums.length === 0) chosenSide = r.side || "new";
        nums.push(r.number);
        if (snippets.length < 10) snippets.push((r.raw ?? r.text ?? "").trim());
      }
    }

    if (nums.length === 0) return null;
    const startLine = Math.min(...nums);
    const endLine = Math.max(...nums);
    const altSide = chosenSide === "old" ? "new" : "old";
    return {
      scope: "line",
      file: this.open,
      side: chosenSide,
      line: startLine,
      end_line: endLine,
      hunk,
      code: snippets.join("\n").slice(0, 400),
      altSide: altNums.length > 0 ? altSide : undefined,
      altLine: altNums.length > 0 ? Math.min(...altNums) : undefined,
      altEndLine: altNums.length > 0 ? Math.max(...altNums) : undefined,
      altCode: altNums.length > 0 ? altSnippets.join("\n").slice(0, 400) : undefined,
    };
  }

  openLineComposer(cx, rowIndex = this.cursor, preferSide = this.cursorSide) {
    if (!this.open) return;
    const sel = this.selectionRange();
    const a = sel && rowIndex >= sel[0] && rowIndex <= sel[1] ? sel[0] : rowIndex;
    const b = sel && rowIndex >= sel[0] && rowIndex <= sel[1] ? sel[1] : rowIndex;
    const target = this.buildLineTargetFromRange(a, b, preferSide);
    if (!target) return;
    this.composerTarget = target;
    this.composerAfter = b;
    this.composerOpen = true;
    this.draftText = "";
    this.composerInput.set_value("");
    this.composerInput.focus();
    this.pendingReveal = { kind: "composer", margin: 24 };
    cx.notify();
  }

  openFileComposer(cx) {
    if (!this.open) return;
    this.composerTarget = { scope: "file", file: this.open };
    this.composerAfter = -1;
    this.composerOpen = true;
    this.draftText = "";
    this.composerInput.set_value("");
    this.composerInput.focus();
    this.diffScroll.reveal(0, { margin: 8 });
    cx.notify();
  }

  openGlobalComposer(cx) {
    this.composerTarget = { scope: "global", file: "" };
    this.composerAfter = -1;
    this.composerOpen = true;
    this.draftText = "";
    this.composerInput.set_value("");
    this.composerInput.focus();
    this.diffScroll.reveal(0, { margin: 8 });
    cx.notify();
  }

  flipComposerSide(cx) {
    const t = this.composerTarget;
    if (!t || t.scope !== "line" || !t.altSide || t.altLine === undefined) return;
    this.composerTarget = {
      scope: "line",
      file: t.file,
      side: t.altSide,
      line: t.altLine,
      end_line: t.altEndLine ?? t.altLine,
      hunk: t.hunk,
      code: t.altCode || "",
      altSide: t.side,
      altLine: t.line,
      altEndLine: t.end_line,
      altCode: t.code,
    };
    cx.notify();
  }

  closeComposer(cx, notifyAfter = true) {
    if (!this.composerOpen) return;
    this.composerOpen = false;
    this.composerAfter = null;
    this.composerTarget = null;
    this.draftText = "";
    this.composerInput.set_value("");
    this.typing = false;
    this.handle.focus();
    if (notifyAfter && cx) cx.notify();
  }

  saveComposerComment(cx) {
    const text = (this.composerInput.value() ?? this.draftText ?? "").trim();
    if (!text) return;
    const target = this.composerTarget ?? (this.open ? { scope: "file", file: this.open } : { scope: "global", file: "" });
    const nextId = `r${this.comments.length + 1}_${Date.now().toString(36).slice(-3)}`;
    const entry = {
      id: nextId,
      severity: this.draftSeverity,
      scope: target.scope,
      file: target.file || undefined,
      side: target.side || undefined,
      line: target.line ?? undefined,
      end_line: target.end_line !== undefined && target.end_line !== target.line ? target.end_line : undefined,
      hunk: target.hunk || undefined,
      code: target.code || undefined,
      comment: text,
      created_at: new Date().toISOString(),
    };
    this.comments = [...this.comments, entry];
    this.saveDraft();
    this.anchor = null;
    this.closeComposer(cx, false);
    this.notice = { kind: "ok", text: `已添加第 ${this.comments.length} 条意见（${noteLinesLabel(entry)}）` };
    cx.notify();
  }

  removeComment(id, cx) {
    this.comments = this.comments.filter((c) => c.id !== id);
    this.saveDraft();
    cx.notify();
  }

  clearComments(cx) {
    this.comments = [];
    this.saveDraft();
    this.notice = { kind: "ok", text: "已清空全部待发意见" };
    cx.notify();
  }

  // ---- Viewed Toggle (Content-Hash Backed) ----

  toggleReviewed(path, cx) {
    if (!path) return;
    const source = this.diffSource;
    const rev = this.reviewedMap(source);
    if (rev.has(path)) {
      rev.delete(path);
      this.saveDraft();
      cx.notify();
      return;
    }
    this.updatedFiles.delete(path);
    const cachedFp = this.fileFingerprints.get(path);
    if (cachedFp) {
      rev.set(path, cachedFp);
      this.saveDraft();
      cx.notify();
      return;
    }
    rev.set(path, "__pending__");
    cx.notify();
    const file = this.files.find((f) => f.path === path);
    const locKey = this.locKey;
    if (!file) {
      rev.set(path, "");
      this.saveDraft();
      return;
    }
    cx.spawn(async () => {
      const fpMap = await this.computeFingerprints([file], source).catch(() => new Map());
      if (this.locKey !== locKey) return;
      const curRev = this.reviewedMap(source);
      if (curRev.get(path) === "__pending__") {
        const fp = fpMap.get(path) || "";
        if (fp) this.fileFingerprints.set(path, fp);
        curRev.set(path, fp);
        this.saveDraft();
      }
    });
  }

  // ---- JSON Export & Agent Handoff ----

  buildPayload() {
    const verdict = this.comments.some((c) => c.severity === "blocker" || c.severity === "major")
      ? "request_changes"
      : this.comments.length > 0
        ? "comment"
        : "approve";
    return {
      schema: "herdr-review/v1",
      created_at: new Date().toISOString(),
      repo: this.root || "",
      machine: this.on || "local",
      branch: this.branch || "",
      base_ref: this.diffSource === "last_commit" ? "HEAD~1..HEAD" : "HEAD",
      verdict,
      reviewed_files: this.files.filter((f) => this.isReviewed(f.path)).map((f) => f.path),
      changed_files: this.files.map((f) => ({ path: f.path, status: f.status, add: f.add, del: f.del })),
      comments: this.comments.map((c, idx) => ({
        id: `c${idx + 1}`,
        severity: c.severity,
        scope: c.scope,
        ...(c.file ? { file: c.file } : {}),
        ...(c.side ? { side: c.side } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.end_line !== undefined && c.end_line !== c.line ? { end_line: c.end_line } : {}),
        ...(c.hunk ? { hunk: c.hunk } : {}),
        ...(c.code ? { code: c.code } : {}),
        comment: c.comment,
      })),
    };
  }

  async persistJSONToRepo(jsonStr) {
    if (!this.root) throw new Error("未检测到 Git 仓库目录");
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const relLatest = ".herdr-review/latest.json";
    const relStamped = `.herdr-review/review-${ts}.json`;
    const rootClean = this.root.replace(/[\\/]+$/, "");
    const absLatest = `${rootClean}/${relLatest}`;

    if (this.on) {
      const b64 = utf8ToBase64(jsonStr);
      const script = [
        'set -e',
        'ROOT="$1"; TS="$2"; B64="$3"',
        'mkdir -p "$ROOT/.herdr-review"',
        'printf "%s" "$B64" | (base64 -d 2>/dev/null || base64 -D) > "$ROOT/.herdr-review/latest.json"',
        'cp "$ROOT/.herdr-review/latest.json" "$ROOT/.herdr-review/review-$TS.json"',
        'GDIR=$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null || echo "$ROOT/.git")',
        'case "$GDIR" in /*) ;; *) GDIR="$ROOT/$GDIR" ;; esac',
        'mkdir -p "$GDIR/info"',
        'if ! grep -qxF ".herdr-review/" "$GDIR/info/exclude" 2>/dev/null; then printf "\\n.herdr-review/\\n" >> "$GDIR/info/exclude"; fi',
      ].join("\n");
      const r = await exec("sh", ["-c", script, "_", rootClean, ts, b64], { cwd: rootClean, on: this.on, timeout: 15000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim());
      return { absLatest, relLatest, relStamped };
    }

    const isWin = appWindow?.()?.platform === "windows" || /^[a-z]:/i.test(rootClean);
    const reviewDir = isWin ? `${rootClean.replace(/\//g, "\\")}\\.herdr-review` : `${rootClean}/.herdr-review`;
    if (isWin) await exec("cmd", ["/c", "if", "not", "exist", reviewDir, "mkdir", reviewDir]);
    else await exec("mkdir", ["-p", reviewDir]);
    const existingLatest = await readTextFile(absLatest).catch(() => null);
    await writeTextFile(absLatest, jsonStr, existingLatest);
    await writeTextFile(`${rootClean}/${relStamped}`, jsonStr, null).catch(() => {});

    try {
      const gdirRes = await exec("git", ["rev-parse", "--git-common-dir"], { cwd: rootClean });
      if (gdirRes.code === 0) {
        let gdir = gdirRes.stdout.trim();
        if (!/^([a-z]:[\\/]|\/)/i.test(gdir)) gdir = `${rootClean}/${gdir}`;
        const excludePath = `${gdir.replace(/[\\/]+$/, "")}/info/exclude`;
        const curEx = await readTextFile(excludePath).catch(() => null);
        if (curEx !== null && !curEx.split(/\r?\n/).some((l) => l.trim() === ".herdr-review/")) {
          const nextEx = curEx.endsWith("\n") ? `${curEx}.herdr-review/\n` : `${curEx}\n.herdr-review/\n`;
          await writeTextFile(excludePath, nextEx, curEx);
        }
      }
    } catch {}
    return { absLatest, relLatest, relStamped };
  }

  copyJSON(cx) {
    const jsonStr = JSON.stringify(this.buildPayload(), null, 2) + "\n";
    cx.write_to_clipboard(jsonStr);
    this.notice = { kind: "ok", text: `已复制 Review JSON 到剪贴板（${this.comments.length} 条意见）` };
    cx.notify();
  }

  saveOnly(cx) {
    if (this.busy) return;
    if (this.comments.length === 0) {
      this.notice = { kind: "err", text: "还没有添加任何 Review 意见" };
      cx.notify();
      return;
    }
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const jsonStr = JSON.stringify(this.buildPayload(), null, 2) + "\n";
        const saved = await this.persistJSONToRepo(jsonStr);
        cx.write_to_clipboard(saved.absLatest);
        this.notice = { kind: "ok", text: `已保存到 ${saved.relLatest}（路径已复制，不污染 git status）` };
      } catch (e) {
        this.notice = { kind: "err", text: `保存 JSON 失败: ${e?.message || e}` };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  saveAndSend(cx) {
    if (this.busy) return;
    if (this.comments.length === 0) {
      this.notice = { kind: "err", text: "请先添加至少一条 Review 意见" };
      cx.notify();
      return;
    }
    this.pickDefaultTargetTerminal();
    if (!this.targetTerminal) {
      this.notice = { kind: "err", text: "当前 Space 没有可发送的终端/Agent，请先点「保存」或「复制」" };
      cx.notify();
      return;
    }
    this.busy = true;
    this.notice = null;
    cx.notify();

    const target = this.targetTerminal;
    const payload = this.buildPayload();
    const jsonStr = JSON.stringify(payload, null, 2) + "\n";
    const overlayId = this.given.overlay;

    cx.spawn(async (cx) => {
      try {
        const saved = await this.persistJSONToRepo(jsonStr);
        const blockerCount = payload.comments.filter((c) => c.severity === "blocker").length;
        const promptLines = [
          `请阅读代码 Review 意见 JSON 文件：${saved.absLatest}`,
          `（结论: ${payload.verdict}，共 ${payload.comments.length} 条意见${blockerCount ? `，含 ${blockerCount} 条阻断项` : ""}）`,
          "请按 severity 优先级逐条检查并修改代码，跑完相关验证后，按意见 id（c1, c2...）逐条汇报修改结果。",
        ];
        const r = await hc(["send", target, promptLines.join("\n")]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `hc send exit ${r.code}`).trim());

        const sentCount = payload.comments.length;
        // Auto-clear sent comments while keeping content-hashed Viewed marks intact
        this.comments = [];
        this.closeComposer(cx, false);
        this.saveDraft();

        notify({
          title: "Review 意见已发送给 Agent",
          body: `已写入 ${saved.relLatest} 并投递给 ${target}（已清空本轮 ${sentCount} 条意见）`,
          level: "success",
        });
        this.notice = { kind: "ok", text: `已保存 ${saved.relLatest} 并交给 ${target}，本轮意见已自动清空` };
        if (overlayId) closeOverlay(overlayId);
      } catch (e) {
        this.notice = { kind: "err", text: `发送失败: ${e?.message || e}` };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  dockAsTab() {
    run("tab.new", { mod: "review-board", name: "Review" });
    if (this.given.overlay) closeOverlay(this.given.overlay);
  }

  dismissOverlay() {
    if (this.given?.overlay) closeOverlay(this.given.overlay);
  }

  close() {
    this.composerInput?.release();
    this.composerInput = null;
  }

  // ---- Keyboard Handling (gitview-style keys) ----

  moveCursor(delta, cx) {
    const n = this.baseRows().length;
    if (!n) return;
    if (delta === -Infinity) this.cursor = 0;
    else if (delta === Infinity) this.cursor = n - 1;
    else this.cursor = Math.max(0, Math.min(n - 1, this.cursor + delta));
    this.pendingReveal = { kind: "base", index: this.cursor, center: false, margin: 40 };
    cx.notify();
  }

  onKeyDown(e, cx) {
    const key = e.key;
    const mod = e.modifiers?.control || e.modifiers?.platform || e.modifiers?.alt;

    if (key === "escape") {
      if (this.composerOpen) {
        this.closeComposer(cx, true);
        cx.stop_propagation();
        return;
      }
      if (this.typing) {
        this.typing = false;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.anchor !== null) {
        this.anchor = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.sidebarMode === "notes") {
        this.sidebarMode = "files";
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.given.overlay) {
        this.dismissOverlay();
        cx.stop_propagation();
      }
      return;
    }

    if (this.typing || this.composerOpen || mod) return;

    const shift = Boolean(e.modifiers?.shift);
    if (key === "j" && shift) { this.stepFile(1, cx); cx.stop_propagation(); return; }
    if (key === "k" && shift) { this.stepFile(-1, cx); cx.stop_propagation(); return; }
    if (key === "j" || key === "down") { this.moveCursor(1, cx); cx.stop_propagation(); return; }
    if (key === "k" || key === "up") { this.moveCursor(-1, cx); cx.stop_propagation(); return; }
    if (key === "pagedown" || key === "space") { this.moveCursor(18, cx); cx.stop_propagation(); return; }
    if (key === "pageup") { this.moveCursor(-18, cx); cx.stop_propagation(); return; }
    if (key === "g" && !shift) { this.moveCursor(-Infinity, cx); cx.stop_propagation(); return; }
    if ((key === "g" && shift) || key === "end") { this.moveCursor(Infinity, cx); cx.stop_propagation(); return; }
    if (key === "home") { this.moveCursor(-Infinity, cx); cx.stop_propagation(); return; }
    if (key === "v") {
      this.anchor = this.anchor === null ? this.cursor : null;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (key === "a") {
      this.openLineComposer(cx, this.cursor, this.cursorSide);
      cx.stop_propagation();
      return;
    }
    if (key === "x") {
      if (this.open) this.toggleReviewed(this.open, cx);
      cx.stop_propagation();
      return;
    }
    if (key === "s") {
      this.setDiffMode(this.diffMode === "split" ? "unified" : "split", cx);
      cx.stop_propagation();
      return;
    }
    if (key === "t") {
      this.toggleTree(cx);
      cx.stop_propagation();
      return;
    }
    if (key === "n") {
      this.sidebarMode = this.sidebarMode === "notes" ? "files" : "notes";
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (key === "r") {
      this.refresh(cx, true, true);
      cx.stop_propagation();
      return;
    }
    if (key === "p") {
      this.saveAndSend(cx);
      cx.stop_propagation();
    }
  }

  // ---- Diff Rendering (Syntax + Word Emphasis + Inline Note Cards + Composer) ----

  gutterW(size) {
    return Math.ceil(this.gutterChars * charWidth(size)) + 4;
  }

  renderSpans(spans, rowBg, emphBg, selected, cursorWash, t) {
    return spans.map((sp) => {
      const ownBg = sp.emph && !selected ? emphBg : null;
      const behind = [selected ? t.selection : rowBg, cursorWash, ownBg].filter(Boolean);
      const rawFg = roleColor(sp.role, t);
      const fg = rawFg ? readable(rawFg, behind, t) : t.foreground;
      return div()
        .flex_none()
        .text_color(fg)
        .when(Boolean(ownBg), (e) => e.bg(ownBg).rounded(2))
        .child(sp.text.replace(/ /g, "\u00a0"));
    });
  }

  renderInlineNoteCard(item, t) {
    const c = item.comment;
    const col = severityColor(c.severity, t);
    const lines = String(c.comment || "").split("\n");
    const loc = noteLinesLabel(c, true);
    return v_flex()
      .id(`rv-inline-note-${c.id}`)
      .w_full()
      .flex_none()
      .py(4)
      .pl(42)
      .pr(14)
      .font_family(settings().ui_font ?? "Geist")
      .child(
        v_flex()
          .rounded(8)
          .border_1()
          .border_color(withAlpha(col, "99"))
          .bg(t.raised)
          .pl(10)
          .pr(6)
          .py(5)
          .gap(2)
          .child(
            h_flex()
              .h(20)
              .gap(6)
              .items_center()
              .child(div().size(6).rounded(3).flex_none().bg(col))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11)
                  .font_medium()
                  .text_color(col)
                  .child(`c${item.seq} · ${severityLabel(c.severity)} · ${loc}${item.orphaned ? "（行号已变动）" : ""}`),
              )
              .child(iconButton(t, `rv-note-x-${c.id}`, "x", "删除意见", (cx) => this.removeComment(c.id, cx), { size: 18 })),
          )
          .children(
            lines.map((l) =>
              div()
                .h(NOTE_LINE_H)
                .text_size(12)
                .text_color(t.foreground)
                .truncate()
                .child(l || " "),
            ),
          ),
      );
  }

  renderInlineComposer(t) {
    const tgt = this.composerTarget ?? { scope: "file", file: this.open };
    const title =
      tgt.scope === "global"
        ? "全局意见（针对整个改动）"
        : tgt.scope === "file"
          ? `文件级意见 · ${tgt.file}`
          : `新意见 · ${noteLinesLabel(tgt, true)}`;
    const canSave = Boolean(this.draftText.trim());
    return v_flex()
      .id("rv-inline-composer")
      .w_full()
      .h(COMPOSER_H)
      .flex_none()
      .py(4)
      .pl(42)
      .pr(14)
      .font_family(settings().ui_font ?? "Geist")
      .child(
        v_flex()
          .rounded(8)
          .border_1()
          .border_color(t.accent)
          .bg(t.surface)
          .px(10)
          .py(6)
          .gap(5)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.accent).child(title))
              .when(Boolean(tgt.altSide && tgt.altLine !== undefined), (el) =>
                el.child(
                  pill(
                    t,
                    `切到${tgt.altSide === "old" ? "旧" : "新"}L${tgt.altLine}${tgt.altEndLine && tgt.altEndLine !== tgt.altLine ? `-${tgt.altEndLine}` : ""}`,
                    { id: "rv-flip-side", onPress: (cx) => this.flipComposerSide(cx) },
                  ),
                ),
              )
              .children(
                SEVERITIES.map((sev) => {
                  const col = t[sev.role] ?? t.muted;
                  const on = this.draftSeverity === sev.id;
                  return div()
                    .id(`rv-csev-${sev.id}`)
                    .px(6)
                    .h(19)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .text_size(10.5)
                    .cursor_pointer()
                    .bg(on ? withAlpha(col, "33") : t.raised)
                    .text_color(on ? col : t.muted)
                    .when(on, (e) => e.border_1().border_color(withAlpha(col, "88")).font_medium())
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.draftSeverity = sev.id;
                      cx.notify();
                    })
                    .child(sev.label);
                }),
              ),
          )
          .child(
            div()
              .h(52)
              .px(7)
              .py(3)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.input ?? t.border)
              .child(Textarea.new(this.composerInput).size_full().text_size(12).text_color(t.foreground)),
          )
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(div().flex_1().text_size(10.5).text_color(t.dim).child("Enter 保存 · Shift+Enter 换行 · Esc 取消"))
              .child(
                div()
                  .id("rv-comp-cancel")
                  .px(8)
                  .h(22)
                  .flex()
                  .items_center()
                  .rounded(5)
                  .text_size(11)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.closeComposer(cx, true))
                  .child("取消"),
              )
              .child(
                div()
                  .id("rv-comp-save")
                  .px(10)
                  .h(22)
                  .flex()
                  .items_center()
                  .rounded(5)
                  .text_size(11)
                  .font_medium()
                  .bg(canSave ? t.solid : t.raised)
                  .text_color(canSave ? t.solid_foreground : t.dim)
                  .when(canSave, (e) => e.cursor_pointer())
                  .on_click((_e, cx) => this.saveComposerComment(cx))
                  .child("添加意见"),
              ),
          ),
      );
  }

  onDiffRowDown(index, side, e, cx) {
    this.handle.focus();
    if (e.click_count >= 2) {
      this.cursor = index;
      this.cursorSide = side;
      this.anchor = null;
      this.openLineComposer(cx, index, side);
      return;
    }
    if (e.modifiers?.shift) {
      if (this.anchor === null) this.anchor = this.cursor;
      this.cursor = index;
      this.cursorSide = side;
      cx.notify();
      return;
    }
    this.cursor = index;
    this.cursorSide = side;
    this.anchor = null;
    this.draggingSelect = true;
    cx.notify();
  }

  onDiffRowMove(index, side, e, cx) {
    if (!this.draggingSelect) return;
    if (e.pressed_button !== "left") {
      this.draggingSelect = false;
      return;
    }
    if (index !== this.cursor) {
      if (this.anchor === null) this.anchor = this.cursor;
      this.cursor = index;
      this.cursorSide = side;
      cx.notify();
    }
  }

  renderQuickAddBtn(t, index, side, sel) {
    const label = sel && index === sel[1] && sel[0] !== sel[1] ? `+ 评 ${sel[1] - sel[0] + 1} 行` : "+ 意见";
    return div()
      .id(`rv-qadd-${index}-${side}`)
      .flex_none()
      .px(6)
      .h(17)
      .flex()
      .items_center()
      .rounded(4)
      .bg(t.accent)
      .text_color(t.accent_foreground)
      .font_family(settings().ui_font ?? "Geist")
      .text_size(10)
      .font_medium()
      .cursor_pointer()
      .hover((s) => s.opacity(0.9))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.openLineComposer(cx, index, side);
      })
      .child(label);
  }

  renderSplitCell(cell, index, isLeft, selected, isCursorRow, t, size, sel) {
    const side = isLeft ? "old" : "new";
    const gutterW = this.gutterW(size);
    const showQuick =
      Boolean(cell) &&
      ((this.hoverDiff?.index === index && this.hoverDiff?.side === side) ||
        (isCursorRow && this.cursorSide === side && !this.composerOpen) ||
        (sel && index === sel[1] && this.cursorSide === side && !this.composerOpen));

    if (!cell) {
      return h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .px(6)
        .bg(withAlpha(t.raised, "44"))
        .when(isLeft, (e) => e.border_r(1).border_color(t.border));
    }

    const rowBg = cell.kind === "-" ? withAlpha(t.ansi1, "24") : cell.kind === "+" ? withAlpha(t.ansi2, "24") : null;
    const emphBg = cell.kind === "-" ? withAlpha(t.ansi1, "5c") : cell.kind === "+" ? withAlpha(t.ansi2, "5c") : null;
    const cursorWash = isCursorRow ? withAlpha(t.foreground, "14") : null;

    return h_flex()
      .id(`rv-sc-${index}-${side}`)
      .relative()
      .flex_1()
      .min_w(0)
      .h_full()
      .px(6)
      .gap(6)
      .items_center()
      .overflow_hidden()
      .cursor_pointer()
      .when(isLeft, (e) => e.border_r(1).border_color(t.border))
      .when(Boolean(rowBg), (e) => e.bg(rowBg))
      .when(selected && this.cursorSide === side, (e) => e.bg(t.selection))
      .when(isCursorRow, (e) =>
        e
          .child(div().absolute().inset_0().bg(cursorWash))
          .when(this.cursorSide === side, (el) => el.child(div().absolute().top_0().bottom_0().left_0().w(2).bg(t.accent))),
      )
      .on_hover((h, cx) => {
        const cur = this.hoverDiff;
        if (h && (cur?.index !== index || cur?.side !== side)) {
          this.hoverDiff = { index, side };
          cx.notify();
        } else if (!h && cur?.index === index && cur?.side === side) {
          this.hoverDiff = null;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e, cx) => this.onDiffRowDown(index, side, e, cx))
      .on_mouse_move((e, cx) => this.onDiffRowMove(index, side, e, cx))
      .child(
        div()
          .w(gutterW)
          .flex_none()
          .text_right()
          .text_color(isCursorRow && this.cursorSide === side ? t.accent : t.dim)
          .child(cell.number === undefined ? "" : String(cell.number)),
      )
      .child(
        div()
          .w(10)
          .flex_none()
          .text_color(cell.kind === "+" ? t.ansi2 : cell.kind === "-" ? t.ansi1 : t.dim)
          .child(cell.kind === "+" || cell.kind === "-" ? cell.kind : " "),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .items_center()
          .children(this.renderSpans(cell.spans, rowBg, emphBg, selected && this.cursorSide === side, cursorWash, t)),
      )
      .when(showQuick, (e) => e.child(this.renderQuickAddBtn(t, index, side, sel)));
  }

  renderDiffItem(item, t, size) {
    if (item.kind === "note") return this.renderInlineNoteCard(item, t);
    if (item.kind === "composer") return this.renderInlineComposer(t);

    const h = rowHeight(size);
    const { row, index } = item;
    const sel = this.selectionRange();
    const selected = Boolean(sel && index >= sel[0] && index <= sel[1]);
    const isCursor = index === this.cursor;

    if (row.kind === "@") {
      return h_flex()
        .id(`rv-hunk-${index}`)
        .w_full()
        .h(h)
        .flex_none()
        .px(12)
        .items_center()
        .bg(t.raised)
        .border_t(1)
        .border_b(1)
        .border_color(withAlpha(t.border, "66"))
        .text_color(t.muted)
        .truncate()
        .child(row.text);
    }

    if (this.diffMode === "split") {
      if (row.kind !== "pair") {
        return div().id(`rv-info-${index}`).w_full().h(h).flex_none().px(12).flex().items_center().text_color(t.dim).truncate().child(row.text);
      }
      return h_flex()
        .id(`rv-pair-${index}`)
        .w_full()
        .h(h)
        .flex_none()
        .items_stretch()
        .child(this.renderSplitCell(row.left, index, true, selected, isCursor, t, size, sel))
        .child(this.renderSplitCell(row.right, index, false, selected, isCursor, t, size, sel));
    }

    // Unified mode (with horizontal scroll offset via Scroller.left!)
    const side = row.side || "new";
    const rowBg = row.kind === "+" ? withAlpha(t.ansi2, "24") : row.kind === "-" ? withAlpha(t.ansi1, "24") : null;
    const emphBg = row.kind === "+" ? withAlpha(t.ansi2, "5c") : row.kind === "-" ? withAlpha(t.ansi1, "5c") : null;
    const cursorWash = isCursor ? withAlpha(t.foreground, "14") : null;
    const offsetX = this.diffScroll.left || 0;
    const showQuick =
      row.number !== undefined &&
      (this.hoverDiff?.index === index || (isCursor && !this.composerOpen) || (sel && index === sel[1] && !this.composerOpen));

    return h_flex()
      .id(`rv-uni-${index}`)
      .relative()
      .w_full()
      .h(h)
      .flex_none()
      .overflow_hidden()
      .cursor_pointer()
      .when(Boolean(rowBg), (e) => e.bg(rowBg))
      .when(selected, (e) => e.bg(t.selection))
      .when(isCursor, (e) =>
        e
          .child(div().absolute().inset_0().bg(cursorWash))
          .child(div().absolute().top_0().bottom_0().left_0().w(2).bg(t.accent)),
      )
      .on_hover((hov, cx) => {
        if (hov && this.hoverDiff?.index !== index) {
          this.hoverDiff = { index, side };
          cx.notify();
        } else if (!hov && this.hoverDiff?.index === index) {
          this.hoverDiff = null;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e, cx) => this.onDiffRowDown(index, side, e, cx))
      .on_mouse_move((e, cx) => this.onDiffRowMove(index, side, e, cx))
      .child(
        h_flex()
          .absolute()
          .top_0()
          .bottom_0()
          .left(-offsetX)
          .px(8)
          .gap(8)
          .items_center()
          .child(
            div()
              .w(this.gutterW(size))
              .flex_none()
              .text_right()
              .text_color(isCursor ? t.accent : t.dim)
              .child(row.number === undefined ? "" : String(row.number)),
          )
          .child(
            div()
              .w(10)
              .flex_none()
              .text_color(row.kind === "+" ? t.ansi2 : row.kind === "-" ? t.ansi1 : t.dim)
              .child(row.kind === "+" || row.kind === "-" ? row.kind : " "),
          )
          .children(this.renderSpans(row.spans, rowBg, emphBg, selected, cursorWash, t)),
      )
      .when(showQuick, (e) =>
        e.child(
          div()
            .absolute()
            .right(12)
            .top(1)
            .child(this.renderQuickAddBtn(t, index, side, sel)),
        ),
      );
  }

  // ---- Sidebar Rendering (gitview Files & Notes) ----

  renderFileRow(row, t, commentsByFile) {
    if (row.kind === "header") {
      return h_flex()
        .id(row.key)
        .h(SEC_HDR_H)
        .flex_none()
        .px(12)
        .gap(6)
        .items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_semibold().text_color(t.muted).child(row.section.title))
        .child(
          div()
            .flex_none()
            .px(6)
            .py(0.5)
            .rounded(8)
            .bg(t.raised)
            .text_size(10)
            .text_color(t.muted)
            .child(String(row.section.files.length)),
        );
    }

    const INDENT = 14;
    if (row.kind === "dir") {
      return h_flex()
        .id(row.key)
        .h(FILE_ROW_H)
        .flex_none()
        .mx(6)
        .pl(8 + row.depth * INDENT)
        .pr(8)
        .gap(6)
        .items_center()
        .rounded(7)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.collapsed.has(row.key)) this.collapsed.delete(row.key);
          else this.collapsed.add(row.key);
          cx.notify();
        })
        .child(icon(row.collapsed ? "chevron-right" : "chevron-down", 12, t.dim))
        .child(icon("folder", 13, t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(row.name))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(String(row.count)));
    }

    const f = row.file;
    const isOpen = this.open === f.path;
    const isRev = this.isReviewed(f.path);
    const isUpd = !isRev && this.updatedFiles.has(f.path);
    const cCount = commentsByFile.get(f.path) || 0;
    const hot = this.hoverFile === row.key;

    return h_flex()
      .id(row.key)
      .h(FILE_ROW_H)
      .flex_none()
      .mx(6)
      .pl(8 + row.depth * INDENT)
      .pr(hot ? 4 : 8)
      .gap(6)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .when(isOpen, (e) => e.bg(t.selected))
      .when(!isOpen, (e) => e.hover((s) => s.bg(t.hover)))
      .on_hover((h, cx) => {
        if (h && this.hoverFile !== row.key) { this.hoverFile = row.key; cx.notify(); }
        else if (!h && this.hoverFile === row.key) { this.hoverFile = null; cx.notify(); }
      })
      .on_click((_e, cx) => this.pickFile(f.path, cx))
      .when(this.tree, (e) => e.child(div().w(10).flex_none()))
      .child(letter(t, f.status))
      .child(pathLabel(t, f.path, { folder: !this.tree, muted: isRev, size: 12 }))
      .when(isUpd, (e) =>
        e.child(
          div()
            .flex_none()
            .px(4)
            .py(0.5)
            .rounded(4)
            .bg(withAlpha(t.accent, "26"))
            .text_size(9.5)
            .font_medium()
            .text_color(t.accent)
            .child("已改"),
        ),
      )
      .when(cCount > 0, (e) =>
        e.child(
          div()
            .flex_none()
            .px(5)
            .py(0.5)
            .rounded(4)
            .bg(withAlpha(t.working, "28"))
            .text_size(10)
            .font_medium()
            .text_color(t.working)
            .child(String(cCount)),
        ),
      )
      .when(!hot, (e) =>
        e
          .when(isRev, (el) => el.child(icon("check", 12, t.ansi2)))
          .children(lineCounts(t, f.add, f.del)),
      )
      .when(hot, (e) =>
        e.child(
          iconButton(
            t,
            `rv-qrev-${row.key}`,
            "check",
            isRev ? "取消已阅" : "标记已阅 (x)",
            (cx) => this.toggleReviewed(f.path, cx),
            { size: 20, active: isRev, color: isRev ? t.ansi2 : t.muted },
          ),
        ),
      );
  }

  renderNoteListRow(c, idx, t) {
    const col = severityColor(c.severity, t);
    const hot = this.hoverNote === c.id;
    const locSuffix = c.scope === "line" ? `:${noteLinesLabel(c)}` : c.scope === "file" ? " · 文件" : "";
    return h_flex()
      .id(`rv-nl-${c.id}`)
      .h(NOTE_LIST_ROW_H)
      .flex_none()
      .mx(6)
      .pl(10)
      .pr(hot ? 4 : 10)
      .gap(8)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => {
        if (h && this.hoverNote !== c.id) { this.hoverNote = c.id; cx.notify(); }
        else if (!h && this.hoverNote === c.id) { this.hoverNote = null; cx.notify(); }
      })
      .on_click((_e, cx) => {
        if (c.file) {
          this.pickFile(c.file, cx, {
            jumpLine: c.scope === "line" ? c.line ?? null : null,
            jumpSide: c.side || "new",
          });
        }
      })
      .child(div().size(7).rounded(4).flex_none().bg(col))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(
            h_flex()
              .min_w(0)
              .gap(4)
              .items_center()
              .child(div().flex_none().text_size(10.5).font_semibold().text_color(col).child(`c${idx + 1}`))
              .when(Boolean(c.file), (e) => e.child(pathLabel(t, c.file, { size: 11.5, grow: false })))
              .when(!c.file, (e) => div().text_size(11.5).text_color(t.foreground).child("全局意见"))
              .when(Boolean(locSuffix), (e) => e.child(div().flex_none().text_size(11).text_color(t.accent).child(locSuffix))),
          )
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(String(c.comment || "").split("\n")[0])),
      )
      .when(hot, (e) => e.child(iconButton(t, `rv-ndel-${c.id}`, "x", "删除意见", (cx) => this.removeComment(c.id, cx), { size: 20 })));
  }

  // ---- Main Render ----

  render(cx) {
    if (this.redirected) return div();
    const t = theme();
    const size = Math.min(13.5, Math.max(11, (settings().font_size ?? 14) - 3));
    let addTotal, delTotal, fileByPath;
    if (this._totalsMemo?.files === this.files) {
      addTotal = this._totalsMemo.addTotal;
      delTotal = this._totalsMemo.delTotal;
      fileByPath = this._totalsMemo.fileByPath;
    } else {
      addTotal = this.files.reduce((n, f) => n + (f.add || 0), 0);
      delTotal = this.files.reduce((n, f) => n + (f.del || 0), 0);
      fileByPath = new Map(this.files.map((f) => [f.path, f]));
      this._totalsMemo = { files: this.files, addTotal, delTotal, fileByPath };
    }
    const activeSpaceId = spaces().find((s) => s.active)?.id || "";
    const agLen = (agents() ?? []).length;
    const pnLen = (panes() ?? []).length;
    const nowTs = Date.now();
    let targets;
    if (
      this._targetsMemo &&
      this._targetsMemo.spaceId === activeSpaceId &&
      this._targetsMemo.agLen === agLen &&
      this._targetsMemo.pnLen === pnLen &&
      nowTs - this._targetsMemo.at < 1000
    ) {
      targets = this._targetsMemo.targets;
    } else {
      targets = this.availableTargets();
      this._targetsMemo = { spaceId: activeSpaceId, agLen, pnLen, at: nowTs, targets };
    }
    if (!this.targetTerminal && targets.length > 0) this.targetTerminal = targets[0].address;

    const cKey = `${this.open || ""}|${this.comments.length}|${this.comments.map((c) => `${c.id}:${(c.comment || "").length}`).join(",")}`;
    let commentsByFile, openFileComments;
    if (this._cmtMemo?.key === cKey) {
      commentsByFile = this._cmtMemo.commentsByFile;
      openFileComments = this._cmtMemo.openFileComments;
    } else {
      commentsByFile = new Map();
      openFileComments = [];
      for (let i = 0; i < this.comments.length; i++) {
        const c = this.comments[i];
        if (c.file) commentsByFile.set(c.file, (commentsByFile.get(c.file) || 0) + 1);
        if (c.file && c.file === this.open) openFileComments.push({ comment: c, seq: i + 1 });
      }
      this._cmtMemo = { key: cKey, commentsByFile, openFileComments };
    }

    const openFileObj = (this.open && fileByPath.get(this.open)) || null;
    const isOverlay = Boolean(this.given.overlay);
    const repoName = this.root ? this.root.split(/[\\/]/).filter(Boolean).pop() : "未检测到仓库";

    // Build virtualized display items for Diff Scroller (memoized across scroll frames)
    const base = this.baseRows();
    const rh = rowHeight(size);
    const diffCacheKey = `${this.open || ""}|${this.diffMode}|${rh}|${base.length}|${this.composerOpen ? this.composerAfter : "none"}|${openFileComments.map((x) => `${x.seq}:${x.comment.id}:${(x.comment.comment || "").length}`).join(",")}`;
    let displayItems, diffSizes;
    if (this._diffMemo?.key === diffCacheKey && this._diffMemo.base === base) {
      displayItems = this._diffMemo.displayItems;
      diffSizes = this._diffMemo.diffSizes;
    } else {
      displayItems = buildDisplayItems(
        base,
        this.diffMode,
        openFileComments,
        this.composerOpen ? this.composerAfter : null,
      );
      diffSizes = displayItems.map((it) => {
        if (it.kind === "composer") return COMPOSER_H;
        if (it.kind === "note") return 34 + NOTE_LINE_H * String(it.comment.comment || "").split("\n").length + 8;
        return rh;
      });
      this._diffMemo = { key: diffCacheKey, base, displayItems, diffSizes };
    }
    this.diffScroll.measure(diffSizes);
    if (this.pendingReveal) {
      const pr = this.pendingReveal;
      this.pendingReveal = null;
      const targetIdx =
        pr.kind === "composer"
          ? displayItems.findIndex((it) => it.kind === "composer")
          : displayItems.findIndex((it) => it.kind === "diff" && it.index === pr.index);
      if (targetIdx >= 0) {
        this.diffScroll.reveal(targetIdx, { center: Boolean(pr.center), margin: pr.margin ?? 0 });
      }
    }
    if (this.diffMode === "unified") {
      this.diffScroll.setContent(Math.ceil(this.longest * charWidth(size) + this.gutterW(size) + 80));
    }

    // Build virtualized items for Sidebar Scroller (memoized across scroll frames)
    const revMap = this.reviewedMap();
    const sideCacheKey = `${this.tree}|${this.files.length}|${[...this.updatedFiles].join(",")}|${[...this.collapsed].join(",")}|${Object.keys(revMap).join(",")}`;
    let sidebarFileRows, sidebarSizes;
    if (
      this._sideMemo?.key === sideCacheKey &&
      this._sideMemo.files === this.files &&
      this._sideMemo.revMap === revMap
    ) {
      sidebarFileRows = this._sideMemo.rows;
      sidebarSizes = this._sideMemo.sizes;
    } else {
      sidebarFileRows = buildSidebarFileRows(this.files, {
        reviewedMap: revMap,
        updatedFiles: this.updatedFiles,
        tree: this.tree,
        collapsed: this.collapsed,
      });
      sidebarSizes = sidebarFileRows.map((r) => (r.kind === "header" ? SEC_HDR_H : FILE_ROW_H));
      this._sideMemo = { key: sideCacheKey, files: this.files, revMap, rows: sidebarFileRows, sizes: sidebarSizes };
    }
    this.fileScroll.measure(sidebarSizes);
    this.noteScroll.measure(this.comments.map(() => NOTE_LIST_ROW_H));

    const canSend = this.comments.length > 0 && !this.busy;
    const revOpen = Boolean(this.open && this.isReviewed(this.open));

    return h_flex()
      .id("review-board-v2")
      .size_full()
      .min_h(0)
      .items_stretch()
      .rounded(isOverlay ? 10 : 0)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .on_window_mouse_up("left", () => {
        this.draggingSelect = false;
      })
      // ================= LEFT SIDEBAR: CHANGES & NOTES (gitview look) =================
      .child(
        v_flex()
          .w(340)
          .flex_none()
          .h_full()
          .min_h(0)
          .bg(t.chrome)
          .border_r(1)
          .border_color(t.border)
          // 42px gitview-style Sidebar Header
          .child(
            this.sidebarMode === "notes"
              ? h_flex()
                  .h(42)
                  .flex_none()
                  .pl(6)
                  .pr(8)
                  .gap(6)
                  .items_center()
                  .border_b(1)
                  .border_color(t.border)
                  .child(iconButton(t, "rv-notes-back", "arrow-left", "返回文件列表 (n)", (cx) => { this.sidebarMode = "files"; cx.notify(); }, { size: 24 }))
                  .child(div().flex_none().font_semibold().child(`意见清单 (${this.comments.length})`))
                  .child(div().flex_1())
                  .child(pill(t, "+ 全局", { id: "rv-add-global", onPress: (cx) => this.openGlobalComposer(cx), tip: "添加全局评审意见" }))
                  .when(this.comments.length > 0, (e) =>
                    e.child(iconButton(t, "rv-clear-notes", "trash", "清空全部意见", (cx) => this.clearComments(cx), { color: t.blocked })),
                  )
              : h_flex()
                  .h(42)
                  .flex_none()
                  .pl(12)
                  .pr(8)
                  .gap(6)
                  .items_center()
                  .border_b(1)
                  .border_color(t.border)
                  .child(
                    div()
                      .id("rv-toggle-src")
                      .flex_none()
                      .font_semibold()
                      .cursor_pointer()
                      .tooltip("点击切换：未提交改动 / 最近提交 HEAD~1")
                      .hover((s) => s.text_color(t.accent))
                      .on_click((_e, cx) => this.toggleDiffSource(cx))
                      .child(this.diffSource === "last_commit" ? "HEAD~1" : "未提交"),
                  )
                  .child(
                    h_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(3)
                      .items_center()
                      .when(Boolean(this.branch), (e) =>
                        e
                          .child(icon("branch", 11, t.dim))
                          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(this.branch)),
                      ),
                  )
                  .child(
                    pill(t, `${this.comments.length} 意见`, {
                      accent: this.comments.length > 0,
                      id: "rv-notes-pill",
                      tip: "查看全部评审意见 (n)",
                      onPress: (cx) => {
                        this.sidebarMode = "notes";
                        cx.notify();
                      },
                    }),
                  )
                  .children(lineCounts(t, addTotal, delTotal))
                  .child(pill(t, `${this.reviewedCountInFiles()}/${this.files.length}`, { tip: "已阅 / 总改动文件数" }))
                  .child(spinner(t, this.loading))
                  .child(
                    iconButton(
                      t,
                      "rv-tree-btn",
                      this.tree ? "list" : "list-tree",
                      this.tree ? "平铺列表 (t)" : "目录树 (t)",
                      (cx) => this.toggleTree(cx),
                    ),
                  )
                  .child(iconButton(t, "rv-refresh-btn", "refresh", "刷新改动并校验已阅指纹 (r)", (cx) => this.refresh(cx, true, true))),
          )
          // Sidebar List Body (Files OR Notes)
          .child(
            div()
              .flex_1()
              .w_full()
              .min_h(0)
              .relative()
              .flex()
              .flex_col()
              .when(this.sidebarMode === "files", (el) =>
                el
                  .child(
                    this.fileScroll.view(t, (i) => this.renderFileRow(sidebarFileRows[i], t, commentsByFile)),
                  )
                  .when(sidebarFileRows.length === 0, (e) =>
                    e.child(
                      div()
                        .absolute()
                        .top(14)
                        .left(14)
                        .right(14)
                        .text_size(12)
                        .text_color(t.dim)
                        .child(this.error || (this.loading ? this.loadingStep || "正在扫描 Git 改动…" : "当前没有未提交改动")),
                    ),
                  ),
              )
              .when(this.sidebarMode === "notes", (el) =>
                el
                  .child(this.noteScroll.view(t, (i) => this.renderNoteListRow(this.comments[i], i, t)))
                  .when(this.comments.length === 0, (e) =>
                    e.child(
                      div()
                        .absolute()
                        .top(14)
                        .left(14)
                        .right(14)
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child("暂无评审意见。在右侧 Diff 悬停代码行点「+ 意见」或按 a 添加，也可点右上角「+ 全局」。"),
                    ),
                  ),
              ),
          )
          // Compact Bottom Agent Delivery Dock
          .child(
            v_flex()
              .flex_none()
              .p(10)
              .gap(7)
              .bg(t.surface)
              .border_t(1)
              .border_color(t.border)
              // Row 1: Target Agent chips with live status dots
              .child(
                h_flex()
                  .gap(4)
                  .items_center()
                  .child(div().flex_none().text_size(10.5).text_color(t.dim).child("Agent:"))
                  .child(
                    h_flex()
                      .id("rv-targets")
                      .flex_1()
                      .min_w(0)
                      .gap(4)
                      .overflow_x_scroll()
                      .children(
                        targets.slice(0, 5).map((tg) => {
                          const on = this.targetTerminal === tg.address;
                          const dotCol = t[tg.status] ?? t.dim;
                          return h_flex()
                            .id(`rv-tg-${tg.address}`)
                            .flex_none()
                            .h(22)
                            .px(7)
                            .gap(4)
                            .items_center()
                            .rounded(5)
                            .cursor_pointer()
                            .bg(on ? t.selected : t.raised)
                            .border_1()
                            .border_color(on ? t.accent : t.border)
                            .on_click((_e, cx) => {
                              this.targetTerminal = tg.address;
                              cx.notify();
                            })
                            .child(div().size(6).rounded(3).flex_none().bg(dotCol))
                            .child(div().text_size(10.5).text_color(on ? t.foreground : t.muted).child(tg.label));
                        }),
                      )
                      .when(targets.length === 0, (e) => e.child(div().text_size(10.5).text_color(t.dim).child("当前 Space 无活跃终端"))),
                  ),
              )
              // Row 3: Primary Send Button + Save & Copy Icon Buttons
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    h_flex()
                      .id("rv-send-agent")
                      .flex_1()
                      .h(30)
                      .px(10)
                      .gap(6)
                      .items_center()
                      .justify_center()
                      .rounded(7)
                      .bg(canSend ? t.solid : t.raised)
                      .text_color(canSend ? t.solid_foreground : t.dim)
                      .text_size(12)
                      .font_semibold()
                      .when(canSend, (e) => e.cursor_pointer().hover((s) => s.opacity(0.92)))
                      .on_click((_e, cx) => this.saveAndSend(cx))
                      .child(icon("send", 13, canSend ? t.solid_foreground : t.dim))
                      .child(this.busy ? "发送中…" : `写 JSON 并交给 Agent (${this.comments.length})`),
                  )
                  .child(iconButton(t, "rv-save-btn", "save", "仅保存 .herdr-review/latest.json（不清空）", (cx) => this.saveOnly(cx), { size: 30 }))
                  .child(iconButton(t, "rv-copy-btn", "copy", "复制 Review JSON 到剪贴板", (cx) => this.copyJSON(cx), { size: 30 })),
              ),
          )
          // 28px Sidebar Keycap Footer
          .child(
            keyFooter(t, [
              { caps: ["t"], label: "树形" },
              { caps: ["n"], label: "意见" },
              { caps: ["r"], label: "刷新" },
              { caps: ["p"], label: "发送" },
            ]),
          ),
      )
      // ================= RIGHT HERO: DIFF PANE =================
      .child(
        v_flex()
          .flex_1()
          .h_full()
          .min_w(0)
          .min_h(0)
          .bg(t.background)
          // 42px gitview-style Diff Header
          .child(
            h_flex()
              .h(42)
              .flex_none()
              .pl(14)
              .pr(10)
              .gap(8)
              .items_center()
              .border_b(1)
              .border_color(t.border)
              .when(!openFileObj, (e) =>
                e.child(div().flex_1().font_semibold().text_color(t.muted).child(this.loading ? this.loadingStep || "正在加载…" : "Review Board · Diff")),
              )
              .when(Boolean(openFileObj), (e) =>
                e
                  .child(letter(t, openFileObj.status, 12))
                  .child(pathLabel(t, openFileObj.path, { bold: true, size: 13 }))
                  .children(lineCounts(t, openFileObj.add, openFileObj.del))
                  .child(
                    pill(t, this.diffSource === "last_commit" ? "HEAD~1" : "uncommitted"),
                  ),
              )
              .child(
                segmented(
                  t,
                  this.diffMode,
                  [
                    { id: "split", label: "左右", icon: "columns", tip: "左右对比视图 (s)" },
                    { id: "unified", label: "统一", icon: "rows", tip: "统一视图 (s)" },
                  ],
                  (mode, cx) => this.setDiffMode(mode, cx),
                ),
              )
              .child(
                div()
                  .id("rv-hdr-global-note")
                  .h(22)
                  .px(7)
                  .flex_none()
                  .flex()
                  .items_center()
                  .gap(4)
                  .rounded(5)
                  .border_1()
                  .border_color(t.border)
                  .text_size(11)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.raised).text_color(t.foreground))
                  .on_click((_e, cx) => this.openGlobalComposer(cx))
                  .child(icon("plus", 11, t.muted))
                  .child("全局意见"),
              )
              .when(Boolean(openFileObj), (e) =>
                e
                  .child(
                    div()
                      .id("rv-hdr-file-note")
                      .h(22)
                      .px(7)
                      .flex_none()
                      .flex()
                      .items_center()
                      .gap(4)
                      .rounded(5)
                      .border_1()
                      .border_color(t.border)
                      .text_size(11)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.raised).text_color(t.foreground))
                      .on_click((_e, cx) => this.openFileComposer(cx))
                      .child(icon("plus", 11, t.muted))
                      .child("文件意见"),
                  )
                  .child(
                    div()
                      .id("rv-hdr-viewed")
                      .h(22)
                      .px(8)
                      .flex_none()
                      .flex()
                      .items_center()
                      .gap(4)
                      .rounded(5)
                      .text_size(11)
                      .cursor_pointer()
                      .when(revOpen, (el) => el.bg(withAlpha(t.ansi2, "26")).text_color(t.ansi2).font_medium())
                      .when(!revOpen, (el) => el.bg(t.raised).text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                      .on_click((_e, cx) => this.toggleReviewed(this.open, cx))
                      .when(revOpen, (el) => el.child(icon("check", 11, t.ansi2)))
                      .child(revOpen ? "已阅" : "标记已阅"),
                  ),
              )
              .child(spinner(t, this.diffLoading))
              .when(isOverlay, (e) =>
                e
                  .child(iconButton(t, "rv-dock-tab", "pin", "固定为独立 Tab", () => this.dockAsTab()))
                  .child(iconButton(t, "rv-close-dlg", "x", "关闭 (Esc)", () => this.dismissOverlay())),
              ),
          )
          // Slim Notice Banner (auto-unreview alert / save / error)
          .when(Boolean(this.notice), (el) => {
            const col = this.notice.kind === "err" ? t.blocked : this.notice.kind === "info" ? t.accent : t.ansi2;
            return el.child(
              h_flex()
                .h(28)
                .flex_none()
                .px(14)
                .gap(8)
                .items_center()
                .bg(withAlpha(col, "18"))
                .border_b(1)
                .border_color(withAlpha(col, "40"))
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(col).child(this.notice.text))
                .child(iconButton(t, "rv-notice-x", "x", "关闭提示", (cx) => { this.notice = null; cx.notify(); }, { size: 18, color: col })),
            );
          })
          // Split Column Header Bar
          .when(this.diffMode === "split" && base.length > 0, (el) =>
            el.child(
              h_flex()
                .h(24)
                .flex_none()
                .w_full()
                .bg(t.chrome)
                .border_b(1)
                .border_color(t.border)
                .text_size(10.5)
                .text_color(t.dim)
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .h_full()
                    .px(12)
                    .items_center()
                    .border_r(1)
                    .border_color(t.border)
                    .child(this.diffSource === "last_commit" ? "旧版本 · HEAD~1" : "旧版本 · HEAD"),
                )
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .h_full()
                    .px(12)
                    .items_center()
                    .child(this.diffSource === "last_commit" ? "新版本 · HEAD（点/拖代码行，点 + 或按 a 写意见）" : "新版本 · 工作区（点/拖代码行，点 + 或按 a 写意见）"),
                ),
            ),
          )
          // Virtualized Diff Body (Custom Scroller -> full interactive rows + inline note cards!)
          .child(
            div()
              .flex_1()
              .w_full()
              .min_h(0)
              .relative()
              .flex()
              .flex_col()
              .font_family(settings().font_family ?? "JetBrains Mono")
              .text_size(size)
              .when(this.diffLoading && displayItems.length > 0, (e) => e.opacity(0.65))
              .child(
                this.diffScroll.view(
                  t,
                  (i) => this.renderDiffItem(displayItems[i], t, size),
                  { horizontal: this.diffMode === "unified" },
                ),
              )
              .when(displayItems.length === 0, (el) =>
                el.child(
                  div()
                    .absolute()
                    .top(20)
                    .left(18)
                    .font_family(settings().ui_font ?? "Geist")
                    .text_size(12.5)
                    .text_color(t.dim)
                    .child(
                      this.error ||
                        (this.loading || this.diffLoading
                          ? this.loadingStep || "正在加载 Diff…"
                          : this.open
                            ? "此文件暂无文本差异"
                            : "当前没有可评审的改动"),
                    ),
                ),
              ),
          )
          // 28px gitview-style Keycap Footer
          .child(
            keyFooter(
              t,
              this.composerOpen
                ? [
                    { caps: ["enter"], label: "保存意见" },
                    { caps: ["escape"], label: "取消" },
                  ]
                : [
                    { caps: ["j", "k"], label: "移动" },
                    { caps: ["v"], label: "选区" },
                    { caps: ["a"], label: "提意见" },
                    { caps: ["x"], label: "已阅" },
                    { caps: ["s"], label: "左右/统一" },
                    { caps: ["J", "K"], label: "切文件" },
                    { caps: ["p"], label: "交给 Agent" },
                  ],
              this.on ? `${repoName} @ ${this.on}` : repoName,
            ),
          ),
      );
  }
}
