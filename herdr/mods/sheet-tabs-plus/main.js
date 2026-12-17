import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, machines, checking, run, openOverlay, closeOverlay, props, theme, window, shared, setShared, layout, settings } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
import { readCachedBadge, pollLiteBadge, subscribeMonitorBadge, formatRateCompact, onMonitorBadgeMove, onMonitorBadgeHover } from "./sysbadge.js";
import { quotaStore, isQuotaBusy, healStaleBusy, subscribeQuota, refreshAllQuotas, quotaColor, onQuotaBadgeMove, onQuotaBadgeHover } from "./quotabadge.js";


// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// Black or white text, whichever reads better on a program's background.
function inkOn(hex) {
  const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map(i => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map(i => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const c = hex.slice(1);
  if (c.length === 3 || c.length === 4) return `#${c[0]}${c[0]}${c[1]}${c[1]}${c[2]}${c[2]}${alphaHex}`;
  return `#${c.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function workingDot(t) {
  return h_flex().size(10).rounded_full().flex_none().items_center().justify_center()
    .bg(withAlpha(t.working, "30"))
    .child(div().size(5.5).rounded_full().bg(t.working));
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

let panelsCache = null;

function savedPanels() {
  if (panelsCache) return panelsCache;
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) {
      panelsCache = panels;
      return panelsCache;
    }
  } catch {}
  panelsCache = {};
  return panelsCache;
}

export default class Tabs extends View {
  init(_props, cx) {
    // Opened as the popup listing tabs scrolled out of view.
    if (props()?.hidden) {
      this.menu = { ids: props().hidden, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };
    this.badgeMachine = null;
    this.badgeKey = "";
    this.badgeBusy = false;
    this.badgePollAt = 0;
    this.badgeFailBackoffUntil = 0;
    this.badgeDirty = false;
    this.unsubBadge = null;
    this.quotaKey = "";
    this.quotaDirty = false;
    this.unsubQuota = null;
    if (!checking()) {
      this.unsubBadge = subscribeMonitorBadge(() => {
        this.badgeDirty = true;
      });
      this.unsubQuota = subscribeQuota(() => {
        this.quotaDirty = true;
      });
      cx.timer.after(400, (cx) => this.refreshBadge(cx, true));
      cx.timer.after(900, (cx) => {
        if (window()?.visible !== false) refreshAllQuotas(false, cx);
      });
      // Auto-restore desktop pet on startup (free dragged pos if set, else top-right of input box)
      cx.timer.after(320, () => {
        if (shared("navi-pet.visible") === false) return;
        if (globalThis[Symbol.for("herdr.naviPet.overlayId.v1")]) return;
        const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1254;
        const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 682;
        const docked = shared("navi-pet.docked") !== false;
        const free = shared("navi-pet.freePos");
        let x, y;
        if (!docked && free && typeof free.x === "number" && typeof free.y === "number") {
          x = Math.max(8, Math.min(winW - 129, Math.round(free.x)));
          y = Math.max(50, Math.min(winH - 136, Math.round(free.y)));
        } else {
          const panel = findNode(layout(), "panel");
          const panelW = panel && !panel.hidden ? ((panel.size?.px ?? 320) + 1) : 0;
          x = Math.max(56, Math.round(winW - 8 - panelW - 22 - 121));
          y = Math.max(52, Math.round(winH - 109 - 128 + 4));
        }
        openOverlay({
          mod: "navi-pet",
          kind: "window",
          frame: "none",
          at: { x, y },
          props: { placed: true, x, y },
        });
      });
      cx.timer.every(2000, (cx) => {
        const w = window();
        if (w?.visible === false) return;
        let needNotify = false;
        if (this.badgeDirty) {
          this.badgeDirty = false;
          const b = readCachedBadge(this.badgeMachine);
          const k = b ? `${b.machine}|${Math.round(b.cpuPct)}|${Math.round(b.memPct)}|${formatRateCompact(b.rxBps)}|${formatRateCompact(b.txBps)}|${b.rttMs >= 350 ? 2 : b.rttMs >= 150 ? 1 : 0}` : "";
          if (k !== this.badgeKey) {
            this.badgeKey = k;
            needNotify = true;
          }
        }
        if (this.quotaDirty) {
          this.quotaDirty = false;
          const qs = quotaStore();
          const qk = `${qs.updatedAt}|${qs.agy?.geminiWeekly ?? ""}|${qs.agy?.gemini5h ?? ""}|${qs.codex?.weekly?.remainingPct ?? ""}|${qs.busy ? 1 : 0}`;
          if (qk !== this.quotaKey) {
            this.quotaKey = qk;
            needNotify = true;
          }
        }
        if (needNotify) cx.notify();
        const now = Date.now();
        const dueInterval = w?.active === false ? 20000 : 8000;
        if (now >= this.badgeFailBackoffUntil && now - this.badgePollAt >= dueInterval) {
          this.refreshBadge(cx, false);
        }
        const qs = quotaStore();
        if (healStaleBusy(qs, now)) {
          this.quotaDirty = true;
        }
        const quotaDue = w?.active === false ? 600000 : 300000; // 5m active, 10m unfocused
        if (qs.wantRefresh && !isQuotaBusy(qs)) {
          refreshAllQuotas(true, cx);
        } else if (!isQuotaBusy(qs) && now - (qs.lastAttemptAt || 0) >= quotaDue) {
          refreshAllQuotas(false, cx);
        }
      });
    }
  }

  close() {
    this.unsubBadge?.();
    this.unsubBadge = null;
    this.unsubQuota?.();
    this.unsubQuota = null;
  }

  activeBadgeMachine(activeSpace = null) {
    const sp = activeSpace ?? spaces().find(s => s.active);
    if (sp?.machine) return sp.machine;
    const ms = machines() ?? [];
    const ready = ms.find(m => m?.name && (m.layout === "ready" || m.state === "connected"));
    return ready?.name || ms[0]?.name || null;
  }

  refreshBadge(cx, force = false) {
    if (checking() || this.badgeBusy) return;
    const w = window();
    if (!force && w?.visible === false) return;
    const target = this.activeBadgeMachine();
    this.badgeMachine = target;
    if (!target) return;
    const now = Date.now();
    if (!force && (now < this.badgeFailBackoffUntil || now - this.badgePollAt < 6000)) return;
    this.badgeBusy = true;
    this.badgePollAt = now;
    cx.spawn(async (cx) => {
      try {
        const res = await pollLiteBadge(target);
        if (!res?.ok) {
          this.badgeFailBackoffUntil = Date.now() + 20000;
        } else {
          this.badgeFailBackoffUntil = 0;
        }
        const b = res?.entry;
        const k = b ? `${b.machine}|${Math.round(b.cpuPct)}|${Math.round(b.memPct)}|${formatRateCompact(b.rxBps)}|${formatRateCompact(b.txBps)}|${b.rttMs >= 350 ? 2 : b.rttMs >= 150 ? 1 : 0}` : "";
        if (k !== this.badgeKey) {
          this.badgeKey = k;
          cx.notify();
        }
      } catch {
        this.badgeFailBackoffUntil = Date.now() + 20000;
      } finally {
        this.badgeBusy = false;
      }
    });
  }

  // The scroll position only settles after layout: look once things have moved.
  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, cx => {
      this.measuring = null;
      // Size observers schedule a fresh measurement when the strip gets space.
      const next = this.hidden(), key = e => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) { this.edges = next; cx.notify(); }
    });
  }

  // Tabs at least partly scrolled out of view on each side, nearest first.
  hidden() {
    const off = this.scroll.offset().x, view = this.scroll.viewport_size().width;
    const left = [], right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    panelsCache = { ...panels, [space]: value };
    localStorage.setItem("panels", JSON.stringify(panelsCache));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    // The commands and a reset can both land before the next paint.
    cx.timer.after(1000, cx => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
    cx.timer.after(50, () => {
      try { globalThis[Symbol.for("herdr.naviPet.reposition.v1")]?.(false); } catch {}
    });
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    // Only on a switch from rail, or while hidden: a visible sidebar being dragged narrow is the user's.
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The first space follows the saved layout clicks. Only a space switch
  // restores a panel from the tab row's own store.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    // Keep choices for panels available in a different composition.
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find(s => s.active)?.tabs ?? []).filter(tab => this.menu.ids.includes(tab.id));
    const pick = tab => { close(); run("tab.select", { id: tab.id }); };
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        }
        else if (e.key === "enter") { if (tabs[this.menu.at]) pick(tabs[this.menu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find(p => p.tab === tab.id && p.program?.agent) ?? allPanes.find(p => p.tab === tab.id);
        const program = lead?.program;
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))))
          .child(div().flex_1().min_w(0).truncate().child(label(tab, lead)))
          .when(tab.status === "working", el => el.child(workingDot(t)))
          .when(tab.status === "blocked" || tab.status === "done", el => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  render(cx) {
    const t = theme();
    if (this.menu) return this.renderMenu(t);
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const allPanes = panes();
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    // With the sidebar gone the sheet would touch the window's edge: give it the same margin as on the right.
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    const panelIds = (body?.children ?? []).map(c => c.id);
    const enabled = (shared("workspace.panels") ?? ["files"]).filter(id => panelIds.includes(id));
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    if (Number.isFinite(rowWidth)) {
      const sbW = sidebar && !sidebar.hidden ? (sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH) : 0;
      globalThis[Symbol.for("herdr.windowWidth.v1")] = Math.round(sbW + rowWidth);
    }
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - captionWidth - 28;
    // Keep room for the active tab before giving any of it to the panels.
    const actionIconWidths = 132; // Monitor + Tunnel + Sync + Share + Memo + divider
    const hasFilesPanel = Boolean(panel && enabled.includes("files"));
    const panelWidths = actionIconWidths + 88 + 64 + (hasFilesPanel ? 62 : 0) + 70; // Monitor + AI Quota + Files + Review
    const iconWidths = actionIconWidths + 28 + (hasFilesPanel ? 30 : 0) + 30;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, label, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, el => el.bg(t.raised)).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(label).tooltip(label).on_mouse_down("left", stop).on_click(action).child(icon);
    // A full-screen program that paints its own background (black, say) fills the sheet under the
    // active tab: the tab takes that color too, so it still reads as part of the sheet.
    const onSheet = allPanes.filter(p => p.tab === selected);
    const sheetColor = (onSheet.find(p => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = side => svg(`mods/sheet-tabs-plus/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find(p => p.tab === c.id && p.program?.agent) ?? allPanes.find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, el => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), tab => tab.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, el => el.hover(s => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some(tab => tab.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (e, cx) => {
          cx.stop_propagation();
          const pos = e?.position;
          const at = pos && typeof pos.x === "number" && typeof pos.y === "number"
            ? { x: Math.round(pos.x), y: Math.round(pos.y) }
            : undefined;
          openOverlay({ mod: "menu", kind: "popup", width: 200, ...(at ? { at } : {}), props: { tab: "tab", target: { id: c.id, space: space.id } } });
        })
        .when(Boolean(program?.icon), el => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), el => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", el => el.child(workingDot(t)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, el => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover(s => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, el => el.px(9))
        // A rename or status dot on this or an earlier tab can push the active one out.
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, el => el.child(foot("left").left(0)))
        .when(c.active && !compact, el => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map(tab => tab.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter(id => ids.has(id)), hiddenRight = this.edges.right.filter(id => ids.has(id));
    // How many tabs are off that side; a click lists them.
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", el => el.mr(4)).when(side === "right", el => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: "sheet-tabs-plus", kind: "popup", width: 220,
          height: Math.min(310, hidden.length * 31 + 10), props: { hidden } }))
        .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = side => div().absolute().top(0).h_full().w(36).when(side === "left", el => el.left(0)).when(side === "right", el => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    if (panel) this.syncPanel(space, panel, body, enabled, cx);
    const shownNow = shownPanel(panel, body);
    const filesOn = (this.pending ? this.pending.want : shownNow) === "files";
    const isReviewActive = Boolean(shown[active] && allPanes.some(p => p.tab === shown[active].id && p.mod === "review-board"));
    const badgeMachine = this.activeBadgeMachine(space);
    if (badgeMachine !== this.badgeMachine && !checking()) {
      this.badgeMachine = badgeMachine;
      this.badgePollAt = 0;
      this.badgeFailBackoffUntil = 0;
      cx.timer.after(250, (cx) => this.refreshBadge(cx, true));
    }
    const badge = readCachedBadge(badgeMachine);
    const monitorButton = () => {
      const tip = badge?.tip || "服务器 CPU / 内存 / 网络监控 (Ctrl+Shift+I)";
      const cpuInt = badge ? Math.round(badge.cpuPct) : null;
      const memInt = badge ? Math.round(badge.memPct) : null;
      const peak = badge ? Math.max(badge.cpuPct, badge.memPct) : 0;
      const rtt = badge?.rttMs ?? 0;
      const iconCol = peak >= 85 || rtt >= 350 ? t.ansi1 : peak >= 65 || rtt >= 150 ? t.ansi3 : t.muted;
      const cpuCol = cpuInt !== null && cpuInt >= 85 ? t.ansi1 : cpuInt !== null && cpuInt >= 65 ? t.ansi3 : t.ansi2;
      const memCol = memInt !== null && memInt >= 85 ? t.ansi1 : memInt !== null && memInt >= 70 ? t.ansi3 : t.ansi4;
      const rxTxt = badge ? formatRateCompact(badge.rxBps) : "";
      const txTxt = badge ? formatRateCompact(badge.txBps) : "";
      return h_flex()
        .id("panel-server-monitor")
        .h(26)
        .px(badge && panelLabels ? 6 : 5)
        .gap(5)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(6)
        .accessibility_label(tip)
        .text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_mouse_move((e) => onMonitorBadgeMove(e))
        .on_hover((over, cx) => onMonitorBadgeHover(over, cx, badgeMachine))
        .child(svg("mods/sheet-tabs-plus/monitor.svg").size(13.5).flex_none().text_color(iconCol))
        .when(Boolean(badge && panelLabels), el =>
          el
            .child(
              v_flex()
                .justify_center()
                .gap(0)
                .child(
                  h_flex()
                    .h(11)
                    .items_center()
                    .gap(2)
                    .text_size(9.5)
                    .child(div().text_color(t.dim).child("C"))
                    .child(div().font_semibold().text_color(cpuCol).child(`${cpuInt}%`))
                )
                .child(
                  h_flex()
                    .h(11)
                    .items_center()
                    .gap(2)
                    .text_size(9.5)
                    .child(div().text_color(t.dim).child("M"))
                    .child(div().font_semibold().text_color(memCol).child(`${memInt}%`))
                )
            )
            .child(
              v_flex()
                .justify_center()
                .gap(0)
                .child(
                  h_flex()
                    .h(11)
                    .items_center()
                    .gap(1)
                    .text_size(9.5)
                    .child(div().text_color(t.ansi6 || t.ansi2).child("↓"))
                    .child(div().text_color(t.muted).child(rxTxt))
                )
                .child(
                  h_flex()
                    .h(11)
                    .items_center()
                    .gap(1)
                    .text_size(9.5)
                    .child(div().text_color(t.ansi5 || t.ansi4).child("↑"))
                    .child(div().text_color(t.muted).child(txTxt))
                )
            )
        );
    };
    const quotaButton = () => {
      const qs = quotaStore();
      const agy = qs.agy;
      const codex = qs.codex;
      const agyPct = agy?.ok ? (agy.geminiWeekly ?? agy.gemini5h ?? null) : null;
      const codexPct = codex?.ok ? (codex.weekly?.remainingPct ?? codex.shortWin?.remainingPct ?? null) : null;
      const hasData = agyPct !== null || codexPct !== null;

      if (!hasData || !panelLabels) {
        return div()
          .id("panel-ai-quota")
          .size(26)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .accessibility_label("AI 订阅额度")
          .text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_mouse_move((e) => onQuotaBadgeMove(e))
          .on_hover((over, cx) => onQuotaBadgeHover(over, cx))
          .child(svg("mods/sheet-tabs-plus/quota.svg").size(14));
      }

      const agyInt = agyPct !== null ? Math.round(agyPct) : null;
      const codexInt = codexPct !== null ? Math.round(codexPct) : null;
      const agyCol = quotaColor(agyPct, t);
      const codexCol = quotaColor(codexPct, t);
      const worstPct = Math.min(agyPct ?? 100, codexPct ?? 100);
      const iconCol = worstPct < 20 ? (t.blocked || t.ansi1) : worstPct < 50 ? (t.working || t.ansi3) : t.muted;

      return h_flex()
        .id("panel-ai-quota")
        .h(26)
        .px(6)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(6)
        .accessibility_label("AI 订阅额度")
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_mouse_move((e) => onQuotaBadgeMove(e))
        .on_hover((over, cx) => onQuotaBadgeHover(over, cx))
        .child(svg("mods/sheet-tabs-plus/quota.svg").size(13).flex_none().text_color(iconCol))
        .child(
          v_flex()
            .justify_center()
            .gap(0)
            .child(
              h_flex()
                .h(11)
                .items_center()
                .gap(2)
                .text_size(9.5)
                .child(div().text_color(t.dim).child("AG"))
                .child(div().font_semibold().text_color(agyCol).child(agyInt !== null ? `${agyInt}%` : "--"))
            )
            .child(
              h_flex()
                .h(11)
                .items_center()
                .gap(2)
                .text_size(9.5)
                .child(div().text_color(t.dim).child("GPT"))
                .child(div().font_semibold().text_color(codexCol).child(codexInt !== null ? `${codexInt}%` : "--"))
            )
        );
    };
    const tunnelCount = Number(shared("port-tunnel.count") || 0);
    const tunnelTip = tunnelCount > 0 ? `SSH 端口转发到本机（${tunnelCount} 条活跃 · Alt+Shift+T）` : "SSH 端口转发到本机 (Alt+Shift+T)";
    const tunnelButton = () =>
      div()
        .id("panel-port-tunnel")
        .relative()
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .accessibility_label(tunnelTip)
        .tooltip(tunnelTip)
        .text_color(tunnelCount > 0 ? t.ansi2 : t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(() => run("mod.open", { name: "port-tunnel" }))
        .child(svg("mods/sheet-tabs-plus/tunnel.svg").size(14))
        .when(tunnelCount > 0, el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.ansi2)));
    const petOverlayId = globalThis[Symbol.for("herdr.naviPet.overlayId.v1")] || null;
    const petButton = () => {
      const activePet = Boolean(petOverlayId);
      const tip = activePet ? "隐藏悬浮桌宠 (Alt+Shift+N)" : "召唤悬浮问答桌宠 (Alt+Shift+N)";
      return div()
        .id("panel-navi-pet")
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .accessibility_label(tip)
        .tooltip(tip)
        .when(activePet, el => el.bg(t.selected))
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", stop)
        .on_click((_e, cx) => {
          const cur = globalThis[Symbol.for("herdr.naviPet.overlayId.v1")];
          if (cur) {
            setShared("navi-pet.visible", false);
            try { closeOverlay(cur); } catch {}
          } else {
            setShared("navi-pet.visible", true);
            const openDocked = globalThis[Symbol.for("herdr.naviPet.openDocked.v1")];
            if (typeof openDocked === "function") {
              openDocked(false);
            } else {
              const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1254;
              const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 682;
              const docked = shared("navi-pet.docked") !== false;
              const free = shared("navi-pet.freePos");
              let x, y;
              if (!docked && free && typeof free.x === "number" && typeof free.y === "number") {
                x = Math.max(8, Math.min(winW - 129, Math.round(free.x)));
                y = Math.max(50, Math.min(winH - 136, Math.round(free.y)));
              } else {
                const panel = findNode(layout(), "panel");
                const panelW = panel && !panel.hidden ? ((panel.size?.px ?? 320) + 1) : 0;
                x = Math.max(56, Math.round(winW - 8 - panelW - 22 - 121));
                y = Math.max(52, Math.round(winH - 109 - 128 + 4));
              }
              openOverlay({
                mod: "navi-pet",
                kind: "window",
                frame: "none",
                at: { x, y },
                props: { placed: true, x, y },
              });
            }
          }
          cx.notify();
        })
        .child(
          div()
            .size(19)
            .rounded_full()
            .overflow_hidden()
            .border_1()
            .border_color(activePet ? t.accent : t.border)
            .child(image("mods/navi-pet/sprites/avatar.png").size(19))
        );
    };
    const iconAction = (id, iconPath, tip, modName) =>
      div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6)
        .accessibility_label(tip).tooltip(tip).text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
        .on_click(() => run("mod.open", { name: modName }))
        .child(svg(iconPath).size(14));
    const actionPill = (id, label, iconPath, tip, activeOn, onClick) =>
      h_flex()
        .id(id)
        .h(26)
        .px(7)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(6)
        .accessibility_label(tip)
        .tooltip(tip)
        .text_size(12)
        .when(activeOn, el => el.bg(t.selected))
        .text_color(activeOn ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(onClick)
        .child(svg(iconPath).size(13.5).flex_none())
        .when(panelLabels, el => el.child(label));
    const windowIcon = name => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;
    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        const sb = findNode(layout(), SIDEBAR.id);
        const sbW = sb && !sb.hidden ? (sb.size?.px ?? DEFAULT_SIDEBAR_WIDTH) : 0;
        globalThis[Symbol.for("herdr.windowWidth.v1")] = Math.round(sbW + width / (settings()?.zoom || 1));
        try { globalThis[Symbol.for("herdr.naviPet.reposition.v1")]?.(false); } catch {}
        cx.notify();
      })
      .on_window_mouse_move(e => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel((e, cx) => { this.wheel(e); this.measure(cx); })
      .when(Boolean(sidebar?.hidden), el => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).focus(s => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(hiddenLeft.length > 0, el => el.child(more("left", hiddenLeft)))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } this.measure(cx); })
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, el => el.child(fade("left")))
        .when(hiddenRight.length > 0, el => el.child(fade("right"))))
      .when(hiddenRight.length > 0, el => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(2)
        .when(panelIcons, el => el.child(quotaButton()))
        .when(panelIcons, el => el.child(monitorButton()))
        .when(panelIcons, el => el.child(tunnelButton()))
        .when(panelIcons, el => el.child(iconAction("panel-webdav-sync", "mods/sheet-tabs-plus/sync.svg", "WebDAV 全量同步 (Ctrl+Shift+U)", "webdav-sync")))
        .when(panelIcons, el => el.child(iconAction("panel-herdr-share", "mods/sheet-tabs-plus/share.svg", "Herdr Share (Ctrl+Shift+S)", "herdr-share")))
        .when(panelIcons, el => el.child(iconAction("panel-memo-float", "mods/sheet-tabs-plus/memo.svg", "Memo 悬浮便签 (Ctrl+Shift+J)", "memo-pad")))
        .when(panelIcons, el => el.child(petButton()))
        .when(panelIcons, el => el.child(div().w(1).h(14).mx(4).bg(t.border)))
        .when(panelIcons && hasFilesPanel, el => el.child(actionPill("panel-files", "Files", "mods/files-plus/file.svg", "文件树（点击代码用 Neovim 右侧分屏打开 · Shift+点击新标签 · PDF/图片内置预览）", filesOn, (_e, cx) => this.choosePanel(space, filesOn ? null : "files", cx))))
        .when(panelIcons, el => el.child(actionPill("panel-review", "Review", "mods/sheet-tabs-plus/review.svg", "Code Review 看板 (Ctrl+Shift+R)", isReviewActive, () => run("mod.open", { name: "review-board" }))))
        .when(w?.buttons, el => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
