import { View, div, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, keys, layout, openOverlay, props, run, settings, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace, withAlpha } from "./agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList } from "./spaces.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar, pinSidebarOpen, onSidebarPartHover, onDrawerHover, onDrawerWindowMove, onDockedWindowMove, onDrawerWatchdogTick, onDrawerMouseDownOut, onDrawerClosed, registerDrawerView, setSidebarMenuOpen, setSidebarDragging, getSidebarSync, subscribeSidebarSync, clampSidebarScroll, scrollSidebarBy, revealSidebarRange } from "./sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.menu) {
      this.menu = new SidebarMenu(options, cx);
      if (!checking()) setSidebarMenuOpen(1);
      return;
    }
    this.part = options?.part ?? "unified";
    const persist = !checking();
    if (this.part === "unified" || this.part === "drawer") {
      this.spaces = new SpaceList(cx, persist, this.part === "drawer");
      this.agents = new AgentList(cx, this.part === "unified" ? persist : false);
      this.scroll = ScrollHandle.new();
      this.unsubSync = !checking() ? subscribeSidebarSync(() => cx.notify()) : null;
      if (this.part === "drawer" && !checking()) {
        this.drawerTargetW = options?.width ?? DEFAULT_SIDEBAR_WIDTH;
        this.drawerRailW = options?.rail ?? 44;
        this.drawerCurW = this.drawerRailW;
        this.drawerClosing = false;
        this.drawerAnim = null;
        registerDrawerView(this);
        this.animateOpen(cx);
        // Lightweight drawer-only watchdog (unmounts completely to 0 CPU once drawer closes):
        // guarantees instant auto-retract if cursor leaves window, Alt-Tabs, or docked view flags close.
        cx.timer.every(80, (cx) => onDrawerWatchdogTick(cx));
      }
    } else if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    }
  }

  close(cx) {
    this.unsubSync?.();
    this.unsubSync = null;
    this.drawerAnim?.cancel();
    this.drawerAnim = null;
    if (this.menu && !checking()) setSidebarMenuOpen(-1, cx);
    if (this.part === "drawer" && !checking()) onDrawerClosed(props()?.overlay);
    this.spaces?.dispose?.();
  }

  animateOpen(cx) {
    this.drawerAnim?.cancel();
    this.drawerClosing = false;
    const startW = this.drawerCurW ?? this.drawerRailW ?? 44;
    const endW = this.drawerTargetW ?? DEFAULT_SIDEBAR_WIDTH;
    if (startW >= endW - 1) {
      this.drawerCurW = endW;
      cx?.notify?.();
      return;
    }
    const startAt = Date.now();
    const duration = 115;
    const step = (cx) => {
      if (this.drawerClosing) return;
      const t = Math.min(1, (Date.now() - startAt) / duration);
      const ease = 1 - Math.pow(1 - t, 3); // cubic ease-out
      this.drawerCurW = Math.round(startW + (endW - startW) * ease);
      cx.notify();
      if (t < 1) {
        this.drawerAnim = cx.timer.after(16, step);
      } else {
        this.drawerCurW = endW;
        this.drawerAnim = null;
      }
    };
    this.drawerAnim = cx.timer.after(8, step);
  }

  cancelCloseAndOpen(cx) {
    if (!this.drawerClosing && this.drawerCurW >= (this.drawerTargetW ?? DEFAULT_SIDEBAR_WIDTH)) return;
    if (cx) this.animateOpen(cx);
  }

  animateClose(cx, onDone) {
    if (this.drawerClosing) return;
    this.drawerAnim?.cancel();
    this.drawerClosing = true;
    const startW = this.drawerCurW ?? this.drawerTargetW ?? DEFAULT_SIDEBAR_WIDTH;
    const endW = this.drawerRailW ?? 44;
    const startAt = Date.now();
    const duration = 90;
    const step = (cx) => {
      if (!this.drawerClosing) return;
      const t = Math.min(1, (Date.now() - startAt) / duration);
      const ease = 1 - Math.pow(1 - t, 2);
      this.drawerCurW = Math.round(startW + (endW - startW) * ease);
      cx.notify();
      if (t < 1) {
        this.drawerAnim = cx.timer.after(16, step);
      } else {
        this.drawerAnim = null;
        onDone?.();
      }
    };
    this.drawerAnim = cx.timer.after(8, step);
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 15));
  }

  search(t, mac, width) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().pl(6).pr(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 252, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  top(t, narrow, mac, width, isDrawer = false) {
    const label = isDrawer
      ? "固定停靠侧边栏（退出悬浮自动隐藏）"
      : narrow
        ? "Search or run"
        : sidebarMode() === "hide"
          ? "Hide sidebar"
          : "折叠为 Edge 悬浮自动隐藏（移入悬浮展开，不挤压窗口）";
    const toggle = this.button(
      t,
      isDrawer ? "sheet-drawer-pin" : "sheet-sidebar-toggle",
      isDrawer ? "pin" : "sidebar",
      label,
      isDrawer ? pinSidebarOpen : toggleSidebar
    ).when(isDrawer, el => el.text_color(t.accent).bg(withAlpha(t.accent, "20")));
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // Exact same Herdr logo at x=14px as the expanded Search bar -> zero icon jump on hover slide!
      const rail = h_flex().size_full().pl(8).pr(8);
      return hasLights && window()?.titlebar === "none"
        ? rail
        : rail.pt(11).items_center().child(
            h_flex()
              .id("sheet-search-rail")
              .size(28)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(7)
              .bg(t.hover)
              .hover(s => s.bg(t.selected))
              .cursor_pointer()
              .tooltip("Search or run (Ctrl+Shift+P)")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click(() => run("app.palette"))
              .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
          );
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(8).pr(8).gap(4).items_center().child(this.search(t, mac, width)).child(toggle);
  }

  // "Agents 12": the window has no status row to count them. Grouped by space, no
  // "Needs you" group says how many need you, so the heading does.
  agentsTitle(t) {
    const list = agents();
    const needs = groupedBySpace() ? list.filter(a => a.status === "blocked").length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(list.length > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow) {
    const machine = spaces().find(s => s.active)?.machine ?? null;
    const label = machine ?? "This computer";
    const openMachines = (e) => {
      const pos = e?.position;
      const at = pos && typeof pos.x === "number" && typeof pos.y === "number"
        ? { x: Math.round(pos.x), y: Math.round(pos.y) }
        : undefined;
      openOverlay({
        mod: "sheet-side-plus",
        kind: "popup",
        width: 220,
        height: 320,
        ...(at ? { at } : {}),
        props: { menu: "machines" },
      });
    };
    const { app, mode } = updates();
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().px(8).items_center().border_t(1).border_color(t.border)
      .child(
        h_flex().id("sheet-machines").w(28).h(26).flex_none().items_center().justify_center().rounded(7)
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
          .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); openMachines(e); })
          .child(icon(machine ? "server" : "monitor", 15))
      );

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(26).min_w(0).pl(6.5).pr(8).gap(8).items_center().rounded(7)
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); openMachines(e); })
        .child(icon(machine ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().child(label)).child(icon("chevron-down", 13)))
      .child(settings);
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    cx.notify();
  }

  spaceList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const spaceRows = this.spaces.rows(t, narrow, allSpaces);
    const active = allSpaces.find(s => s.active)?.id;
    if (active !== this.revealed || this.spaces.activeAt !== this.revealedAt || this.narrow !== narrow) {
      this.revealed = active;
      this.revealedAt = this.spaces.activeAt;
      this.narrow = narrow;
      this.revealSpace();
    }
    return v_flex().size_full().min_h(0).text_size(13)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
        if (this.part !== "drawer") onDockedWindowMove(e, cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).child(this.search(t, mac, width))))
      .child(this.heading(t, narrow ? "" : "Spaces").mt(1).mx(narrow ? 0 : 8)
        .when(narrow, el => el.justify_center().px(0))
        .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new"))))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          if (this.spaces.activeAt < 0) return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows));
  }

  agentList(t, narrow) {
    const grouped = groupedBySpace();
    const sort = this.button(t, "sheet-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  unifiedTitle(t, totalCount, needsCount, firstBlocked) {
    return h_flex()
      .gap(6)
      .items_center()
      .child(div().font_semibold().text_color(t.muted).child("Spaces"))
      .when(totalCount > 0, el =>
        el.child(
          div()
            .px(5)
            .py(1)
            .rounded(999)
            .bg(withAlpha(t.raised || t.hover, "bb"))
            .text_size(10)
            .text_color(t.dim)
            .child(String(totalCount))
        )
      )
      .when(needsCount > 0, el =>
        el.child(
          div()
            .id("unified-needs-jump")
            .px(6)
            .py(1)
            .rounded(999)
            .bg(withAlpha(t.blocked, "28"))
            .text_size(10)
            .font_semibold()
            .text_color(t.blocked)
            .cursor_pointer()
            .hover(s => s.bg(withAlpha(t.blocked, "40")))
            .tooltip("跳转到等待确认的 Agent")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click(() => {
              if (firstBlocked?.pane) run("pane.focus", { pane: firstBlocked.pane });
            })
            .child(`${needsCount} needs you`)
        )
      );
  }

  unifiedList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const agentData = this.agents.prepareUnified();
    const treeRows = this.spaces.rows(t, narrow, allSpaces, agentData, this.agents);
    const sync = getSidebarSync();
    sync.contentH = this.spaces.totalHeight || 0;
    const active = allSpaces.find(s => s.active)?.id;
    if (active && active !== sync.lastRevealedSpace && this.spaces.activeRange && sync.viewportH > 0) {
      sync.lastRevealedSpace = active;
      revealSidebarRange(this.spaces.activeRange[0], this.spaces.activeRange[1], false);
    }
    const scrollTop = clampSidebarScroll();
    const maxScroll = Math.max(0, sync.contentH - sync.viewportH);
    const hasScroll = sync.viewportH > 0 && maxScroll > 2;
    const thumbH = hasScroll ? Math.max(24, Math.round((sync.viewportH / sync.contentH) * sync.viewportH)) : 0;
    const thumbTop = hasScroll ? Math.round((scrollTop / maxScroll) * Math.max(1, sync.viewportH - thumbH)) : 0;
    const allFolded = this.spaces.allSpacesFolded(allSpaces);
    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(13)
      .on_size_change((size) => {
        if (this.part === "drawer") return;
        const z = settings()?.zoom || 1;
        // sidebar-top (46) + sidebar-lists (this block) + sidebar-footer (32) = exact window height
        const winH = Math.round(size.height / z) + 78;
        if (winH > 200 && globalThis[Symbol.for("herdr.windowHeight.v1")] !== winH) {
          globalThis[Symbol.for("herdr.windowHeight.v1")] = winH;
          try { globalThis[Symbol.for("herdr.naviPet.reposition.v1")]?.(false); } catch {}
        }
      })
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
        if (this.part !== "drawer") onDockedWindowMove(e, cx);
      })
      .when(searchRow, el => el.child(h_flex().flex_none().px(8).child(this.search(t, mac, width))))
      .child(
        this.heading(t, narrow ? "" : this.unifiedTitle(t, agentData.totalCount, agentData.needsCount, agentData.firstBlocked))
          .mt(1)
          .mx(narrow ? 0 : 8)
          .when(narrow, el => el.justify_center().px(0))
          .child(
            h_flex()
              .items_center()
              .gap(2)
              .when(!narrow && agentData.totalCount > 0, el =>
                el.child(
                  this.button(
                    t,
                    "sheet-toggle-all-folds",
                    allFolded ? "chevron-right" : "chevron-down",
                    allFolded ? "全部展开" : "全部折叠",
                    (_e, cx) => this.spaces.toggleAllSpaceFolds(allSpaces, cx)
                  )
                )
              )
              .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new")))
          )
      )
      .child(
        div()
          .id("sheet-unified")
          .relative()
          .flex_1()
          .min_h(0)
          .overflow_hidden()
          .on_size_change((size, cx) => {
            const z = settings()?.zoom || 1;
            const vh = Math.round(size.height / z);
            if (vh !== sync.viewportH) {
              sync.viewportH = vh;
              clampSidebarScroll();
              if (active && this.spaces.activeRange && sync.lastRevealedSpace !== active) {
                sync.lastRevealedSpace = active;
                revealSidebarRange(this.spaces.activeRange[0], this.spaces.activeRange[1]);
              }
              cx.notify();
            }
          })
          .on_scroll_wheel((e) => {
            const z = settings()?.zoom || 1;
            const dy = (e.delta?.y ?? 0) / z;
            if (dy) scrollSidebarBy(dy);
          })
          .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
          .child(
            v_flex()
              .absolute()
              .left(0)
              .right(0)
              .top(-scrollTop)
              .px(8)
              .pb(6)
              .children(treeRows)
          )
          .when(hasScroll && !narrow, (el) =>
            el.child(
              div()
                .absolute()
                .right(2)
                .top(thumbTop)
                .w(3.5)
                .h(thumbH)
                .rounded_full()
                .bg(withAlpha(t.dim, "70"))
            )
          )
      );
  }

  renderDrawer(t) {
    const mac = window()?.platform === "macos";
    const targetWidth = this.drawerTargetW ?? props()?.width ?? DEFAULT_SIDEBAR_WIDTH;
    const curW = Math.max(this.drawerRailW ?? 44, Math.min(targetWidth, this.drawerCurW ?? targetWidth));
    if (this.spaces) setSidebarDragging(this.spaces.pressed !== null);
    return div()
      .id("sidebar-floating-drawer-shell")
      .size_full()
      .min_h(0)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left" && this.spaces) this.cancelSpaceDrag(cx);
        onDrawerWindowMove(e, cx);
      })
      .on_mouse_down_out((_e, cx) => onDrawerMouseDownOut(cx))
      .child(
        // Animated curtain width: clips smoothly from 44px -> 268px while inner content stays fixed 268px (zero text reflow!)
        v_flex()
          .id("sidebar-floating-drawer")
          .w(curW)
          .h_full()
          .min_h(0)
          .overflow_hidden()
          .bg(t.chrome)
          .border_r(1)
          .border_color(withAlpha(t.accent, "44"))
          .shadow_lg()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_hover((over, cx) => onDrawerHover(over, cx))
          .child(
            v_flex()
              .w(targetWidth)
              .h_full()
              .min_h(0)
              .flex_none()
              .child(v_flex().h(46).w_full().flex_none().child(this.top(t, false, mac, targetWidth, true)))
              .child(v_flex().flex_1().w_full().min_h(0).child(this.unifiedList(t, false, mac, targetWidth)))
              .child(v_flex().h(32).w_full().flex_none().child(this.footer(t, false)))
          )
      );
  }

  render() {
    const t = theme();
    if (this.menu) return this.menu.render(t);
    if (this.part === "drawer") return this.renderDrawer(t);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    if (this.spaces) setSidebarDragging(this.spaces.pressed !== null);
    let body;
    switch (this.part) {
      case "top": body = this.top(t, narrow, window()?.platform === "macos", width, false); break;
      case "foot": body = this.footer(t, narrow); break;
      case "unified": body = this.spaces && this.agents ? this.unifiedList(t, narrow, window()?.platform === "macos", width) : div().size_full(); break;
      case "agents": body = this.agents ? this.agentList(t, narrow) : div().size_full(); break;
      default: body = this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full(); break;
    }
    return v_flex()
      .id(`sidebar-hover-${this.part}`)
      .size_full()
      .min_h(0)
      .on_hover((over, cx) => onSidebarPartHover(this.part, over, cx))
      .child(body);
  }
}
