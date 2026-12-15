import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, theme, props, checking, closeOverlay, pickFiles } from "herdr";
import { findHtmlsInFolder, prepareAndOpenHtml, readRecentHtmlCache, withAlpha } from "./html-engine.js";

function currentLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

function baseName(p) {
  return String(p || "").split(/[\\/]/).pop() || p;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default class HtmlViewer extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.files = [];
    this.recent = [];
    this.loading = false;
    this.busyPath = null;
    this.status = null;
    this.error = null;
    this.listRoot = null;
    this.on = this.given.on ?? null;
    this.gen = 0;

    if (!checking()) {
      if (this.given.overlay) this.handle.focus();
      if (this.given.path) {
        this.openOne(this.given.path, this.given.on ?? null, cx, false);
      }
      this.refresh(cx);
    }
  }

  refresh(cx) {
    const { cwd, on } = currentLocation();
    const gen = ++this.gen;
    this.loading = true;
    this.listRoot = cwd;
    this.on = on ?? null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const [found, recent] = await Promise.all([findHtmlsInFolder(cwd, on), readRecentHtmlCache()]);
        if (this.gen !== gen) return;
        this.files = found;
        this.recent = recent;
      } catch {
        if (this.gen !== gen) return;
      } finally {
        if (this.gen === gen) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  openOne(path, on, cx, force = false) {
    this.busyPath = path;
    this.error = null;
    this.status = `正在准备并在浏览器打开 ${baseName(path)}…`;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await prepareAndOpenHtml(path, on, { force, cx });
        this.busyPath = null;
        this.status = `已在浏览器打开：${baseName(path)}${res.cached ? "（命中缓存）" : ""}`;
        this.recent = await readRecentHtmlCache();
      } catch (e) {
        this.busyPath = null;
        this.status = null;
        this.error = e?.message || String(e);
      } finally {
        cx.notify();
      }
    });
  }

  toolBtn(id, label, active, disabled, onClick, t) {
    return div()
      .id(id)
      .px(8)
      .h(26)
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_size(12)
      .when(active, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold())
      .when(!active && !disabled, (el) =>
        el
          .bg(withAlpha(t.raised || t.hover, "cc"))
          .text_color(t.foreground)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
      )
      .when(disabled, (el) => el.text_color(t.dim).opacity(0.45))
      .when(!disabled, (el) => el.on_click(onClick))
      .child(label);
  }

  render(cx) {
    const t = theme();
    const isOverlay = Boolean(this.given?.overlay);
    return v_flex()
      .id("html-viewer-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e) => {
        if ((e?.key || "").toLowerCase() === "escape" && isOverlay) closeOverlay(this.given.overlay);
      })
      .when(isOverlay, (el) => el.rounded(10).border_1().border_color(t.border))
      .child(
        h_flex()
          .h(46)
          .flex_none()
          .px(14)
          .gap(10)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(withAlpha(t.ansi3, "28"))
              .text_color(t.ansi3)
              .child("HTML")
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().font_semibold().text_size(13).child("HTML 预览器（浏览器渲染）"))
              .child(
                div()
                  .truncate()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(this.listRoot ? `${this.on ? `[${this.on}] ` : "[本地] "}${this.listRoot}` : "自动缓存远端 HTML 并用系统默认浏览器打开")
              )
          )
          .child(
            this.toolBtn(
              "pick-local-html",
              "选择本地 HTML…",
              true,
              false,
              async (_e, cx) => {
                const chosen = await pickFiles({ prompt: "打开 HTML", multiple: false });
                if (chosen?.[0] && /\.html?$/i.test(chosen[0])) {
                  this.openOne(chosen[0], null, cx, false);
                }
              },
              t
            )
          )
          .child(this.toolBtn("refresh-html-list", "刷新", false, this.loading, (_e, cx) => this.refresh(cx), t))
          .when(isOverlay, (el) => el.child(this.toolBtn("close-html", "×", false, false, () => closeOverlay(this.given.overlay), t)))
      )
      .when(Boolean(this.status || this.error), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(14)
            .py(7)
            .bg(withAlpha(this.error ? t.ansi1 : t.ansi2, "18"))
            .border_b(1)
            .border_color(t.border)
            .child(div().text_size(12).text_color(this.error ? t.ansi1 : t.ansi2).child(this.error || this.status))
        )
      )
      .child(
        v_flex()
          .id("html-viewer-body")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(16)
          .gap(14)
          .child(
            v_flex()
              .gap(6)
              .child(div().text_size(11.5).font_semibold().text_color(t.dim).child(`当前目录 HTML（${this.files.length}）`))
              .when(this.loading, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("正在扫描当前目录…")))
              .when(!this.loading && this.files.length === 0, (el) =>
                el.child(div().p(8).text_size(12).text_color(t.dim).child("当前目录下未找到 .html / .htm 文件（你也可以直接在 Files 树或终端里点击 HTML 链接）。"))
              )
              .children(
                this.files.map((p, i) => {
                  const rel = this.listRoot && p.startsWith(this.listRoot) ? p.slice(this.listRoot.length).replace(/^[\\/]/, "") : p;
                  return h_flex()
                    .id(`html-cwd-${i}`)
                    .h(32)
                    .px(10)
                    .gap(8)
                    .items_center()
                    .rounded(6)
                    .bg(withAlpha(t.surface || t.chrome, "88"))
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.openOne(p, this.on, cx, false))
                    .child(div().px(5).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi3, "26")).text_color(t.ansi3).child("HTML"))
                    .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(rel || baseName(p)))
                    .child(div().text_size(11).text_color(t.dim).child(this.busyPath === p ? "打开中…" : "浏览器打开 ↗"));
                })
              )
          )
          .when(this.recent.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(6)
                .child(div().text_size(11.5).font_semibold().text_color(t.dim).child(`最近打开的远端 HTML 缓存（${this.recent.length}）`))
                .children(
                  this.recent.map((it, i) =>
                    h_flex()
                      .id(`html-rec-${i}`)
                      .h(32)
                      .px(10)
                      .gap(8)
                      .items_center()
                      .rounded(6)
                      .bg(withAlpha(t.surface || t.chrome, "66"))
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.openOne(it.path, it.on, cx, false))
                      .child(div().px(5).py(1).rounded(4).text_size(9.5).font_semibold().bg(withAlpha(t.ansi3, "20")).text_color(t.ansi3).child("HTML"))
                      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(it.name || baseName(it.path)))
                      .child(div().text_size(11).text_color(t.dim).child([it.on, formatBytes(it.size)].filter(Boolean).join(" · ")))
                  )
                )
            )
          )
      );
  }
}
