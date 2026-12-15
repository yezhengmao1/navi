// Picker Plus (Ctrl+Shift+K): Quick switcher for Spaces, Agents, and Tabs
// with clean human-readable names (matching sheet-side-plus), live icons,
// fuzzy search across space/title/cwd/program, and direct pane focus.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, machines, panes, spaces, terminals, run, theme, settings, props, closeOverlay, checking, shared, setShared } from "herdr";

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
const KEYS_BOUND_KEY = Symbol.for("herdr.pickerPlus.keysBound.v1");
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

const clean = (s) =>
  (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const c = hex.slice(1);
  if (c.length === 3 || c.length === 4) return `#${c[0]}${c[0]}${c[1]}${c[1]}${c[2]}${c[2]}${alphaHex}`;
  return `#${c.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function pathBase(p) {
  if (!p) return "";
  const c = String(p).replace(/[\\/]+$/, "");
  if (!c || c === "/" || /^[A-Za-z]:$/.test(c)) return c;
  return c.split(/[\\/]/).pop() || "";
}

function isGenericName(s, program) {
  const t = String(s || "").trim();
  if (!t || /^\d+$/.test(t)) return true;
  const low = t.toLowerCase();
  if (low === "terminal" || low === "shell" || low === "bash" || low === "zsh" || low === "sh" || low === "pi") return true;
  if (program?.name && low === program.name.toLowerCase()) return true;
  if (program?.key && low === program.key.toLowerCase()) return true;
  return false;
}

function spaceColors(allSpaces) {
  const sp = allSpaces ?? spaces();
  const ids = new Set(sp.map((p) => p.id));
  const cur = shared("space.colors") ?? {};
  const kept = Object.fromEntries(Object.entries(cur).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(cur).length;
  for (const p of sp) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}

function spaceColor(t, p, colorMap) {
  if (p.name === "~") return t.dim;
  const c = (colorMap ?? spaceColors())[p.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function resolveAgentName(a, tab, pane, manyInTab) {
  const program = pane?.program ?? a.program;
  const progName = program?.name;
  const live = clean(pane?.title ?? a.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test((pane?.title ?? a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling =
    live &&
    live !== (pane?.terminal ?? a.address) &&
    live !== progName &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== program?.key;
  const cwdBase = pathBase(pane?.cwd || a.cwd || "");

  let raw = "";
  if (telling) raw = live;
  else if (!manyInTab && tab && !isGenericName(tab.name, program)) raw = tab.name.trim();
  else if (a.name && !isGenericName(a.name, program)) raw = a.name.trim();
  else raw = progName || cwdBase || "Agent";

  let text = String(raw).trim();
  if (program?.icon) text = text.replace(/^π\s*[-·:]\s*/u, "").trim();

  let sub = "";
  const sepIdx = text.lastIndexOf(" - ");
  if (sepIdx > 0) {
    const head = text.slice(0, sepIdx).trim();
    const tail = text.slice(sepIdx + 3).trim();
    if (head && tail) {
      text = head;
      sub = tail;
    }
  }
  if (!sub && cwdBase && cwdBase.toLowerCase() !== text.toLowerCase()) {
    sub = cwdBase;
  }
  return { name: text || progName || cwdBase || "Agent", sub, raw, cwdBase };
}

export default class PickerPlus extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({ placeholder: "搜索 Space、Agent、标签或目录…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      const pickable = this.rows().filter((r) => r.kind !== "head");
      this.at = this.filter ? Math.max(0, pickable.findIndex((r) => r.kind === "agent" || r.kind === "tab")) : 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.go(this.rows().filter((r) => r.kind !== "head")[this.at], cx));
    this.input.focus();
    this.at = null;
    this.scroll = 0;
    this.pendingRevealRow = null;
    this.handle = cx.focus_handle();
    if (!checking()) {
      if (!globalThis[KEYS_BOUND_KEY]) {
        globalThis[KEYS_BOUND_KEY] = true;
        cx.bind_keys([
          { keystroke: "left", action: "picker-plus::prev-group", context: "PickerPlusEmpty" },
          { keystroke: "right", action: "picker-plus::next-group", context: "PickerPlusEmpty" },
          { keystroke: "left", action: "picker-plus::prev-group", context: "PickerPlusEmpty && Input" },
          { keystroke: "right", action: "picker-plus::next-group", context: "PickerPlusEmpty && Input" },
          { keystroke: "left", action: "picker-plus::prev-group", context: "PickerPlusEmpty && TextInput" },
          { keystroke: "right", action: "picker-plus::next-group", context: "PickerPlusEmpty && TextInput" },
          { keystroke: "tab", action: "picker-plus::next-group", context: "PickerPlus" },
          { keystroke: "shift-tab", action: "picker-plus::prev-group", context: "PickerPlus" },
          { keystroke: "tab", action: "picker-plus::next-group", context: "PickerPlus && Input" },
          { keystroke: "shift-tab", action: "picker-plus::prev-group", context: "PickerPlus && Input" },
          { keystroke: "tab", action: "picker-plus::next-group", context: "PickerPlus && TextInput" },
          { keystroke: "shift-tab", action: "picker-plus::prev-group", context: "PickerPlus && TextInput" },
        ]);
      }
      cx.timer.after(300, () => this.input?.focus());
    }
  }

  dismiss() {
    if (props()?.overlay) closeOverlay(props().overlay);
  }

  close() {
    this.input?.release();
    this.input = null;
  }

  groupIndex(rows, pickable) {
    const groups = [];
    let pIdx = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.kind === "head") {
        groups.push({ id: r.w.id, w: r.w, headRowIdx: i, firstPickIdx: -1 });
      } else {
        const g = groups[groups.length - 1];
        if (g && g.firstPickIdx < 0 && (r.kind === "agent" || r.kind === "tab") && r.w?.id === g.id) {
          g.firstPickIdx = pIdx;
        }
        pIdx += 1;
      }
    }
    return groups.filter((g) => g.firstPickIdx >= 0);
  }

  jumpGroup(delta, cx) {
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind !== "head");
    const groups = this.groupIndex(rows, pickable);
    if (!groups.length) return;
    const curAt = Math.max(0, Math.min(this.at ?? 0, Math.max(0, pickable.length - 1)));
    const sel = pickable[curAt];
    const curGIdx = sel?.w?.id ? groups.findIndex((g) => g.id === sel.w.id) : -1;
    const nextGIdx =
      curGIdx < 0
        ? delta > 0
          ? 0
          : groups.length - 1
        : (curGIdx + delta + groups.length) % groups.length;
    const target = groups[nextGIdx];
    this.at = target.firstPickIdx;
    this.pendingRevealRow = target.headRowIdx;
    cx.notify();
  }

  jumpToSpace(spaceId, cx) {
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind !== "head");
    const groups = this.groupIndex(rows, pickable);
    const target = groups.find((g) => g.id === spaceId);
    if (!target) return;
    this.at = target.firstPickIdx;
    this.pendingRevealRow = target.headRowIdx;
    this.input?.focus();
    cx.notify();
  }

  rows(allSpacesArg = null) {
    const f = this.filter.trim().toLowerCase();
    const allSpaces = allSpacesArg ?? (spaces() ?? []);
    const allAgents = agents() ?? [];
    const allPanes = panes() ?? [];
    const live = (terminals() ?? []).filter((x) => x.state === "live");
    const paneById = new Map(allPanes.map((p) => [p.pane, p]));
    const panesByTab = new Map();
    for (const p of allPanes) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
    }
    const childrenByParent = new Map();
    for (const x of live) {
      if (!x.parent) continue;
      if (!childrenByParent.has(x.parent)) childrenByParent.set(x.parent, []);
      childrenByParent.get(x.parent).push(x.address);
    }
    const teamOf = (addr) => {
      let n = 0;
      const walk = (a) => {
        const kids = childrenByParent.get(a);
        if (!kids) return;
        for (const k of kids) {
          n += 1;
          walk(k);
        }
      };
      walk(addr);
      return n;
    };

    const groups = allSpaces.map((w) => {
      const spaceAgents = allAgents.filter((a) => a.space === w.id);
      const tabById = new Map((w.tabs ?? []).map((tb) => [tb.id, tb]));
      const agentCountByTab = new Map();
      for (const a of spaceAgents) agentCountByTab.set(a.tab, (agentCountByTab.get(a.tab) || 0) + 1);

      const spaceRepo = pathBase(
        (panesByTab.get(w.tabs?.[0]?.id) ?? []).find((p) => p.cwd)?.cwd || w.folder || ""
      );

      // Build clean entries for every agent in this space
      const rawItems = spaceAgents.map((a) => {
        const tab = tabById.get(a.tab);
        const pane = paneById.get(a.pane);
        const many = (agentCountByTab.get(a.tab) || 0) > 1;
        const resolved = resolveAgentName(a, tab, pane, many);
        // Hide subtag if it duplicates the space's default folder
        let sub = resolved.sub;
        if (sub && spaceRepo && sub.toLowerCase() === spaceRepo.toLowerCase() && resolved.name.toLowerCase() !== spaceRepo.toLowerCase()) {
          sub = "";
        }
        return {
          kind: "agent",
          w,
          tab,
          agent: a,
          name: resolved.name,
          sub,
          raw: resolved.raw,
          cwdBase: resolved.cwdBase,
          team: teamOf(a.address),
          status: a.status,
          here: Boolean(a.focused),
          program: pane?.program ?? a.program,
        };
      });

      // Disambiguate identical (name + sub) siblings with #1, #2
      const dupCounts = new Map();
      for (const it of rawItems) {
        const k = `${it.name}|${it.sub}`;
        dupCounts.set(k, (dupCounts.get(k) || 0) + 1);
      }
      const dupSeen = new Map();
      for (const it of rawItems) {
        const k = `${it.name}|${it.sub}`;
        if ((dupCounts.get(k) || 0) > 1) {
          const n = (dupSeen.get(k) || 0) + 1;
          dupSeen.set(k, n);
          it.sub = it.sub ? `${it.sub} #${n}` : `#${n}`;
        }
      }

      // Also include non-agent tabs (e.g. main.pdf, Review, Swarm, plain shell)
      for (const tb of w.tabs ?? []) {
        if ((agentCountByTab.get(tb.id) || 0) > 0) continue;
        const tbPanes = panesByTab.get(tb.id) ?? [];
        const lead = tbPanes[0];
        const cwdBase = pathBase(lead?.cwd || w.folder || "");
        const tabTitle = !isGenericName(tb.name, lead?.program)
          ? tb.name.trim()
          : cwdBase || lead?.program?.name || "Terminal";
        rawItems.push({
          kind: "tab",
          w,
          tab: tb,
          agent: null,
          name: tabTitle,
          sub: cwdBase && cwdBase.toLowerCase() !== tabTitle.toLowerCase() ? cwdBase : "",
          raw: tb.name,
          cwdBase,
          team: 0,
          status: tb.status || null,
          here: Boolean(w.active && tb.active),
          program: lead?.program || null,
        });
      }

      const items = f
        ? rawItems.filter((it) =>
            [w.name, w.machine || "", spaceRepo, it.name, it.sub, it.raw, it.cwdBase, it.program?.name || ""]
              .join(" ")
              .toLowerCase()
              .includes(f)
          )
        : rawItems;

      const rank =
        items.some((i) => i.status === "blocked")
          ? 4
          : items.some((i) => i.status === "working")
            ? 3
            : w.active
              ? 2
              : items.some((i) => i.kind === "agent")
                ? 1
                : 0;
      return { w, items, rank, spaceRepo };
    });

    const visibleGroups = groups.filter((g) => g.items.length > 0);
    visibleGroups.sort((a, b) => b.rank - a.rank);

    const out = [];
    for (const g of visibleGroups) {
      out.push({ kind: "head", w: g.w, spaceRepo: g.spaceRepo });
      for (const it of g.items) out.push(it);
    }
    if (!f || "new tab".includes(f) || "新建标签".includes(f)) out.push({ kind: "new" });
    if (!f || "new space".includes(f) || "新建".includes(f)) {
      out.push({ kind: "space", machine: null });
      const connectedMachines = (machines() ?? [])
        .filter((m) => m?.name && (m.layout === "ready" || m.state === "connected"))
        .map((m) => m.name);
      for (const m of connectedMachines) out.push({ kind: "space", machine: m });
    }
    return out;
  }

  go(r) {
    if (!r) return;
    this.dismiss();
    if (r.kind === "agent") run("pane.focus", { pane: r.agent.pane });
    else if (r.kind === "tab") run("tab.select", { id: r.tab.id });
    else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space") run("space.new", { machine: r.machine ?? "" });
  }

  statusBadge(t, st) {
    if (st === "blocked") {
      return h_flex()
        .h(18)
        .px(6)
        .flex_none()
        .items_center()
        .rounded(5)
        .bg(withAlpha(t.blocked, "28"))
        .text_size(10.5)
        .font_semibold()
        .text_color(t.blocked)
        .child("Needs you");
    }
    if (st === "working") {
      return h_flex().size(10).rounded_full().flex_none().items_center().justify_center()
        .bg(withAlpha(t.working, "30"))
        .child(div().size(5.5).rounded_full().bg(t.working));
    }
    if (st === "done") {
      return div().size(6.5).rounded_full().flex_none().bg(t.done);
    }
    return null;
  }

  render() {
    const t = theme();
    const allSpaces = spaces() ?? [];
    const colorMap = spaceColors(allSpaces);
    const rows = this.rows(allSpaces);
    const pickable = rows.filter((r) => r.kind !== "head");
    const catGroups = this.groupIndex(rows, pickable);
    if (this.at === null) {
      this.at = Math.max(0, pickable.findIndex((r) => r.here));
    }
    this.at = Math.max(0, Math.min(this.at, Math.max(0, pickable.length - 1)));
    const sel = pickable[this.at];
    const activeSpaceId = sel?.w?.id ?? null;

    const H = { head: 28, agent: 32, tab: 32, new: 34, space: 30 };
    const tops = [];
    let y = 0;
    rows.forEach((r) => {
      tops.push(y);
      y += H[r.kind] ?? 32;
    });
    const total = y;
    const maxListH = 400;
    const height = Math.min(maxListH, this.listHeight ?? maxListH);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    if (this.pendingRevealRow !== null && this.pendingRevealRow < tops.length) {
      const targetTop = tops[this.pendingRevealRow];
      this.scroll = Math.max(0, Math.min(targetTop, maxScroll));
      this.pendingRevealRow = null;
    }
    const si = rows.indexOf(sel);
    if (si >= 0) {
      if (tops[si] < this.scroll) this.scroll = tops[si];
      if (tops[si] + (H[sel.kind] ?? 32) > this.scroll + height) {
        this.scroll = tops[si] + (H[sel.kind] ?? 32) - height;
      }
    }
    const place = (el, i) =>
      fixed
        ? el
            .absolute()
            .left(0)
            .right(0)
            .top(tops[i] - this.scroll)
            .bottom(height - (tops[i] + (H[rows[i].kind] ?? 32) - this.scroll))
        : el;
    const visible = (i) =>
      !fixed || (tops[i] + (H[rows[i].kind] ?? 32) > this.scroll && tops[i] < this.scroll + height);

    const row = (r) => {
      if (r.kind === "head") {
        return h_flex()
          .px(10)
          .pt(8)
          .pb(2)
          .gap(7)
          .items_center()
          .text_size(11.5)
          .font_semibold()
          .text_color(t.muted)
          .child(
            h_flex()
              .size(18)
              .rounded(5)
              .bg(spaceColor(t, r.w, colorMap))
              .items_center()
              .justify_center()
              .text_size(10)
              .font_bold()
              .text_color("#ffffff")
              .child(spaceAvatar(r.w.name))
          )
          .child(div().child(r.w.name))
          .when(Boolean(r.spaceRepo), (el) => el.child(div().text_size(10.5).font_normal().text_color(t.dim).child(r.spaceRepo)))
          .child(div().flex_1())
          .when(Boolean(r.w.machine), (el) => el.child(div().text_size(10.5).font_normal().text_color(t.dim).child(r.w.machine)));
      }
      const on = r === sel;
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "新建标签页" : r.machine ? `在 ${r.machine} 新建 Space` : "在本机新建 Space";
        return h_flex()
          .id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`)
          .mx(4)
          .when(r.kind === "new", (el) => el.mt(4))
          .px(10)
          .h(30)
          .items_center()
          .rounded(7)
          .gap(8)
          .text_size(12.5)
          .text_color(t.muted)
          .cursor_pointer()
          .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(div().w(14).text_center().child("+"))
          .child(label);
      }

      const pic = appIcon(r.program, 14, t);
      const badge = this.statusBadge(t, r.status);
      const rightLabel = r.program?.name || (r.kind === "tab" ? "Tab" : "");
      return h_flex()
        .id(r.kind === "agent" ? `pk-ag-${r.agent.address}` : `pk-tb-${r.tab.id}`)
        .mx(4)
        .px(10)
        .h(32)
        .rounded(7)
        .gap(8)
        .items_center()
        .cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => this.go(r))
        .child(
          pic ??
            svg(r.name.endsWith(".pdf") ? "mods/files/file.svg" : "mods/workspace-chrome/terminal.svg")
              .size(13.5)
              .flex_none()
              .text_color(t.dim)
        )
        .child(
          h_flex()
            .flex_1()
            .min_w(0)
            .items_baseline()
            .gap(6)
            .child(
              div()
                .min_w(0)
                .truncate()
                .text_size(13)
                .text_color(t.foreground)
                .when(r.here, (d) => d.font_semibold())
                .child(r.name)
            )
            .when(Boolean(r.sub), (el) =>
              el.child(div().flex_none().text_size(11).text_color(t.dim).child(r.sub))
            )
        )
        .when(Boolean(badge), (el) => el.child(badge))
        .when(Boolean(rightLabel), (el) =>
          el.child(div().flex_none().text_size(11).text_color(t.dim).child(rightLabel + (r.team ? ` +${r.team}` : "")))
        );
    };

    const isEmptyFilter = !this.filter;
    return v_flex()
      .id("picker-plus")
      .track_focus(this.handle)
      .key_context(isEmptyFilter ? "PickerPlus PickerPlusEmpty" : "PickerPlus")
      .on_action("picker-plus::prev-group", (_e, cx) => this.jumpGroup(-1, cx))
      .on_action("picker-plus::next-group", (_e, cx) => this.jumpGroup(1, cx))
      .w_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.dismiss();
        if (k === "down" && pickable.length) this.at = (this.at + 1) % pickable.length;
        else if (k === "up" && pickable.length) this.at = (this.at + pickable.length - 1) % pickable.length;
        else if (k === "right" && (isEmptyFilter || e.modifiers?.alt || e.modifiers?.control)) {
          this.jumpGroup(1, cx);
          cx.stop_propagation();
          return;
        } else if (k === "left" && (isEmptyFilter || e.modifiers?.alt || e.modifiers?.control)) {
          this.jumpGroup(-1, cx);
          cx.stop_propagation();
          return;
        } else if (k === "tab") {
          this.jumpGroup(e.modifiers?.shift ? -1 : 1, cx);
          cx.stop_propagation();
          return;
        } else if (k === "d" && e.modifiers.control) {
          if (sel?.tab?.id) {
            this.dismiss();
            run("tab.close", { id: sel.tab.id });
          }
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .items_center()
          .child(div().flex_1().text_size(14.5).font_semibold().text_color(t.foreground).child("快速跳转"))
          .child(
            div()
              .id("picker-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.dismiss())
              .child("Esc")
          )
      )
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(8)
          .border_1()
          .border_color(t.accent)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground))
      )
      .when(catGroups.length > 1, (el) =>
        el.child(
          h_flex()
            .id("picker-cat-strip")
            .flex_none()
            .gap(5)
            .items_center()
            .overflow_x_scroll()
            .children(
              catGroups.map((g) => {
                const isCur = g.id === activeSpaceId;
                return h_flex()
                  .id(`pk-cat-${g.id}`)
                  .h(24)
                  .px(8)
                  .gap(5)
                  .flex_none()
                  .items_center()
                  .rounded(6)
                  .text_size(11.5)
                  .cursor_pointer()
                  .when(isCur, (b) => b.bg(t.selected).text_color(t.foreground).font_semibold().border_1().border_color(withAlpha(t.accent, "88")))
                  .when(!isCur, (b) => b.bg(withAlpha(t.raised || t.hover, "99")).text_color(t.muted).border_1().border_color(t.border).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => this.jumpToSpace(g.id, cx))
                  .child(div().size(6.5).rounded_full().flex_none().bg(spaceColor(t, g.w, colorMap)))
                  .child(g.w.name);
              })
            )
        )
      )
      .child(
        v_flex()
          .id("picker-list")
          .relative()
          .h(Math.min(maxListH, total))
          .min_h(0)
          .on_size_change((size, cx) => {
            const z = settings()?.zoom || 1;
            const h = Math.max(120, Math.floor(size.height / z));
            if (Math.abs(h - (this.listHeight ?? 0)) > 6) {
              this.listHeight = h;
              cx.notify();
            }
          })
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(0, Math.min(maxScroll, this.scroll - (e.delta?.y ?? 0)));
              while (this.at < pickable.length - 1 && tops[rows.indexOf(pickable[this.at])] < this.scroll) this.at++;
              while (this.at > 0 && tops[rows.indexOf(pickable[this.at])] + (H[pickable[this.at].kind] ?? 32) > this.scroll + height) this.at--;
              cx.notify();
            })
          )
          .children(rows.map((r, i) => (visible(i) ? place(row(r), i) : null)).filter(Boolean))
      )
      .child(
        h_flex()
          .pt(6)
          .border_t(1)
          .border_color(t.border)
          .gap(14)
          .text_size(11)
          .text_color(t.dim)
          .child("↑↓ 选择")
          .child("←→ / Tab 切类别")
          .child("Enter 跳转")
          .child("Ctrl+D 关闭标签")
          .child("Esc 关闭")
      );
  }
}
