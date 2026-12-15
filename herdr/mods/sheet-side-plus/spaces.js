// Workspace spaces adapted from Herdr's shipped spaces mod. Worktrees sit under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, shared, setShared, setAgentOrder, watchFolder, window, checking, layoutOptions } from "herdr";
import { mark, urgency, withAlpha, computeSpaceAgentDisplays } from "./agents.js";
import { getMachinesFoldedSet, setMachinesFoldedSet, getSpacesFoldedSet, setSpacesFoldedSet } from "./sidebar.js";

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
export function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function spaceLocations(sp, ps) {
  const spaceByTab = new Map();
  const cwdBySpace = new Map();
  for (const s of sp) for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  // Pane order decides the first live folder, even for a space with multiple tabs.
  for (const pane of ps) {
    const id = spaceByTab.get(pane.tab);
    if (id && pane.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, pane.cwd);
  }
  const locations = sp.map(s => {
    const machine = s.machine ?? null;
    const cwd = cwdBySpace.get(s.id) ?? s.folder;
    return { machine, cwd, key: JSON.stringify([machine, cwd]) };
  });
  return { spaceByTab, locations };
}
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

export const PALETTE = [
  ["ansi6", "Cyan"], ["ansi3", "Yellow"], ["ansi4", "Blue"],
  ["ansi5", "Magenta"], ["ansi2", "Green"], ["ansi1", "Red"],
];
export const DEFAULT_COLOR = PALETTE[0][0];
// A colored square with the space's first letter, or its leading emoji. Theme colors can be
// too pale under a letter, so color names map to one strong color per hue, light and dark alike.
const STRONG = { ansi6: "#1b8a7e", ansi3: "#c8653a", ansi4: "#3f74d9", ansi5: "#7461e0", ansi2: "#2f8f55", ansi1: "#c24f84" };
const lettersOn = () => layoutOptions().space_marks === "letter";
// The color a space shows: the swatches in its menu use the same one.
export const markFill = (t, color) => lettersOn() && STRONG[color ?? DEFAULT_COLOR] || colorFill(t, color);
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const letterMark = (name, fill, size, text) => h_flex().size(size).flex_none().rounded(5).bg(fill)
  .items_center().justify_center().text_size(text).font_bold()
  // White on the strong colors; on a custom color, whichever of white or near-black reads better.
  .text_color(/^#[0-9a-f]{6}$/i.test(fill) && !Object.values(STRONG).includes(fill) && luminance(fill) > 0.18 ? "#1b1b1b" : "#ffffff")
  .child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));

