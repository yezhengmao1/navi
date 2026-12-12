import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  theme,
  settings,
  props,
  checking,
  closeOverlay,
  pickFiles,
  run,
} from "herdr";
import { loadImageAsset, findImagesInFolder, withAlpha } from "./img-engine.js";

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0];

function currentLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

function baseName(p) {
  if (!p) return "图片预览";
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default class ImageViewer extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.path = this.given.path ?? null;
    this.on = this.given.on ?? null;
    this.zoomMode = "fit"; // "fit" | number
    this.paperLight = true; // default white backdrop for academic/transparent plots
    this.img = null;
    this.loading = false;
    this.error = null;
    this.notice = null;
    this.imgList = null;
    this.listLoading = false;
    this.listRoot = null;
    this.viewWidth = 900;
    this.viewHeight = 620;
    this.gen = 0;

    if (!checking()) {
      if (this.given.overlay) this.handle.focus();
      if (this.path) {
        this.openImage(this.path, this.on, cx, false);
      } else {
        this.loadList(cx);
      }
    }
  }

  openImage(path, on, cx, force = false) {
    const gen = ++this.gen;
    this.path = path;
    this.on = on ?? null;
    this.loading = true;
    this.error = null;
    this.notice = null;
    if (!force) this.img = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await loadImageAsset(path, this.on, force);
        if (this.gen !== gen) return;
        this.img = res;
        this.loading = false;
      } catch (e) {
        if (this.gen !== gen) return;
        this.loading = false;
        this.error = e?.message || String(e);
      } finally {
        cx.notify();
      }
    });
  }

  loadList(cx) {
    const { cwd, on } = currentLocation();
    const gen = ++this.gen;
    this.listLoading = true;
    this.listRoot = cwd;
    this.on = on ?? null;
    this.imgList = [];
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const list = await findImagesInFolder(cwd, on);
        if (this.gen !== gen) return;
        this.imgList = list;
      } catch {
        if (this.gen !== gen) return;
        this.imgList = [];
      } finally {
        if (this.gen === gen) {
          this.listLoading = false;
          cx.notify();
        }
      }
    });
  }

  stepZoom(delta, cx) {
    if (this.zoomMode === "fit") {
      this.zoomMode = delta > 0 ? 1.25 : 0.75;
    } else {
      let idx = ZOOM_STEPS.findIndex((z) => z >= this.zoomMode - 0.01);
      if (idx < 0) idx = 3;
      this.zoomMode = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + delta))];
    }
    cx.notify();
  }

  openInTab(cx) {
    if (!this.path) return;
    run("tab.new", {
      name: baseName(this.path),
      mod: "image-viewer",
      props: { path: this.path, on: this.on },
    });
    if (this.given.overlay) closeOverlay(this.given.overlay);
    cx.notify();
  }

  handleKey(e, cx) {
    const k = (e?.key || "").toLowerCase();
    if (k === "escape" && this.given.overlay) {
      closeOverlay(this.given.overlay);
    } else if (k === "=" || k === "+") {
      this.stepZoom(1, cx);
    } else if (k === "-") {
      this.stepZoom(-1, cx);
    } else if (k === "0") {
      this.zoomMode = "fit";
      cx.notify();
    } else if (k === "1") {
      this.zoomMode = 1.0;
      cx.notify();
    } else if (k === "b") {
      this.paperLight = !this.paperLight;
      cx.notify();
    } else if (k === "r" && this.path) {
      this.openImage(this.path, this.on, cx, true);
    }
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
        el.bg(withAlpha(t.raised || t.hover, "cc"))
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

  renderPicker(t) {
    const files = this.imgList ?? [];
    return v_flex()
      .id("img-picker")
      .flex_1()
      .w_full()
      .h_full()
      .min_h(0)
      .p(20)
      .gap(14)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(12)
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(14).font_semibold().child("选择要预览的图片"))
              .child(
                div()
                  .text_size(12)
                  .text_color(t.dim)
                  .child(
                    this.listRoot
                      ? `${this.on ? `[${this.on}] ` : "[本地] "}${this.listRoot}`
                      : "当前未聚焦工作目录，可直接选择本地图片"
                  )
              )
          )
          .child(
            h_flex()
              .gap(8)
              .child(
                this.toolBtn(
                  "pick-local-img",
                  "选择本地图片…",
                  true,
                  false,
                  async (_e, cx) => {
                    const chosen = await pickFiles({ prompt: "打开图片", multiple: false });
                    if (chosen?.[0] && /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(chosen[0])) {
                      this.openImage(chosen[0], null, cx, false);
                    }
                  },
                  t
                )
              )
              .child(this.toolBtn("refresh-img-list", "刷新列表", false, this.listLoading, (_e, cx) => this.loadList(cx), t))
          )
      )
      .child(
        v_flex()
          .id("img-picker-list")
          .flex_1()
          .w_full()
          .min_h(0)
          .overflow_y_scrollbar()
          .rounded(8)
          .bg(t.surface || t.chrome)
          .border_1()
          .border_color(t.border)
          .p(8)
          .gap(4)
          .when(this.listLoading, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child("正在扫描目录中的图片…")))
          .when(!this.listLoading && files.length === 0, (el) =>
            el.child(div().p(12).text_size(12).text_color(t.dim).child("当前目录下未找到图片（深度 ≤ 4）。你也可以在 Files 面板点击图片，或 Ctrl+点击终端里的图片路径。"))
          )
          .children(
            files.map((p, idx) => {
              const rel = this.listRoot && p.startsWith(this.listRoot) ? p.slice(this.listRoot.length).replace(/^[\\/]/, "") : p;
              return h_flex()
                .id(`pick-img-${idx}`)
                .px(10)
                .h(32)
                .gap(8)
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.openImage(p, this.on, cx, false))
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .text_size(10)
                    .font_semibold()
                    .bg(withAlpha(t.ansi4, "26"))
                    .text_color(t.ansi4)
                    .child("IMG")
                )
                .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(rel || baseName(p)));
            })
          )
      );
  }

  render(cx) {
    const t = theme();
    const isOverlay = Boolean(this.given?.overlay);
    const dimsText = this.img?.width && this.img?.height ? `${this.img.width}×${this.img.height}` : "";
    const metaDesc = this.img
      ? [this.on || "本地", dimsText, formatBytes(this.img.size), this.notice].filter(Boolean).join(" · ")
      : [this.on || "本地", this.notice].filter(Boolean).join(" · ");

    const availW = Math.max(240, (this.viewWidth || 900) - 48);
    const availH = Math.max(200, (this.viewHeight || 620) - 48);
    const rawW = this.img?.width || 800;
    const rawH = this.img?.height || 520;
    let dispW = availW;
    let dispH = Math.round((dispW * rawH) / rawW);
    if (this.img) {
      if (this.zoomMode === "fit") {
        const scale = Math.min(availW / rawW, availH / rawH, 2.5);
        dispW = Math.max(120, Math.round(rawW * scale));
        dispH = Math.max(80, Math.round(rawH * scale));
      } else {
        dispW = Math.max(64, Math.round(rawW * this.zoomMode));
        dispH = Math.max(48, Math.round(rawH * this.zoomMode));
      }
    }
    const zoomLabel = this.zoomMode === "fit" ? "适应窗口" : `${Math.round(this.zoomMode * 100)}%`;

    return v_flex()
      .id("image-viewer-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.handleKey(e, cx))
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
          .when(Boolean(this.path && !this.given?.path), (el) =>
            el.child(
              this.toolBtn(
                "back-img-picker",
                "← 列表",
                false,
                false,
                (_e, cx) => {
                  this.path = null;
                  this.img = null;
                  this.error = null;
                  this.loadList(cx);
                },
                t
              )
            )
          )
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(withAlpha(t.ansi4, "28"))
              .text_color(t.ansi4)
              .child("IMG")
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().truncate().font_semibold().text_size(13).child(baseName(this.path)))
              .when(Boolean(metaDesc), (el) =>
                el.child(div().truncate().text_size(11).text_color(t.dim).child(metaDesc))
              )
          )
          .when(Boolean(this.img), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .child(this.toolBtn("img-zout", "-", false, false, (_e, cx) => this.stepZoom(-1, cx), t))
                .child(this.toolBtn("img-zfit", zoomLabel, this.zoomMode === "fit", false, (_e, cx) => { this.zoomMode = "fit"; cx.notify(); }, t))
                .child(this.toolBtn("img-z100", "1:1", this.zoomMode === 1.0, false, (_e, cx) => { this.zoomMode = 1.0; cx.notify(); }, t))
                .child(this.toolBtn("img-zin", "+", false, false, (_e, cx) => this.stepZoom(1, cx), t))
                .child(
                  this.toolBtn(
                    "img-bg",
                    this.paperLight ? "白底" : "深底",
                    this.paperLight,
                    false,
                    (_e, cx) => {
                      this.paperLight = !this.paperLight;
                      cx.notify();
                    },
                    t
                  )
                )
            )
          )
          .when(Boolean(this.path), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .child(this.toolBtn("img-refresh", "刷新", false, this.loading, (_e, cx) => this.openImage(this.path, this.on, cx, true), t))
                .child(
                  this.toolBtn(
                    "img-copy-path",
                    "复制路径",
                    false,
                    false,
                    (_e, cx) => {
                      cx.write_to_clipboard(this.path);
                      this.notice = "路径已复制";
                      cx.notify();
                    },
                    t
                  )
                )
            )
          )
          .when(Boolean(this.path && isOverlay), (el) =>
            el.child(this.toolBtn("img-tab", "标签页打开", false, false, (_e, cx) => this.openInTab(cx), t))
          )
          .when(isOverlay, (el) =>
            el.child(this.toolBtn("img-close", "×", false, false, () => closeOverlay(this.given.overlay), t))
          )
      )
      .when(!this.path, (el) => el.child(this.renderPicker(t)))
      .when(Boolean(this.path && this.loading && !this.img), (el) =>
        el.child(
          v_flex()
            .flex_1()
            .min_h(0)
            .items_center()
            .justify_center()
            .gap(8)
            .child(div().text_size(14).text_color(t.muted).child("正在加载图片…"))
            .child(div().text_size(12).text_color(t.dim).child(this.path))
        )
      )
      .when(Boolean(this.path && !this.loading && this.error && !this.img), (el) =>
        el.child(
          v_flex()
            .flex_1()
            .min_h(0)
            .items_center()
            .justify_center()
            .p(24)
            .gap(12)
            .child(div().text_size(14).font_semibold().text_color(t.ansi1).child("无法加载此图片"))
            .child(div().max_w(560).text_size(12.5).text_color(t.dim).child(this.error))
            .child(this.toolBtn("img-retry", "重试", false, false, (_e, cx) => this.openImage(this.path, this.on, cx, true), t))
        )
      )
      .when(Boolean(this.path && this.img), (el) =>
        el.child(
          v_flex()
            .id("img-canvas-scroll")
            .flex_1()
            .min_h(0)
            .w_full()
            .overflow_scroll()
            .bg(t.canvas || t.chrome)
            .on_size_change((size, cx) => {
              const z = settings()?.zoom || 1;
              const w = Math.round((size?.width || 900) / z);
              const h = Math.round((size?.height || 620) / z);
              if (Math.abs(w - this.viewWidth) > 12 || Math.abs(h - this.viewHeight) > 12) {
                this.viewWidth = w;
                this.viewHeight = h;
                cx.notify();
              }
            })
            .child(
              v_flex()
                .w_full()
                .min_h_full()
                .p(24)
                .items_center()
                .justify_center()
                .child(
                  div()
                    .w(dispW)
                    .h(dispH)
                    .bg(this.paperLight ? "#ffffff" : t.background)
                    .rounded(6)
                    .overflow_hidden()
                    .border_1()
                    .border_color(withAlpha(t.border, "cc"))
                    .child(image(this.img.src).w(dispW).h(dispH))
                )
            )
        )
      );
  }
}
