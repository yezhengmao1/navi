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
import { inspectPdf, inspectAndRenderFirstPage, renderPdfPage, findPdfsInFolder, withAlpha } from "./pdf-engine.js";

const ZOOM_STEPS = [0.6, 0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

function currentLocation() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder || null, on };
}

function baseName(p) {
  if (!p) return "PDF 阅读器";
  const parts = String(p).split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function paperTag(wPt, hPt) {
  if (!wPt || !hPt) return "";
  const w = Math.min(wPt, hPt), h = Math.max(wPt, hPt);
  if (Math.abs(w - 595) < 12 && Math.abs(h - 842) < 14) return "A4";
  if (Math.abs(w - 612) < 12 && Math.abs(h - 792) < 14) return "Letter";
  return `${Math.round(wPt)}×${Math.round(hPt)}pt`;
}

export default class PdfViewer extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.path = this.given.path ?? null;
    this.on = this.given.on ?? null;
    this.page = Math.max(1, Number(this.given.page || 1) || 1);
    this.zoomMode = "fit"; // "fit" | number
    this.viewMode = "single"; // "single" | "continuous"
    this.meta = null;
    this.pagesMap = new Map();
    this.viewWidth = 880;
    this.loading = false;
    this.error = null;
    this.pdfList = null;
    this.listLoading = false;
    this.listRoot = null;
    this.gen = 0;

    if (!checking()) {
      if (this.given.overlay) this.handle.focus();
      if (this.path) {
        this.openPdf(this.path, this.on, this.page, cx);
      } else {
        this.loadPdfList(cx);
      }
    }
  }

  effectiveDpi() {
    if (this.zoomMode === "fit") return this.viewWidth > 1050 ? 200 : 150;
    return this.zoomMode >= 1.35 ? 210 : 150;
  }

  openPdf(path, on, startPage, cx, force = false) {
    const gen = ++this.gen;
    this.path = path;
    this.on = on ?? null;
    this.page = Math.max(1, Number(startPage || 1) || 1);
    this.meta = null;
    this.pagesMap = new Map();
    this.error = null;
    this.loading = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const dpi = this.effectiveDpi();
        const { meta, firstPage } = await inspectAndRenderFirstPage(path, this.on, this.page, dpi, force);
        if (this.gen !== gen) return;
        this.meta = meta;
        this.page = firstPage?.page || Math.max(1, Math.min(meta.pages, this.page));
        if (firstPage?.src) {
          this.pagesMap.set(this.page, { ...firstPage, loading: false, error: null });
        }
        this.loading = false;
        cx.notify();
        if (this.viewMode === "single" && this.page + 1 <= meta.pages) {
          this.ensurePage(this.page + 1, cx, false, false);
        } else if (this.viewMode === "continuous") {
          this.ensureVisiblePages(cx);
        }
      } catch (e) {
        if (this.gen !== gen) return;
        this.loading = false;
        this.error = e?.message || String(e);
        cx.notify();
      }
    });
  }

  loadPdfList(cx) {
    const { cwd, on } = currentLocation();
    const gen = ++this.gen;
    this.listLoading = true;
    this.listRoot = cwd;
    this.on = on ?? null;
    this.pdfList = [];
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const list = await findPdfsInFolder(cwd, on);
        if (this.gen !== gen) return;
        this.pdfList = list;
      } catch {
        if (this.gen !== gen) return;
        this.pdfList = [];
      } finally {
        if (this.gen === gen) {
          this.listLoading = false;
          cx.notify();
        }
      }
    });
  }

  ensureVisiblePages(cx, force = false) {
    if (!this.meta) return;
    if (this.viewMode === "single") {
      this.ensurePage(this.page, cx, force, true);
    } else {
      const start = Math.max(1, this.page - 1);
      const end = Math.min(this.meta.pages, start + 4);
      for (let p = start; p <= end; p++) {
        this.ensurePage(p, cx, force, false);
      }
    }
  }

  ensurePage(pageNum, cx, force = false, prefetchNeighbor = false) {
    if (!this.meta) return;
    const total = this.meta.pages;
    const p = Math.max(1, Math.min(total, pageNum));
    const dpi = this.effectiveDpi();
    const cur = this.pagesMap.get(p);
    if (!force && cur && !cur.error && (cur.loading || (cur.src && cur.dpi >= dpi))) {
      return;
    }

    const gen = this.gen;
    this.pagesMap.set(p, { loading: true, error: null, dpi, src: cur?.src ?? null, width: cur?.width ?? null, height: cur?.height ?? null });
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const rendered = await renderPdfPage(this.meta, p, dpi, force);
        if (this.gen !== gen) return;
        this.pagesMap.set(p, { ...rendered, loading: false, error: null });
        cx.notify();
        if (prefetchNeighbor) {
          if (p + 1 <= total) this.ensurePage(p + 1, cx, false, false);
          if (p - 1 >= 1 && !this.pagesMap.get(p - 1)?.src) this.ensurePage(p - 1, cx, false, false);
        }
      } catch (e) {
        if (this.gen !== gen) return;
        this.pagesMap.set(p, { loading: false, error: e?.message || String(e), dpi });
        cx.notify();
      }
    });
  }

  setPage(next, cx) {
    if (!this.meta) return;
    const clamped = Math.max(1, Math.min(this.meta.pages, next));
    if (clamped === this.page) return;
    this.page = clamped;
    const dpi = this.effectiveDpi();
    const cur = this.pagesMap.get(clamped);
    const seq = (this.pageFlipSeq = (this.pageFlipSeq || 0) + 1);
    if (cur?.src && cur.dpi >= dpi) {
      this.ensureVisiblePages(cx);
    } else {
      cx.spawn(async (cx) => {
        await cx.sleep(60);
        if (this.pageFlipSeq !== seq) return;
        this.ensureVisiblePages(cx);
      });
    }
    cx.notify();
  }

  stepZoom(delta, cx) {
    if (this.zoomMode === "fit") {
      this.zoomMode = delta > 0 ? 1.25 : 0.9;
    } else {
      let idx = ZOOM_STEPS.findIndex((z) => z >= this.zoomMode - 0.01);
      if (idx < 0) idx = 3;
      const nextIdx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + delta));
      this.zoomMode = ZOOM_STEPS[nextIdx];
    }
    this.ensureVisiblePages(cx);
    cx.notify();
  }

  openInTab(cx) {
    if (!this.path) return;
    run("tab.new", {
      name: baseName(this.path),
      mod: "pdf-viewer",
      props: { path: this.path, on: this.on, page: this.page },
    });
    if (this.given.overlay) closeOverlay(this.given.overlay);
    cx.notify();
  }

  handleKey(e, cx) {
    const key = (e?.key || "").toLowerCase();
    if (!key) return;
    if (key === "escape" && this.given.overlay) {
      closeOverlay(this.given.overlay);
      return;
    }
    if (!this.meta) return;
    if (key === "right" || key === "arrowright" || key === "pagedown" || key === "j" || key === " ") {
      this.setPage(this.page + 1, cx);
    } else if (key === "left" || key === "arrowleft" || key === "pageup" || key === "k") {
      this.setPage(this.page - 1, cx);
    } else if (key === "home") {
      this.setPage(1, cx);
    } else if (key === "end") {
      this.setPage(this.meta.pages, cx);
    } else if (key === "=" || key === "+") {
      this.stepZoom(1, cx);
    } else if (key === "-") {
      this.stepZoom(-1, cx);
    } else if (key === "0") {
      this.zoomMode = "fit";
      this.ensureVisiblePages(cx);
      cx.notify();
    } else if (key === "r") {
      this.openPdf(this.path, this.on, this.page, cx, true);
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

  renderPageCard(pageNum, t, cx) {
    const p = this.pagesMap.get(pageNum);
    const maxW = Math.max(260, (this.viewWidth || 880) - 56);
    const ptW = this.meta?.widthPt || 595;
    const ptH = this.meta?.heightPt || 842;
    const targetW =
      this.zoomMode === "fit"
        ? Math.min(maxW, Math.max(640, maxW))
        : Math.max(220, Math.round(ptW * (96 / 72) * this.zoomMode));

    if (!p || (p.loading && !p.src)) {
      const estH = Math.round(targetW * (ptH / ptW));
      return v_flex()
        .id(`pdf-page-loading-${pageNum}`)
        .w(targetW)
        .h(Math.min(estH, 760))
        .items_center()
        .justify_center()
        .rounded(6)
        .bg(t.surface || t.raised)
        .border_1()
        .border_color(t.border)
        .child(div().text_size(13).text_color(t.muted).child(`正在渲染第 ${pageNum} 页…`));
    }

    if (p.error && !p.src) {
      return v_flex()
        .id(`pdf-page-err-${pageNum}`)
        .w(Math.min(targetW, 560))
        .p(20)
        .gap(10)
        .items_center()
        .rounded(8)
        .bg(t.surface || t.raised)
        .border_1()
        .border_color(t.ansi1)
        .child(div().text_size(13).font_semibold().text_color(t.ansi1).child(`第 ${pageNum} 页渲染失败`))
        .child(div().text_size(12).text_color(t.dim).child(p.error))
        .child(this.toolBtn(`retry-${pageNum}`, "重试此页", false, false, (_e, cx) => this.ensurePage(pageNum, cx, true), t));
    }

    const dispW = this.zoomMode === "fit" ? targetW : Math.max(220, Math.round(targetW));
    const dispH = Math.max(120, Math.round((dispW * p.height) / p.width));

    return v_flex()
      .id(`pdf-page-wrap-${pageNum}`)
      .gap(6)
      .items_center()
      .when(this.viewMode === "continuous", (el) =>
        el.child(
          div()
            .text_size(11)
            .text_color(t.dim)
            .child(`第 ${pageNum} / ${this.meta.pages} 页`)
        )
      )
      .child(
        div()
          .w(dispW)
          .h(dispH)
          .bg("#ffffff")
          .rounded(4)
          .overflow_hidden()
          .border_1()
          .border_color(withAlpha(t.border, "aa"))
          .child(image(p.src).w(dispW).h(dispH))
      );
  }

  renderPicker(t) {
    const files = this.pdfList ?? [];
    return v_flex()
      .id("pdf-picker")
      .flex_1()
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
              .child(div().text_size(14).font_semibold().child("选择要打开的 PDF 文件"))
              .child(
                div()
                  .text_size(12)
                  .text_color(t.dim)
                  .child(
                    this.listRoot
                      ? `${this.on ? `[${this.on}] ` : "[本地] "}${this.listRoot}`
                      : "当前未聚焦工作目录，可直接选择本地 PDF 文件"
                  )
              )
          )
          .child(
            h_flex()
              .gap(8)
              .child(
                this.toolBtn(
                  "pick-local-pdf",
                  "选择本地 PDF…",
                  true,
                  false,
                  async (_e, cx) => {
                    const chosen = await pickFiles({ prompt: "打开 PDF", multiple: false });
                    if (chosen?.[0] && /\.pdf$/i.test(chosen[0])) {
                      this.openPdf(chosen[0], null, 1, cx);
                    }
                  },
                  t
                )
              )
              .child(this.toolBtn("refresh-pdf-list", "刷新列表", false, this.listLoading, (_e, cx) => this.loadPdfList(cx), t))
          )
      )
      .child(
        v_flex()
          .id("pdf-picker-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .rounded(8)
          .bg(t.surface || t.chrome)
          .border_1()
          .border_color(t.border)
          .p(8)
          .gap(4)
          .when(this.listLoading, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child("正在扫描目录中的 PDF…")))
          .when(!this.listLoading && files.length === 0, (el) =>
            el.child(div().p(12).text_size(12).text_color(t.dim).child("当前目录下未找到 .pdf 文件（深度 ≤ 4）。你也可以在 Files 面板点击 PDF，或 Ctrl+点击终端里的 PDF 路径。"))
          )
          .children(
            files.map((p, idx) => {
              const rel = this.listRoot && p.startsWith(this.listRoot) ? p.slice(this.listRoot.length).replace(/^[\\/]/, "") : p;
              return h_flex()
                .id(`pick-pdf-${idx}`)
                .px(10)
                .h(32)
                .gap(8)
                .items_center()
                .rounded(6)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => this.openPdf(p, this.on, 1, cx))
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .text_size(10)
                    .font_semibold()
                    .bg(withAlpha(t.ansi1, "26"))
                    .text_color(t.ansi1)
                    .child("PDF")
                )
                .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(rel || baseName(p)));
            })
          )
      );
  }

  render(cx) {
    const t = theme();
    const isOverlay = Boolean(this.given?.overlay);
    const total = this.meta?.pages ?? 0;
    const zoomLabel = this.zoomMode === "fit" ? "适应宽度" : `${Math.round(this.zoomMode * 100)}%`;
    const metaDesc = this.meta
      ? [
          `${this.meta.pages} 页`,
          paperTag(this.meta.widthPt, this.meta.heightPt),
          formatBytes(this.meta.size),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

    const continuousEnd = this.meta ? Math.min(this.meta.pages, Math.max(1, this.page - 1) + 4) : 1;
    const continuousStart = this.meta ? Math.max(1, this.page - 1) : 1;
    const pagesToRender =
      !this.meta
        ? []
        : this.viewMode === "single"
        ? [this.page]
        : Array.from({ length: continuousEnd - continuousStart + 1 }, (_, i) => continuousStart + i);

    return v_flex()
      .id("pdf-viewer-root")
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
            el.child(this.toolBtn("back-picker", "← 列表", false, false, (_e, cx) => {
              this.path = null;
              this.meta = null;
              this.error = null;
              this.loadPdfList(cx);
            }, t))
          )
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(withAlpha(t.ansi1, "28"))
              .text_color(t.ansi1)
              .child("PDF")
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().truncate().font_semibold().text_size(13).child(baseName(this.path)))
              .when(Boolean(metaDesc || this.on), (el) =>
                el.child(
                  div()
                    .truncate()
                    .text_size(11)
                    .text_color(t.dim)
                    .child([this.on || "本地", metaDesc].filter(Boolean).join(" · "))
                )
              )
          )
          .when(Boolean(this.meta), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .child(this.toolBtn("pg-first", "«", false, this.page <= 1, (_e, cx) => this.setPage(1, cx), t))
                .child(this.toolBtn("pg-prev", "‹", false, this.page <= 1, (_e, cx) => this.setPage(this.page - 1, cx), t))
                .when(total > 10, (el) =>
                  el.child(this.toolBtn("pg-m5", "-5", false, this.page <= 1, (_e, cx) => this.setPage(this.page - 5, cx), t))
                )
                .child(
                  div()
                    .px(8)
                    .text_size(12)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(`${this.page} / ${total}`)
                )
                .when(total > 10, (el) =>
                  el.child(this.toolBtn("pg-p5", "+5", false, this.page >= total, (_e, cx) => this.setPage(this.page + 5, cx), t))
                )
                .child(this.toolBtn("pg-next", "›", false, this.page >= total, (_e, cx) => this.setPage(this.page + 1, cx), t))
                .child(this.toolBtn("pg-last", "»", false, this.page >= total, (_e, cx) => this.setPage(total, cx), t))
            )
          )
          .when(Boolean(this.meta), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .child(
                  this.toolBtn(
                    "mode-toggle",
                    this.viewMode === "single" ? "单页" : "连续",
                    this.viewMode === "continuous",
                    false,
                    (_e, cx) => {
                      this.viewMode = this.viewMode === "single" ? "continuous" : "single";
                      this.ensureVisiblePages(cx);
                      cx.notify();
                    },
                    t
                  )
                )
                .child(this.toolBtn("zoom-out", "-", false, false, (_e, cx) => this.stepZoom(-1, cx), t))
                .child(
                  this.toolBtn(
                    "zoom-fit",
                    zoomLabel,
                    this.zoomMode === "fit",
                    false,
                    (_e, cx) => {
                      this.zoomMode = "fit";
                      this.ensureVisiblePages(cx);
                      cx.notify();
                    },
                    t
                  )
                )
                .child(this.toolBtn("zoom-in", "+", false, false, (_e, cx) => this.stepZoom(1, cx), t))
                .child(this.toolBtn("pdf-refresh", "刷新", false, false, (_e, cx) => this.openPdf(this.path, this.on, this.page, cx, true), t))
            )
          )
          .when(Boolean(this.path && isOverlay), (el) =>
            el.child(this.toolBtn("open-in-tab", "标签页打开", false, false, (_e, cx) => this.openInTab(cx), t))
          )
          .when(isOverlay, (el) =>
            el.child(this.toolBtn("close-pdf", "×", false, false, () => closeOverlay(this.given.overlay), t))
          )
      )
      .when(!this.path, (el) => el.child(this.renderPicker(t)))
      .when(Boolean(this.path && this.loading), (el) =>
        el.child(
          v_flex()
            .flex_1()
            .min_h(0)
            .items_center()
            .justify_center()
            .gap(8)
            .child(div().text_size(14).text_color(t.muted).child("正在加载 PDF 信息…"))
            .child(div().text_size(12).text_color(t.dim).child(this.path))
        )
      )
      .when(Boolean(this.path && !this.loading && this.error), (el) =>
        el.child(
          v_flex()
            .flex_1()
            .min_h(0)
            .items_center()
            .justify_center()
            .p(24)
            .gap(12)
            .child(div().text_size(14).font_semibold().text_color(t.ansi1).child("无法打开此 PDF"))
            .child(div().max_w(560).text_size(12.5).text_color(t.dim).child(this.error))
            .child(this.toolBtn("reload-err", "重试", false, false, (_e, cx) => this.openPdf(this.path, this.on, this.page, cx), t))
        )
      )
      .when(Boolean(this.path && !this.loading && !this.error && this.meta), (el) =>
        el.child(
          v_flex()
            .id("pdf-canvas-scroll")
            .flex_1()
            .min_h(0)
            .w_full()
            .overflow_scroll()
            .bg(t.canvas || t.chrome)
            .on_size_change((size, cx) => {
              const z = settings()?.zoom || 1;
              const w = Math.round((size?.width || 880) / z);
              if (Math.abs(w - this.viewWidth) > 12) {
                this.viewWidth = w;
                cx.notify();
              }
            })
            .child(
              v_flex()
                .w_full()
                .p(20)
                .gap(18)
                .items_center()
                .children(pagesToRender.map((p) => this.renderPageCard(p, t, cx)))
                .when(this.viewMode === "continuous" && continuousEnd < total, (el) =>
                  el.child(
                    this.toolBtn(
                      "next-batch",
                      `继续加载下几页 (当前至 ${continuousEnd}/${total}) →`,
                      false,
                      false,
                      (_e, cx) => this.setPage(Math.min(total, continuousEnd + 1), cx),
                      t
                    )
                  )
                )
            )
        )
      );
  }
}
