import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Editor, EditorState, TextView } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  theme,
  settings,
  props,
  checking,
  openOverlay,
  closeOverlay,
  run,
  window,
} from "herdr";
import {
  newId,
  sortMemos,
  loadMemos,
  saveMemos,
  extractTodos,
  toggleTodoLine,
  formatTime,
  withAlpha,
  memoBusRev,
  subscribeMemoBus,
  autoSyncMemosIfEnabled,
} from "./store.js";

function currentCtx() {
  const space = spaces().find((s) => s.active) || null;
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const cwd = pane?.cwd || f?.cwd || space?.folder || "";
  const branch = pane?.branch || space?.branch || "";
  return {
    spaceId: space?.id ?? null,
    spaceName: space?.name || "当前工作区",
    machine: space?.machine ?? null,
    cwd,
    branch,
  };
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export default class MemoPad extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.sidebar = Boolean(this.given.sidebar);
    this.bare = Boolean(this.given.bare);
    this.compact = Boolean(this.given.compact || this.given.overlay);
    this.narrow = this.sidebar || this.compact;
    let savedNoteId = null;
    try {
      savedNoteId = localStorage.getItem("herdr.memoPad.lastNoteId") || null;
    } catch {}
    this.narrowView = this.given.noteId ? "editor" : "list"; // "list" | "editor"
    this.memos = [];
    this.tombstones = [];
    this.activeId = this.given.noteId ?? savedNoteId ?? null;
    this.memosVer = 0;
    this.filterMemo = null;
    this.filter = "all"; // "all" | "space" | "pinned" | "todo"
    this.query = "";
    this.viewMode = this.narrow ? "edit" : "split"; // "edit" | "preview" | "split"
    this.todoExpanded = true;
    this.loading = true;
    this.dirty = false;
    this.saving = false;
    this.confirmDeleteId = null;
    this.notice = null;
    this.instanceId = newId();
    this.syncingInputs = false;
    this.saveSeq = 0;
    this.uiSeq = 0;
    this.cloudSeq = 0;
    this.lastRev = memoBusRev();
    this.pendingBusRev = this.lastRev;
    this.unsubBus = null;

    const t = theme();
    this.searchInput = InputState.new({ placeholder: "搜索标题、内容或工作区…", value: "" });
    this.searchInput.on("change", (_e, cx) => {
      this.query = (this.searchInput.value() || "").trim().toLowerCase();
      cx.notify();
    });

    this.titleInput = InputState.new({ placeholder: "输入备忘录标题…", value: "" });
    this.titleInput.on("change", (_e, cx) => {
      if (this.syncingInputs) return;
      const m = this.activeMemo();
      if (!m) return;
      const wasDirty = this.dirty;
      m.title = this.titleInput.value() ?? "";
      m.updatedAt = Date.now();
      this.memosVer += 1;
      this.scheduleSave(cx);
      if (!wasDirty || !this.narrow) cx.notify();
    });

    this.bodyEditor = EditorState.new({
      language: "md",
      value: "",
      line_numbers: false,
      folding: false,
      readonly: false,
      soft_wrap: true,
      tab_size: 2,
      syntax: {
        keyword: t.ansi5,
        string: t.ansi2,
        comment: t.dim,
        function: t.ansi4,
        type: t.ansi3,
        number: t.ansi1,
        constant: t.ansi6,
      },
    });
    this.bodyEditor.on("change", (_e, cx) => {
      if (this.syncingInputs) return;
      const m = this.activeMemo();
      if (!m) return;
      const wasDirty = this.dirty;
      m.body = this.bodyEditor.value() ?? "";
      m.updatedAt = Date.now();
      this.memosVer += 1;
      this.scheduleSave(cx);
      if (!wasDirty) {
        cx.notify();
      } else {
        this.scheduleUiSync(cx);
      }
    });

    if (!checking()) {
      this.unsubBus = subscribeMemoBus((rev, sourceId) => {
        if (sourceId !== this.instanceId) this.pendingBusRev = rev;
      });
      this.reload(cx, this.activeId, true);
      cx.timer.every(1200, (cx) => {
        if (window()?.visible === false) return;
        if (!this.dirty && !this.saving && this.pendingBusRev !== this.lastRev) {
          this.lastRev = this.pendingBusRev;
          this.reload(cx, this.activeId, true);
        }
      });
    }
  }

  close() {
    this.unsubBus?.();
    this.unsubBus = null;
    this.searchInput?.release();
    this.titleInput?.release();
    this.bodyEditor?.release();
  }

  activeMemo() {
    if (!this.memos.length) return null;
    return this.memos.find((m) => m.id === this.activeId) || this.memos[0] || null;
  }

  filteredMemos() {
    const ctx = currentCtx();
    const spaceKey = this.filter === "space" ? (ctx.spaceId || "") : "";
    if (
      this.filterMemo &&
      this.filterMemo.ver === this.memosVer &&
      this.filterMemo.filter === this.filter &&
      this.filterMemo.query === this.query &&
      this.filterMemo.spaceKey === spaceKey
    ) {
      return this.filterMemo.result;
    }
    const result = this.memos.filter((m) => {
      if (this.filter === "space" && ctx.spaceId && m.spaceId !== ctx.spaceId) return false;
      if (this.filter === "pinned" && !m.pinned) return false;
      if (this.filter === "todo") {
        const todos = extractTodos(m.body, m);
        if (!todos.some((td) => !td.checked)) return false;
      }
      if (this.query) {
        const hay = `${m.title}\n${m.body}\n${m.spaceName || ""}`.toLowerCase();
        if (!hay.includes(this.query)) return false;
      }
      return true;
    });
    this.filterMemo = { ver: this.memosVer, filter: this.filter, query: this.query, spaceKey, result };
    return result;
  }

  syncInputsFromActive() {
    const m = this.activeMemo();
    this.syncingInputs = true;
    try {
      this.titleInput.set_value(m?.title ?? "");
      this.bodyEditor.set_value(m?.body ?? "");
    } finally {
      this.syncingInputs = false;
    }
  }

  reload(cx, preferId = null, triggerCloudPull = false) {
    cx.spawn(async (cx) => {
      try {
        const { memos: list, tombstones } = await loadMemos();
        this.memos = list;
        this.tombstones = tombstones;
        this.memosVer += 1;
        this.lastRev = memoBusRev();
        this.pendingBusRev = this.lastRev;
        if (preferId && list.some((m) => m.id === preferId)) {
          this.activeId = preferId;
        } else if (!this.activeId || !list.some((m) => m.id === this.activeId)) {
          this.activeId = list[0]?.id ?? null;
        }
        this.syncInputsFromActive();
      } finally {
        this.loading = false;
        cx.notify();
      }
      if (triggerCloudPull) {
        try {
          const res = await autoSyncMemosIfEnabled(this.instanceId);
          if (res && res.pulled > 0 && !this.dirty) {
            this.memos = res.memos;
            this.tombstones = res.tombstones;
            this.memosVer += 1;
            if (!this.activeId || !this.memos.some((m) => m.id === this.activeId)) {
              this.activeId = this.memos[0]?.id ?? null;
            }
            this.syncInputsFromActive();
            this.notice = `云端同步 +${res.pulled}`;
            cx.notify();
          }
        } catch {}
      }
    });
  }

  scheduleCloudSync(cx) {
    const seq = ++this.cloudSeq;
    cx.spawn(async (cx) => {
      await cx.sleep(3000);
      if (this.cloudSeq !== seq || this.dirty) return;
      try {
        const res = await autoSyncMemosIfEnabled(this.instanceId);
        if (res && (res.pulled > 0 || res.pushed > 0)) {
          this.notice = "已自动同步云端";
          cx.notify();
        }
      } catch (e) {
        this.notice = `云同步失败: ${e?.message || e}`;
        cx.notify();
      }
    });
  }

  scheduleUiSync(cx) {
    const seq = ++this.uiSeq;
    cx.spawn(async (cx) => {
      await cx.sleep(220);
      if (this.uiSeq !== seq) return;
      cx.notify();
    });
  }

  scheduleSave(cx) {
    this.dirty = true;
    this.confirmDeleteId = null;
    const seq = ++this.saveSeq;
    cx.spawn(async (cx) => {
      await cx.sleep(600);
      if (this.saveSeq !== seq) return;
      await this.flushSave(cx);
    });
  }

  async flushSave(cx) {
    if (!this.dirty && !this.memos.length) return;
    this.saving = true;
    cx?.notify();
    try {
      const { memos, tombstones, rev } = await saveMemos(this.memos, this.tombstones, this.instanceId);
      this.memos = memos;
      this.tombstones = tombstones;
      this.memosVer += 1;
      this.lastRev = rev;
      this.pendingBusRev = rev;
      this.dirty = false;
      if (cx) this.scheduleCloudSync(cx);
    } catch (e) {
      this.notice = `保存失败: ${e?.message || e}`;
    } finally {
      this.saving = false;
      cx?.notify();
    }
  }

  selectMemo(id, cx) {
    const changed = this.activeId !== id;
    this.activeId = id;
    try { localStorage.setItem("herdr.memoPad.lastNoteId", id || ""); } catch {}
    this.confirmDeleteId = null;
    if (changed) this.syncInputsFromActive();
    if (this.narrow) this.narrowView = "editor";
    cx.notify();
  }

  createMemo(cx, forSpace = false) {
    const ctx = currentCtx();
    const now = Date.now();
    const m = {
      id: newId(),
      title: "",
      body: forSpace ? `### ${nowStamp()} · ${ctx.spaceName}\n\n- [ ] ` : "- [ ] ",
      pinned: false,
      spaceId: forSpace ? ctx.spaceId : null,
      spaceName: forSpace ? ctx.spaceName : "全局",
      createdAt: now,
      updatedAt: now,
    };
    this.memos = sortMemos([m, ...this.memos]);
    this.memosVer += 1;
    this.activeId = m.id;
    this.confirmDeleteId = null;
    if (this.narrow) this.narrowView = "editor";
    this.syncInputsFromActive();
    this.dirty = true;
    cx.spawn(async (cx) => this.flushSave(cx));
    this.bodyEditor.focus();
    cx.notify();
  }

  appendToBody(snippet, cx) {
    const m = this.activeMemo();
    if (!m) return;
    const cur = this.bodyEditor.value() ?? m.body ?? "";
    const prefix = cur && !cur.endsWith("\n") ? "\n" : "";
    const next = `${cur}${prefix}${snippet}`;
    m.body = next;
    m.updatedAt = Date.now();
    this.memosVer += 1;
    this.syncingInputs = true;
    try {
      this.bodyEditor.set_value(next);
    } finally {
      this.syncingInputs = false;
    }
    this.scheduleSave(cx);
    this.bodyEditor.focus();
    cx.notify();
  }

  insertTodo(cx) {
    this.appendToBody("- [ ] ", cx);
  }

  insertContext(cx) {
    const ctx = currentCtx();
    const parts = [nowStamp(), ctx.spaceName, ctx.branch ? `(${ctx.branch})` : "", ctx.cwd ? `\`${ctx.cwd}\`` : ""].filter(Boolean);
    this.appendToBody(`\n### ${parts.join(" · ")}\n`, cx);
  }

  togglePin(cx) {
    const m = this.activeMemo();
    if (!m) return;
    m.pinned = !m.pinned;
    m.updatedAt = Date.now();
    this.memosVer += 1;
    this.dirty = true;
    cx.spawn(async (cx) => this.flushSave(cx));
    cx.notify();
  }

  toggleScope(cx) {
    const m = this.activeMemo();
    if (!m) return;
    const ctx = currentCtx();
    if (m.spaceId) {
      m.spaceId = null;
      m.spaceName = "全局";
    } else if (ctx.spaceId) {
      m.spaceId = ctx.spaceId;
      m.spaceName = ctx.spaceName;
    }
    m.updatedAt = Date.now();
    this.memosVer += 1;
    this.dirty = true;
    cx.spawn(async (cx) => this.flushSave(cx));
    cx.notify();
  }

  toggleTodo(lineIndex, cx) {
    const m = this.activeMemo();
    if (!m) return;
    const next = toggleTodoLine(this.bodyEditor.value() ?? m.body, lineIndex);
    m.body = next;
    m.updatedAt = Date.now();
    this.memosVer += 1;
    this.syncingInputs = true;
    try {
      this.bodyEditor.set_value(next);
    } finally {
      this.syncingInputs = false;
    }
    this.dirty = true;
    cx.spawn(async (cx) => this.flushSave(cx));
    cx.notify();
  }

  deleteActive(cx) {
    const m = this.activeMemo();
    if (!m) return;
    if (this.confirmDeleteId !== m.id) {
      this.confirmDeleteId = m.id;
      cx.notify();
      return;
    }
    this.confirmDeleteId = null;
    const now = Date.now();
    this.tombstones = [...(this.tombstones || []), { id: m.id, deleted: true, deletedAt: now, updatedAt: now }];
    this.memos = this.memos.filter((it) => it.id !== m.id);
    this.memosVer += 1;
    this.activeId = this.memos[0]?.id ?? null;
    if (this.narrow) this.narrowView = "list";
    this.syncInputsFromActive();
    this.dirty = true;
    cx.spawn(async (cx) => this.flushSave(cx));
    cx.notify();
  }

  openFloating(cx) {
    const m = this.activeMemo();
    cx.spawn(async () => {
      if (this.dirty) await this.flushSave(null);
      openOverlay({
        mod: "memo-pad",
        kind: "window",
        key: "memo-float",
        keep: true,
        width: 430,
        height: 580,
        props: { compact: true, noteId: m?.id ?? null },
      });
      if (this.given.overlay && !this.compact) closeOverlay(this.given.overlay);
    });
  }

  openInTab() {
    const m = this.activeMemo();
    run("tab.new", {
      name: m?.title ? m.title.slice(0, 16) : "备忘录",
      mod: "memo-pad",
      props: { noteId: m?.id ?? null },
    });
    if (this.given.overlay) closeOverlay(this.given.overlay);
  }

  btn(id, label, active, danger, onClick, t, small = false) {
    return div()
      .id(id)
      .px(small ? 6 : 8)
      .h(small ? 22 : 25)
      .flex()
      .items_center()
      .justify_center()
      .rounded(small ? 5 : 6)
      .text_size(small ? 11 : 11.5)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(danger, (el) => el.bg(t.ansi1).text_color("#ffffff").font_semibold())
      .when(!danger && active, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold())
      .when(!danger && !active, (el) =>
        el.bg(withAlpha(t.raised || t.hover, "cc"))
          .text_color(t.foreground)
          .border_1()
          .border_color(t.border)
          .hover((s) => s.bg(t.hover))
      )
      .on_click(onClick)
      .child(label);
  }

  handleKey(e, cx) {
    const k = (e?.key || "").toLowerCase();
    if (k === "escape" && this.given.overlay && !this.compact) {
      cx.spawn(async (cx) => {
        if (this.dirty) await this.flushSave(cx);
        closeOverlay(this.given.overlay);
      });
    } else if ((e?.ctrl || e?.cmd) && k === "s") {
      cx.spawn(async (cx) => this.flushSave(cx));
    }
  }

  renderSidebar(t, cx, fullWidth = false) {
    const list = this.filteredMemos();
    const active = this.activeMemo();
    const filterChip = (id, label) =>
      div()
        .id(`memo-filter-${id}`)
        .px(7)
        .h(22)
        .flex()
        .items_center()
        .rounded(5)
        .text_size(11)
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .when(this.filter === id, (el) => el.bg(t.selected).text_color(t.foreground).font_semibold())
        .when(this.filter !== id, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => {
          this.filter = id;
          cx.notify();
        })
        .child(label);

    return v_flex()
      .id("memo-sidebar")
      .when(fullWidth, (el) => el.flex_1().w_full())
      .when(!fullWidth, (el) => el.w(268).flex_none().border_r(1).border_color(t.border).bg(t.chrome))
      .h_full()
      .min_h(0)
      .child(
        v_flex()
          .flex_none()
          .p(10)
          .gap(8)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .h(30)
                  .px(8)
                  .rounded(6)
                  .bg(fullWidth ? t.surface || t.chrome : t.background)
                  .border_1()
                  .border_color(t.input || t.border)
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .child(Input.new(this.searchInput).size_full().text_size(12).text_color(t.foreground))
              )
              .child(this.btn("memo-new", "+ 新建", true, false, (_e, cx) => this.createMemo(cx, false), t))
          )
          .child(
            h_flex()
              .gap(4)
              .child(filterChip("all", "全部"))
              .child(filterChip("space", "本区"))
              .child(filterChip("pinned", "置顶"))
              .child(filterChip("todo", "待办"))
          )
      )
      .child(
        v_flex()
          .id("memo-list")
          .flex_1()
          .w_full()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(8)
          .gap(4)
          .when(list.length === 0, (el) =>
            el.child(
              v_flex()
                .p(16)
                .gap(8)
                .items_center()
                .child(div().text_size(12).text_color(t.dim).child(this.loading ? "正在加载…" : "没有匹配的备忘录"))
                .when(!this.loading, (el2) => el2.child(this.btn("memo-empty-new", "新建一条", false, false, (_e, cx) => this.createMemo(cx, false), t)))
            )
          )
          .children(
            list.map((m) => {
              const selected = active?.id === m.id;
              const todos = extractTodos(m.body, m);
              const doneCount = todos.filter((td) => td.checked).length;
              const firstLine = (m.body || "").split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#")) || "";
              return v_flex()
                .id(`memo-item-${m.id}`)
                .p(9)
                .gap(4)
                .rounded(7)
                .cursor_pointer()
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .when(selected, (el) => el.bg(t.selected).border_1().border_color(withAlpha(t.accent, "66")))
                .when(!selected, (el) => el.border_1().border_color("#00000000").hover((s) => s.bg(t.hover)))
                .on_click((_e, cx) => this.selectMemo(m.id, cx))
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .when(m.pinned, (el) => el.child(div().text_size(10.5).text_color(t.ansi3).child("★")))
                    .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(m.title?.trim() || "无标题备忘录"))
                    .when(todos.length > 0, (el) =>
                      el.child(
                        div()
                          .px(5)
                          .py(1)
                          .rounded(4)
                          .text_size(10)
                          .bg(withAlpha(doneCount === todos.length ? t.ansi2 : t.accent, "24"))
                          .text_color(doneCount === todos.length ? t.ansi2 : t.accent)
                          .child(`${doneCount}/${todos.length}`)
                      )
                    )
                )
                .when(Boolean(firstLine), (el) =>
                  el.child(div().truncate().text_size(11.5).text_color(t.muted).child(firstLine.replace(/^[-*]\s+\[[ xX]\]\s*/, "")))
                )
                .child(
                  h_flex()
                    .justify_between()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(m.spaceName || "全局")
                    .child(formatTime(m.updatedAt))
                );
            })
          )
      );
  }

  renderEditorPane(t, font, cx) {
    const active = this.activeMemo();
    if (!active) {
      return v_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .min_h(0)
        .items_center()
        .justify_center()
        .gap(12)
        .child(div().text_size(14).text_color(t.muted).child("还没有备忘录"))
        .child(this.btn("memo-first-new", "+ 新建备忘录", true, false, (_e, cx) => this.createMemo(cx, false), t));
    }

    const todos = extractTodos(active.body, active);
    const doneCount = todos.filter((td) => td.checked).length;
    const isConfirmDel = this.confirmDeleteId === active.id;
    const narrow = this.compact || this.sidebar;
    const mode = narrow && this.viewMode === "split" ? "edit" : this.viewMode;

    return v_flex()
      .flex_1()
      .min_w(0)
      .h_full()
      .min_h(0)
      .child(
        v_flex()
          .flex_none()
          .px(narrow ? 10 : 14)
          .py(narrow ? 8 : 10)
          .gap(narrow ? 6 : 8)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .h(narrow ? 28 : 32)
                  .px(8)
                  .rounded(6)
                  .bg(t.surface || t.chrome)
                  .border_1()
                  .border_color(t.input || t.border)
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .child(Input.new(this.titleInput).size_full().text_size(narrow ? 13 : 14).font_semibold().text_color(t.foreground))
              )
              .child(this.btn("memo-pin", active.pinned ? "已置顶" : "置顶", active.pinned, false, (_e, cx) => this.togglePin(cx), t, narrow))
              .child(this.btn("memo-scope", active.spaceId ? active.spaceName : "全局", Boolean(active.spaceId), false, (_e, cx) => this.toggleScope(cx), t, narrow))
              .child(this.btn("memo-del", isConfirmDel ? "确认?" : "删除", false, isConfirmDel, (_e, cx) => this.deleteActive(cx), t, narrow))
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(4)
                  .items_center()
                  .child(this.btn("memo-add-todo", "+ 待办", false, false, (_e, cx) => this.insertTodo(cx), t, narrow))
                  .child(this.btn("memo-add-ctx", "+ 上下文", false, false, (_e, cx) => this.insertContext(cx), t, narrow))
                  .child(
                    this.btn(
                      "memo-copy",
                      "复制",
                      false,
                      false,
                      (_e, cx) => {
                        const txt = `${active.title ? `# ${active.title}\n\n` : ""}${active.body || ""}`;
                        cx.write_to_clipboard(txt);
                        this.notice = "已复制到剪贴板";
                        cx.notify();
                      },
                      t,
                      narrow
                    )
                  )
              )
              .child(
                h_flex()
                  .gap(4)
                  .items_center()
                  .child(this.btn("mode-edit", "编辑", mode === "edit", false, (_e, cx) => { this.viewMode = "edit"; cx.notify(); }, t, narrow))
                  .child(this.btn("mode-prev", "预览", mode === "preview", false, (_e, cx) => { this.viewMode = "preview"; cx.notify(); }, t, narrow))
                  .when(!narrow, (el) =>
                    el.child(this.btn("mode-split", "分屏", mode === "split", false, (_e, cx) => { this.viewMode = "split"; cx.notify(); }, t, narrow))
                  )
              )
          )
      )
      .when(todos.length > 0, (el) =>
        el.child(
          v_flex()
            .flex_none()
            .px(narrow ? 10 : 14)
            .py(6)
            .gap(4)
            .bg(withAlpha(t.chrome, "bb"))
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .justify_between()
                .items_center()
                .child(div().text_size(11).font_semibold().text_color(t.muted).child(`待办（${doneCount}/${todos.length}）`))
                .child(
                  div()
                    .id("todo-collapse")
                    .px(6)
                    .py(1)
                    .rounded(4)
                    .text_size(11)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.todoExpanded = !this.todoExpanded;
                      cx.notify();
                    })
                    .child(this.todoExpanded ? "收起" : "展开")
                )
            )
            .when(this.todoExpanded, (el2) =>
              el2.child(
                v_flex()
                  .max_h(108)
                  .overflow_y_scrollbar()
                  .gap(3)
                  .children(
                    todos.map((td) =>
                      h_flex()
                        .id(`todo-row-${td.lineIndex}`)
                        .px(6)
                        .h(23)
                        .gap(8)
                        .items_center()
                        .rounded(5)
                        .cursor_pointer()
                        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => this.toggleTodo(td.lineIndex, cx))
                        .child(
                          div()
                            .w(15)
                            .h(15)
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(3)
                            .border_1()
                            .border_color(td.checked ? t.ansi2 : t.border)
                            .when(td.checked, (b) => b.bg(withAlpha(t.ansi2, "33")).text_color(t.ansi2))
                            .text_size(10.5)
                            .child(td.checked ? "✓" : "")
                        )
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_size(12)
                            .text_color(td.checked ? t.dim : t.foreground)
                            .when(td.checked, (s) => s.line_through())
                            .child(td.text)
                        )
                    )
                  )
              )
            )
        )
      )
      .child(
        h_flex()
          .flex_1()
          .w_full()
          .min_h(0)
          .when(mode === "edit" || mode === "split", (el) =>
            el.child(
              div()
                .flex_1()
                .min_w(0)
                .h_full()
                .min_h(0)
                .p(8)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .when(mode === "split", (b) => b.border_r(1).border_color(t.border))
                .child(Editor.new(this.bodyEditor).font_family(font.font_family).text_size(narrow ? Math.max(13, (font.font_size || 15) - 2) : font.font_size).size_full())
            )
          )
          .when(mode === "preview" || mode === "split", (el) =>
            el.child(
              v_flex()
                .flex_1()
                .min_w(0)
                .h_full()
                .min_h(0)
                .px(narrow ? 12 : 16)
                .py(12)
                .font_family(font.ui_font_family || font.font_family)
                .text_size(13.5)
                .text_color(t.foreground)
                .child(TextView.markdown("memo-md-preview", active.body || "_（空内容）_").selectable(true).scrollable(true).size_full())
            )
          )
      );
  }

  render(cx) {
    if (!checking() && !this.dirty && !this.saving && this.pendingBusRev !== this.lastRev) {
      this.lastRev = this.pendingBusRev;
      this.reload(cx, this.activeId, true);
    }

    const t = theme();
    const font = settings();
    const isOverlay = Boolean(this.given?.overlay);
    const saveState = this.saving ? "保存中…" : this.dirty ? "未保存" : this.notice || `已保存 · ${this.memos.length} 条`;

    return v_flex()
      .id("memo-pad-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handleKey(e, cx))
      .when(!this.bare, (el) => el.rounded(10).border_1().border_color(t.border))
      .child(
        h_flex()
          .h(this.bare ? 32 : 42)
          .flex_none()
          .px(this.bare ? 14 : 14)
          .gap(8)
          .items_center()
          .when(!this.bare, (el) => el.bg(t.chrome).border_b(1).border_color(t.border))
          .when(this.bare, (el) => el.text_size(12.5))
          .when(this.narrow && this.narrowView === "editor", (el) =>
            el.child(
              div()
                .id("memo-narrow-back")
                .w(20)
                .cursor_pointer()
                .text_color(t.muted)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.narrowView = "list";
                  cx.notify();
                })
                .child("←")
            )
          )
          .when(!this.bare, (el) =>
            el.child(
              div()
                .px(6)
                .py(2)
                .rounded(4)
                .text_size(10.5)
                .font_semibold()
                .bg(withAlpha(t.ansi3, "28"))
                .text_color(t.ansi3)
                .child("NOTE")
            )
          )
          .child((this.bare ? div().font_medium() : div().font_semibold().text_size(13)).child(this.compact ? "便签浮窗" : this.sidebar ? "Memo" : "备忘录"))
          .when(this.compact && this.narrowView === "editor", (el) =>
            el.child(this.btn("compact-new", "+", false, false, (_e, cx) => this.createMemo(cx, false), t, true))
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(11.5)
              .text_color(this.dirty ? t.ansi3 : t.dim)
              .child(saveState)
          )
          .when(this.sidebar, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .child(this.btn("memo-sb-float", "浮窗", false, false, (_e, cx) => this.openFloating(cx), t, true))
                .child(this.btn("memo-sb-tab", "标签", false, false, () => this.openInTab(), t, true))
            )
          )
          .when(this.compact, (el) =>
            el.child(this.btn("memo-float-tab", "标签", false, false, () => this.openInTab(), t, true))
          )
          .when(!this.narrow, (el) =>
            el.child(this.btn("memo-float-btn", "浮窗", false, false, (_e, cx) => this.openFloating(cx), t))
          )
          .when(isOverlay, (el) =>
            el.child(
              this.btn(
                "memo-close-btn",
                "×",
                false,
                false,
                () => {
                  if (this.dirty) {
                    cx.spawn(async () => {
                      await this.flushSave(null);
                      closeOverlay(this.given.overlay);
                    });
                  } else {
                    closeOverlay(this.given.overlay);
                  }
                },
                t,
                this.compact
              )
            )
          )
      )
      .when(this.narrow && this.narrowView === "list", (el) =>
        el.child(
          v_flex()
            .flex_1()
            .w_full()
            .min_h(0)
            .child(this.renderSidebar(t, cx, true))
        )
      )
      .when(this.narrow && this.narrowView === "editor", (el) =>
        el.child(this.renderEditorPane(t, font, cx))
      )
      .when(!this.narrow, (el) =>
        el.child(
          h_flex()
            .flex_1()
            .w_full()
            .min_h(0)
            .child(this.renderSidebar(t, cx, false))
            .child(this.renderEditorPane(t, font, cx))
        )
      );
  }
}