const colorFill = (t, color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
  ? color : t[color ?? DEFAULT_COLOR] ?? t[DEFAULT_COLOR];

// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

// A space speaks up only when something in it needs you.
function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

function tone(t, status) {
  return t[status] ?? t.unknown;
}

export async function coreMachines() {
  const result = await hc(["machine", "ls", "--json"]);
  return result.code === 0 ? (JSON.parse(result.stdout).machines ?? []).filter(m => !m.temporary) : null;
}

const spaceCache = (globalThis[Symbol.for("herdr.spaceListCache.v1")] ??= {
  git: {},
  machines: [],
  machinesLoaded: false,
});

export class SpaceList {
  constructor(cx, persist, lite = false) {
    this.persist = persist;
    this.lite = lite;
    this.git = spaceCache.git; // shared across docked rail & floating drawer for 0ms Frame-1 render
    this.checked = {}; // location key -> when it was last looked at
    this.unsure = new Set(); // locations git couldn't answer for (a machine away)
    this.pending = new Set(); // locations to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its location key at the last look
    this.watching = new Map(); // local repos' pending folder watches
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.activeAt = -1; // the active space's place among the list's children (headers and rows), -1 when not drawn
    this.machines = spaceCache.machines;
    this.machinesLoaded = spaceCache.machinesLoaded;
    this.lastMachinesSig = "";
    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    this.activeRange = null;
    this.totalHeight = 0;
    if (checking() || lite) return;
    this.refreshMachines(cx);
    cx.timer.every(30000, cx => { if (window()?.visible && window()?.active !== false) this.refreshMachines(cx); });
    // Refresh only when the refs could have changed (see `due`).
    cx.timer.every(800, cx => { if (window()?.visible) this.checkNew(cx); });
  }

  dispose() {
    for (const pending of this.watching.values()) {
      try { pending.cancel(); } catch {}
    }
    this.watching.clear();
  }

  save(key, value) {
    if (this.persist) localStorage.setItem(key, JSON.stringify(value));
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces(), ms = machines();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes(), ms);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now, ms)) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps, ms) {
    // Moved there: what it knew of that place may be old.
    const { spaceByTab, locations } = spaceLocations(sp, ps);
    const at = Object.fromEntries(sp.map((s, i) => [s.id, locations[i].key]));
    const placeByKey = new Map();
    for (const loc of locations) if (loc.cwd) placeByKey.set(loc.key, loc.machine);
    const keys = new Set(placeByKey.keys());
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      const space = spaceByTab.get(p.tab);
      if (!p.terminal || !space) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[space], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    const returned = new Set();
    for (const m of ms) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) returned.add(m.name);
      this.ready[m.name] = ready;
    }
    const active = window()?.active;
    const foldedMachines = getMachinesFoldedSet();
    for (const [key, machine] of placeByKey) {
      if (returned.has(machine)) due.add(key);
      if (active && (this.git[key] || this.unsure.has(key)) && !foldedMachines.has(machine)
        && now - (this.checked[key] ?? 0) > FALLBACK) due.add(key);
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      let changed = false;
      try {
        const known = await coreMachines();
        if (known) {
          const sig = JSON.stringify(known);
          if (sig !== this.lastMachinesSig || !this.machinesLoaded) {
            this.lastMachinesSig = sig;
            this.machines = known;
            this.machinesLoaded = true;
            spaceCache.machines = known;
            spaceCache.machinesLoaded = true;
            changed = true;
          }
          // Another version may have re-paired the machine while this store was inactive.
          let repaired = false;
          for (const machine of known) {
            if (machine.state !== "connected" || !Object.hasOwn(this.reconnecting, machine.name)) continue;
            if (this.reconnecting[machine.name].busy) continue;
            delete this.reconnecting[machine.name];
            repaired = true;
          }
          if (repaired) {
            this.save("machines.reconnecting", this.reconnecting);
            changed = true;
          }
        }
      } catch {}
      if (changed) cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    this.save("machines.reconnecting", this.reconnecting);
    cx.notify();
    cx.spawn(async cx => {
      try {
        const ask = async args => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          this.save("machines.reconnecting", this.reconnecting);
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        const nextFolded = getMachinesFoldedSet();
        nextFolded.delete(name);
        setMachinesFoldedSet(nextFolded);
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      this.save("machines.reconnecting", this.reconnecting);
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      let anyChanged = false;
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) {
            if (await this.check(keys[next++], cx)) anyChanged = true;
          }
        }));
      }
      this.refreshing = false;
      if (anyChanged) cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  // Remote Linux machines run all 4 git ref queries in ONE single SSH RTT (75% fewer SSH execs).
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    const prevSig = JSON.stringify(this.git[key] ?? null);
    const commitInfo = (top, repo, brOut, cntOut) => {
      const name = repoName(repo);
      const [ahead, behind] = cntOut ? cntOut.trim().split(/\s+/).map(Number) : [0, 0];
      const info = {
        name,
        branch: brOut ? brOut.trim().replace(/^refs\/heads\//, "") : "(detached)",
        ahead: Number.isFinite(ahead) ? ahead : 0,
        behind: Number.isFinite(behind) ? behind : 0,
        repo: JSON.stringify([on, repo]),
        linked: repo !== `${top}/.git`,
      };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
      return JSON.stringify(info) !== prevSig;
    };
    try {
      if (on) {
        const oneRttScript = [
          'top=$(git rev-parse --path-format=absolute --show-toplevel 2>&1) || { printf "ERR\\0%s" "$top"; exit 1; }',
          'common=$(git rev-parse --path-format=absolute --git-common-dir 2>&1) || { printf "ERR\\0%s" "$common"; exit 1; }',
          'br=$(git symbolic-ref -q HEAD 2>/dev/null || true)',
          'cnt=$(git rev-list --left-right --count "HEAD...@{upstream}" 2>/dev/null || true)',
          'printf "OK\\0%s\\0%s\\0%s\\0%s" "$top" "$common" "$br" "$cnt"',
        ].join("\n");
        let handled = false;
        try {
          const res = await exec("sh", ["-c", oneRttScript], { cwd, on, timeout: 10000 });
          const parts = (res.stdout || "").split("\0");
          if (res.code === 0 && parts[0] === "OK" && parts.length >= 5) {
            return commitInfo(parts[1], parts[2], parts[3], parts[4]);
          }
          if (parts[0] === "ERR") {
            const errMsg = parts[1] || res.stderr || "";
            if (!/not a git repository/i.test(errMsg)) {
              this.unsure.add(key);
              this.git[key] ??= null;
            } else {
              this.git[key] = null;
            }
            return JSON.stringify(this.git[key]) !== prevSig;
          }
          handled = true;
        } catch (e) {
          if (!String(e).includes("cannot start sh: program not found")) throw e;
        }
        if (handled) {
          this.unsure.add(key);
          this.git[key] ??= null;
          return JSON.stringify(this.git[key]) !== prevSig;
        }
      }
      // Local / fallback path: ref-only reads avoid scanning the worktree or waking its index watch.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return JSON.stringify(this.git[key]) !== prevSig;
      }
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      return commitInfo(top, repo, branch.code === 0 ? branch.stdout : "", counts.code === 0 ? counts.stdout : "");
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
      return JSON.stringify(this.git[key]) !== prevSig;
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w, e = null) {
    const pos = e?.position;
    const at = pos && typeof pos.x === "number" && typeof pos.y === "number"
      ? { x: Math.round(pos.x), y: Math.round(pos.y) }
      : undefined;
    openOverlay({
      mod: "sheet-side-plus",
      kind: "popup",
      width: 216,
      height: 260,
      ...(at ? { at } : {}),
      props: { menu: "space", space: w.id },
    });
  }

  orderingDue(now, ms) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every(name => ms.some(m => m.name === name && m.layout === "ready"));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered(sp, ms) {
    const { locations } = spaceLocations(sp, panes());
    const now = Date.now();
    const list = sp.map((w, i) => {
      const key = locations[i].key;
      if (!this.shown.has(w.id) && (key in this.git || now - (this.born[w.id] ??= now) > 1500))
        this.shown.add(w.id);
      return { w, i, g: this.git[key] ?? null };
    });
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const worktrees = new Map();
    for (const r of list) {
      if (!nested(r)) continue;
      if (!worktrees.has(r.g.repo)) worktrees.set(r.g.repo, []);
      worktrees.get(r.g.repo).push({ ...r, tree: true });
    }
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: false });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      for (const k of worktrees.get(r.g.repo) ?? []) out.push(k);
    }
    // Simulate the batch so later indexes include earlier moves. An attempted
    // write can lose a sync conflict: allow the echo to settle before retrying.
    const order = sp.map(w => w.id);
    const target = out.map(r => r.w.id);
    const key = JSON.stringify([order, target, ms]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(now, ms)) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter(r => this.shown.has(r.w.id));
  }

  toggleSpaceFold(id, cx) {
    const sf = getSpacesFoldedSet();
    if (sf.has(id)) sf.delete(id);
    else sf.add(id);
    setSpacesFoldedSet(sf);
    cx.notify();
  }

  allSpacesFolded(sp) {
    if (!sp.length) return false;
    const sf = getSpacesFoldedSet();
    return sp.every(s => sf.has(s.id));
  }

  toggleAllSpaceFolds(sp, cx) {
    const sf = getSpacesFoldedSet();
    if (this.allSpacesFolded(sp)) {
      sf.clear();
    } else {
      for (const s of sp) sf.add(s.id);
    }
    setSpacesFoldedSet(sf);
    cx.notify();
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(t, collapsed, sp, ms, colors, agentData = null, agentList = null) {
    const foldedMachines = getMachinesFoldedSet();
    const foldedSpaces = getSpacesFoldedSet();
    const rows = this.ordered(sp, ms);
    const fromIndex = this.pressed === null ? -1 : sp.findIndex(s => s.id === this.pressed);
    const orderedAgents = [];
    const seenOrdered = new Set();
    const pushOrdered = (addr) => {
      if (seenOrdered.has(addr)) return;
      seenOrdered.add(addr);
      orderedAgents.push(addr);
    };
    const renderAgentChildren = (spaceId, indentPx, spaceRepo, fill) => {
      if (!agentData || !agentList || foldedSpaces.has(spaceId)) return [];
      const items = agentData.bySpace.get(spaceId) ?? [];
      if (!items.length) return [];
      const displays = computeSpaceAgentDisplays(items, agentData.titles, spaceRepo);
      if (collapsed) {
        return items.flatMap(({ agent, members }, idx) => {
          pushOrdered(agent.address);
          const forced = members.some(k => k.terminal.address === agentData.shown);
          const folded = !forced && (agent.address in agentData.choices ? agentData.choices[agent.address] : agentData.defaultFolded);
          return [
            agentList.compactTreeRow(t, agent, agentData.titles.get(agent.address) ?? { label: agent.title || "", detail: null, cwdBase: "" }, spaceRepo, fill, displays[idx], false),
            ...(folded ? [] : members.map(k => agentList.compactTreeSubRow(t, agent.address, k, agentData.shown, agentData.listed, false))),
          ];
        });
      }
      return items.flatMap(({ agent, members }, idx) => {
        pushOrdered(agent.address);
        const isLast = idx === items.length - 1;
        const forced = members.some(k => k.terminal.address === agentData.shown);
        const folded = !forced && (agent.address in agentData.choices ? agentData.choices[agent.address] : agentData.defaultFolded);
        return [
          agentList.treeRow(t, agent, agentData.titles.get(agent.address) ?? { label: agent.title || "", detail: null, cwdBase: "" }, members, agentData.now, isLast, folded, forced, indentPx, spaceRepo, fill, displays[idx]),
          ...(folded ? [] : members.map(k => agentList.treeSubRow(t, agent.address, k, agentData.shown, agentData.listed, !isLast, indentPx))),
        ];
      });
    };
    const drawWithAgents = (r, isFirstInGroup) => {
      const fill = markFill(t, colors[r.w.id]);
      const spaceItems = agentData?.bySpace.get(r.w.id) ?? [];
      const isFolded = foldedSpaces.has(r.w.id);
      const spaceRepo = r.g?.name || "";
      const spaceRowH = (r.tree ? 27 : 29) + (r.tree ? 1 : isFirstInGroup ? 2 : 7);
      if (collapsed) {
        if (isFolded) {
          for (const { agent } of spaceItems) pushOrdered(agent.address);
        }
        const headerRow = this.compact(r, t, fill, spaceItems, isFolded, isFirstInGroup);
        const childRows = renderAgentChildren(r.w.id, 6, spaceRepo, fill);
        return { rows: [headerRow, ...childRows], spaceRowH, childCount: spaceItems, isFolded };
      }
      if (isFolded) {
        for (const { agent } of spaceItems) pushOrdered(agent.address);
      }
      const headerRow = this.row(r, t, fill, fromIndex, sp, spaceItems, isFolded, isFirstInGroup);
      const childRows = renderAgentChildren(r.w.id, r.tree ? 24 : 6, spaceRepo, fill);
      return { rows: [headerRow, ...childRows], spaceRowH, childCount: spaceItems, isFolded };
    };
    const computeChildrenHeight = (spaceId) => {
      if (!agentData || !agentList || foldedSpaces.has(spaceId)) return 0;
      const items = agentData.bySpace.get(spaceId) ?? [];
      let h = 0;
      for (const { agent, members } of items) {
        h += 27;
        const forced = members.some(k => k.terminal.address === agentData.shown);
        const folded = !forced && (agent.address in agentData.choices ? agentData.choices[agent.address] : agentData.defaultFolded);
        if (!folded) h += members.length * 25;
      }
      return h;
    };
    // Track exact vertical coordinates so collapsed rail & floating drawer share identical scroll offset!
    this.activeAt = -1;
    this.activeRange = null;
    let yCursor = 0;
    let before = 0;
    const pinnedRows = [];
    if (agentData?.pinned?.length && agentList) {
      yCursor += 26; // pinned header: h(24) + mt(2)
      if (collapsed) {
        pinnedRows.push(
          h_flex()
            .id("rail-pinned-head")
            .h(24)
            .w(28)
            .mt(2)
            .flex_none()
            .items_center()
            .justify_center()
            .tooltip(`Pinned (${agentData.pinned.length})`)
            .child(svg("mods/workspace-chrome/pin.svg").size(11).text_color(t.dim))
        );
        for (const { agent, members } of agentData.pinned) {
          pushOrdered(agent.address);
          const forced = members.some(k => k.terminal.address === agentData.shown);
          const folded = !forced && (agent.address in agentData.choices ? agentData.choices[agent.address] : agentData.defaultFolded);
          pinnedRows.push(
            agentList.compactTreeRow(t, agent, agentData.titles.get(agent.address) ?? { label: agent.title || "", detail: null, cwdBase: "" }, "", null, null, true)
          );
          yCursor += 28;
          if (!folded) {
            for (const k of members) {
              pinnedRows.push(agentList.compactTreeSubRow(t, agent.address, k, agentData.shown, agentData.listed, true));
              yCursor += 26;
            }
          }
        }
      } else {
        pinnedRows.push(
          h_flex()
            .id("unified-pinned-head")
            .h(24)
            .px(8)
            .mt(2)
            .items_center()
            .gap(6)
            .text_size(11)
            .font_medium()
            .text_color(t.dim)
            .child("Pinned")
            .child(div().text_color(t.dim).opacity(0.7).child(String(agentData.pinned.length)))
        );
        for (const { agent, members } of agentData.pinned) {
          pushOrdered(agent.address);
          const forced = members.some(k => k.terminal.address === agentData.shown);
          const folded = !forced && (agent.address in agentData.choices ? agentData.choices[agent.address] : agentData.defaultFolded);
          pinnedRows.push(
            agentList.row(t, agent, agentData.titles.get(agent.address) ?? { label: agent.title || "", detail: null, cwdBase: "" }, members, agentData.now, false, folded, forced, "pinned-")
          );
          yCursor += 28;
          if (!folded) {
            for (const k of members) {
              pinnedRows.push(agentList.subRow(t, agent.address, k, agentData.shown, agentData.listed, false, "pinned-"));
              yCursor += 26;
            }
          }
        }
      }
      before += pinnedRows.length;
    }

    const knownMachines = spaceCache.machines ?? this.machines;
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...knownMachines.map(m => m.name), ...Object.keys(this.reconnecting)])].sort();
    const loading = m => {
      const layout = ms.find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && knownMachines.some(k => k.name === m && k.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, el => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");
    if (!remote.length) {
      if (loading(null) && !rows.length) {
        this.totalHeight = yCursor + 28 + 6;
        return [...pinnedRows, loadingRow(null)];
      }
      const flat = [];
      for (let ri = 0; ri < rows.length; ri++) {
        const r = rows[ri];
        const block = drawWithAgents(r, ri === 0);
        const kidsH = computeChildrenHeight(r.w.id);
        if (r.w.active && this.activeAt < 0) {
          this.activeAt = before + flat.length;
          this.activeRange = [yCursor, yCursor + block.spaceRowH + kidsH];
        }
        yCursor += block.spaceRowH + kidsH;
        flat.push(...block.rows);
      }
      this.totalHeight = yCursor + 6;
      if (agentData) setAgentOrder(orderedAgents);
      return [...pinnedRows, ...flat];
    }
    const machineNames = [null, ...remote];
    const body = machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = knownMachines.find(k => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = foldedMachines.has(m);
      const icon = svg(`mods/workspace-chrome/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const headMt = before > 0 ? 10 : 2;
      const head = h_flex().id(`machine-${m ?? "local"}`).h(24).mt(headMt).mb(2).flex_none().pl(collapsed ? 0 : 7.5).pr(collapsed ? 0 : 8).gap(6).items_center().rounded(6)
        .text_size(11).font_semibold().text_color(mine.length ? t.muted : t.dim)
        .when(collapsed, el => el.w(28).justify_center().rounded(6).tooltip(login ? `${m} needs a login: run ${login}. Click for Copy.` : m ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}` : "This computer"))
        .cursor_pointer().hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          if (!mine.length && !collapsed) { run("space.new", { machine: m ?? "" }); return; }
          const next = getMachinesFoldedSet();
          folded ? next.delete(m) : next.add(m);
          setMachinesFoldedSet(next);
          cx.notify();
        })
        .when(machine?.keeps_running_after_logout === false, el => el.child(div().id(`machine-logout-${m}`)
          .flex_none().text_color(t.blocked).tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); }).child("⚠")))
        .when(!collapsed, el => el.child(icon))
        .when(collapsed, el => el.child(div().relative().flex_none().child(icon).when(Boolean(m), el => el.child(badge))))
        .when(!collapsed, el => el.child(div().flex_1().truncate().child(m ?? "This computer"))
          .when(!connected && !rebuilt && !login, el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child((machine?.state ?? "asleep").replace(/_/g, " "))))
          .when(rebuilt, el => el.child(h_flex().flex_none().gap(3).items_center()
            .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
            .child(div().id(`machine-connect-${m}`).text_color(repair?.error ? t.blocked : t.muted)
              .hover(s => s.text_color(t.foreground))
              .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
              .on_click((_e, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
              .child(repair?.busy ? "Connecting…" : "Connect"))))
          .when(connected, el => el.child(div().id(`machine-add-${m ?? "local"}`).flex_none().px(4).rounded(4).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`New space on ${m ?? "this computer"}`)
            .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); }).child("+")))
          .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
          .when(mine.length > 0, el => el.child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10.5).flex_none().text_color(t.dim))));
      yCursor += 24 + headMt + 2;
      if (rebuilt) { before += 1; return [head]; }
      const guidance = login
        ? collapsed
          ? [h_flex().id(`machine-login-rail-${m}`).w(28).h(44).flex_none().items_center().justify_center().rounded(6)
              .text_size(12).text_color(t.blocked).hover(s => s.bg(t.hover)).cursor_pointer()
              .tooltip(`${m} needs a login: run ${login}`)
              .on_click(() => run("app.settings", { section: "machines" })).child("⚠")]
          : [v_flex().h(44).px(8).pb(6).gap(3).flex_none()
              .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
              .child(h_flex().gap(5).items_center()
                .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
                .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
                  .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
                  .child(this.copiedLogin === login ? "Copied" : "Copy")))]
        : [];
      if (guidance.length) yCursor += 44;
      const expandedMine = [];
      if (!folded) {
        if (mine.length) {
          for (let mi = 0; mi < mine.length; mi++) {
            const r = mine[mi];
            const block = drawWithAgents(r, mi === 0);
            const kidsH = computeChildrenHeight(r.w.id);
            if (r.w.active && this.activeAt < 0) {
              this.activeAt = before + 1 + guidance.length + expandedMine.length;
              this.activeRange = [yCursor, yCursor + block.spaceRowH + kidsH];
            }
            yCursor += block.spaceRowH + kidsH;
            expandedMine.push(...block.rows);
          }
        } else if (loading(m)) {
          expandedMine.push(loadingRow(m));
          yCursor += 28;
        }
      } else if (agentData) {
        for (const r of mine) {
          for (const { agent } of agentData.bySpace.get(r.w.id) ?? []) orderedAgents.push(agent.address);
        }
      }
      const items = [head, ...guidance, ...expandedMine];
      before += items.length;
      return items;
    });
    this.totalHeight = yCursor + 6;
    if (agentData) setAgentOrder(orderedAgents);
    return [...pinnedRows, ...body];
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).max_w(110).truncate().tooltip(where).child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t, fill, fromIndex, sp, spaceAgents = [], isSpaceFolded = false, isFirstInGroup = false) {
    const on = w.active;
    const emoji = EMOJI.exec(w.name)?.[0];
    const letters = lettersOn();
    const hasAgents = spaceAgents.length > 0;
    const hasFocusedChild = hasAgents && !isSpaceFolded && spaceAgents.some(({ agent }) => agent.focused);
    const topAgentStatus = hasAgents
      ? spaceAgents.reduce((top, { state }) => (urgency(state) > urgency(top) ? state : top), null)
      : null;
    const folderGlyph = hasAgents && !isSpaceFolded ? "folder-open" : "folder";
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .mt(tree ? 1 : isFirstInGroup ? 2 : 7)
      .pl(5)
      .pr(8)
      .h(tree ? 27 : 29)
      .flex_none()
      .justify_center()
      .rounded(7)
      // When an inner agent pill is already focused, keep the Space header lightly tinted so the two pills never fuse!
      .when(on && !hasFocusedChild, (el) => el.bg(t.selected))
      .when(on && hasFocusedChild, (el) => el.bg(withAlpha(t.selected, "52")))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressed === null) return;
        const source = sp.find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex(s => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) {
          if (isSpaceFolded && hasAgents) this.toggleSpaceFold(w.id, cx);
          run("space.select", { id: w.id });
        }
        cx.notify();
      })
      .on_mouse_down("right", (e, cx) => {
        cx.stop_propagation();
        this.menu(w, e);
      })
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .when(Boolean(tree), el => el.pl(20).child(svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)))
          .when(!tree && letters, el => el.child(letterMark(w.name, fill, 18, 10.5)))
          .when(!tree && !letters, el =>
            el.child(
              h_flex()
                .id(`space-fold-${w.id}`)
                .size(18)
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(4)
                .when(hasAgents, b =>
                  b
                    .cursor_pointer()
                    .hover(s => s.bg(t.hover))
                    .tooltip(isSpaceFolded ? `展开 ${spaceAgents.length} 个 Agent` : "折叠 Agent 列表")
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_mouse_up("left", (_e, cx) => {
                      cx.stop_propagation();
                      this.toggleSpaceFold(w.id, cx);
                    })
                )
                .child(
                  emoji
                    ? div().text_size(13).child(emoji)
                    : svg(`mods/sheet-side-plus/${folderGlyph}.svg`).size(14.5).flex_none().text_color(on ? t.accent : t.muted)
                )
            )
          )
          .child(
            div()
              .flex_initial()
              .min_w(SIDE_MIN)
              .truncate()
              .text_size(13)
              .font_semibold()
              .text_color(on ? t.foreground : t.muted)
              .child(emoji && !tree ? w.name.slice(emoji.length).trimStart() : w.name)
          )
          .child(g ? this.gitTail(g, tree, w.name, t).opacity(on ? 0.85 : 0.6) : div().flex_1())
          .when(hasAgents && isSpaceFolded, el =>
            el
              .child(
                div()
                  .px(5)
                  .py(1)
                  .rounded(999)
                  .bg(withAlpha(t.raised || t.hover, "cc"))
                  .text_size(10)
                  .text_color(t.dim)
                  .child(String(spaceAgents.length))
              )
              .when(topAgentStatus === "blocked" || topAgentStatus === "working" || topAgentStatus === "done", b =>
                b.child(mark(t, topAgentStatus, true))
              )
          )
      );
  }

  compact({ w, tree }, t, fill, spaceAgents = [], isSpaceFolded = false, isFirstInGroup = false) {
    const on = w.active;
    const emoji = EMOJI.exec(w.name)?.[0];
    const hasAgents = spaceAgents.length > 0;
    const hasFocusedChild = hasAgents && !isSpaceFolded && spaceAgents.some(({ agent }) => agent.focused);
    const topAgentStatus = hasAgents
      ? spaceAgents.reduce((top, { state }) => (urgency(state) > urgency(top) ? state : top), null)
      : null;
    const folderGlyph = hasAgents && !isSpaceFolded ? "folder-open" : "folder";
    const foldStatus = isSpaceFolded && (topAgentStatus === "blocked" || topAgentStatus === "working" || topAgentStatus === "done") ? topAgentStatus : null;
    const statusDot = foldStatus === "blocked" ? t.blocked : foldStatus === "working" ? t.working : foldStatus === "done" ? t.done : null;
    // Exact same height, margin, and folder/branch/letter/emoji icon as the expanded row -> 1:1 pixel lock!
    return h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(28)
      .h(tree ? 27 : 29)
      .mt(tree ? 1 : isFirstInGroup ? 2 : 7)
      .flex_none()
      .rounded(7)
      .justify_center()
      .items_center()
      .cursor_pointer()
      .when(on && !hasFocusedChild, (el) => el.bg(t.selected))
      .when(on && hasFocusedChild, (el) => el.bg(withAlpha(t.selected, "52")))
      .when(!on && Boolean(statusDot), (el) => el.bg(withAlpha(statusDot, "26")).border_1().border_color(withAlpha(statusDot, "78")))
      .when(on && Boolean(statusDot), (el) => el.border_1().border_color(withAlpha(statusDot, "88")))
      .when(!on && !statusDot, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", (e, cx) => {
        cx.stop_propagation();
        this.menu(w, e);
      })
      .tooltip(w.name)
      .child(
        div()
          .flex_none()
          .child(
            tree
              ? svg("mods/workspace-chrome/branch.svg").size(13).flex_none().text_color(t.dim)
              : lettersOn()
                ? letterMark(w.name, fill, 18, 10.5)
                : emoji
                  ? div().text_size(13).child(emoji)
                  : svg(`mods/sheet-side-plus/${folderGlyph}.svg`).size(14.5).flex_none().text_color(on ? t.accent : statusDot || t.muted)
          )
      )
      .when(foldStatus === "blocked", el =>
        el.child(
          h_flex()
            .absolute()
            .top(-2)
            .right(-2)
            .size(11)
            .rounded_full()
            .items_center()
            .justify_center()
            .border_1()
            .border_color(t.chrome)
            .bg(t.blocked)
            .text_size(8.5)
            .font_bold()
            .text_color(t.accent_foreground || "#0b0e17")
            .child("!")
        )
      )
      .when(Boolean(statusDot) && foldStatus !== "blocked", el =>
        el.child(
          div()
            .absolute()
            .top(-1)
            .right(-1)
            .size(8)
            .rounded_full()
            .border_1()
            .border_color(t.chrome)
            .bg(statusDot)
        )
      );
  }

  rows(t, collapsed, sp, agentData = null, agentList = null) {
    const ms = machines();
    const colors = { ...(shared("space.colors") ?? {}) };
    let changed = false;
    // Absent spaces can be on a machine whose layout has not loaded yet.
    if (sp.length && this.machinesLoaded && ms.length && ms.every(m => m.layout === "ready")
      && this.machines.every(m => m.state === "connected" && ms.some(slot => slot.name === m.name))) {
      const ids = new Set(sp.map(p => p.id));
      for (const id of Object.keys(colors)) {
        if (ids.has(id)) continue;
        delete colors[id];
        changed = true;
      }
    }
    const counts = new Map(PALETTE.map(([token]) => [token, 0]));
    for (const color of Object.values(colors)) if (counts.has(color)) counts.set(color, counts.get(color) + 1);
    for (const p of sp) {
      if (colors[p.id] || p.name === "~") continue;
      let color = DEFAULT_COLOR;
      for (const [token, count] of counts) if (count < counts.get(color)) color = token;
      colors[p.id] = color;
      counts.set(color, counts.get(color) + 1);
      changed = true;
    }
    if (changed) setShared("space.colors", colors);
    return this.grouped(t, collapsed, sp, ms, colors, agentData, agentList);
  }
}
