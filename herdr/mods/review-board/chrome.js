// Reusable gitview-inspired chrome components: crisp icon buttons, pills,
// path labels (dim folder shrinks first), status letters, spinners, segmented toggles, keycaps.

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { withAlpha } from "./highlight.js";

const ICONS = "mods/review-board/icons";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const SEVERITIES = [
  { id: "blocker", label: "阻断", role: "blocked" },
  { id: "major", label: "建议", role: "working" },
  { id: "nit", label: "细节", role: "muted" },
  { id: "question", label: "疑问", role: "done" },
];

export const VERDICTS = [
  { id: "request_changes", label: "需修改" },
  { id: "comment", label: "仅建议" },
  { id: "approve", label: "通过" },
];

export function severityColor(sev, t) {
  const found = SEVERITIES.find((s) => s.id === sev);
  return t[found?.role ?? "muted"] ?? t.muted;
}

export function severityLabel(sev) {
  return SEVERITIES.find((s) => s.id === sev)?.label ?? sev;
}

export const icon = (name, size, color) =>
  svg(`${ICONS}/${name}.svg`).size(size).flex_none().text_color(color);

export function iconButton(t, id, iconName, tip, onPress, { size = 22, active = false, color = null } = {}) {
  return div()
    .id(id)
    .size(size)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(6)
    .cursor_pointer()
    .when(active, (e) => e.bg(withAlpha(t.accent, "26")).text_color(t.accent))
    .when(!active, (e) => e.text_color(color || t.muted).hover((s) => s.bg(t.raised).text_color(t.foreground)))
    .tooltip(tip)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onPress(cx);
    })
    .child(svg(`${ICONS}/${iconName}.svg`).size(Math.round(size * 0.62)));
}

export function lineCounts(t, add, del) {
  const n = (text, color) => div().flex_none().text_size(11).text_color(color).child(text);
  return [add > 0 ? n(`+${add}`, t.ansi2) : null, del > 0 ? n(`−${del}`, t.ansi1) : null].filter(Boolean);
}

export function pill(t, text, { accent = false, id, onPress, tip } = {}) {
  const p = div()
    .flex_none()
    .px(6)
    .py(1)
    .rounded(5)
    .text_size(10.5)
    .when(accent, (e) => e.bg(t.accent).text_color(t.accent_foreground).font_medium())
    .when(!accent, (e) => e.border_1().border_color(t.border).text_color(t.muted))
    .when(Boolean(tip), (e) => e.tooltip(tip))
    .child(text);
  if (!onPress) return p;
  return p
    .id(id)
    .cursor_pointer()
    .hover((s) => s.opacity(0.88))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      cx.stop_propagation();
      onPress(cx);
    });
}

export const spinner = (t, on = true) =>
  on ? div().flex_none().w(10).text_color(t.dim).frames(SPINNER, 90).child(SPINNER[0]) : div().flex_none().w(10);

const STATUS_COLOR = { M: "working", A: "ansi2", U: "ansi1", D: "ansi1", R: "ansi4" };

export const letter = (t, l, size = 11) =>
  div()
    .w(14)
    .flex_none()
    .text_size(size)
    .font_semibold()
    .text_color(t[STATUS_COLOR[l]] ?? t.muted)
    .child(l ?? "");

export function pathLabel(t, path, { folder = true, bold = false, muted = false, size, grow = true } = {}) {
  const clean = path.endsWith("/") ? path.slice(0, -1) : path;
  const suffix = path.endsWith("/") ? "/" : "";
  const parts = clean.split("/");
  const name = (parts.pop() || "") + suffix;
  return h_flex()
    .when(grow, (e) => e.flex_1())
    .when(!grow, (e) => e.flex_shrink(1))
    .min_w(0)
    .overflow_hidden()
    .when(Boolean(size), (e) => e.text_size(size))
    .when(folder && parts.length > 0, (e) =>
      e.child(div().flex_shrink(100).min_w(0).truncate().text_color(t.dim).child(`${parts.join("/")}/`)),
    )
    .child(
      div()
        .flex_shrink(1)
        .min_w(24)
        .truncate()
        .text_color(muted ? t.muted : t.foreground)
        .when(bold, (e) => e.font_semibold())
        .child(name),
    );
}

export function noteLinesLabel(c, withSide = true) {
  if (c.scope === "global") return "全局意见";
  if (c.scope === "file") return "文件意见";
  const prefix = withSide && c.side === "old" ? "旧" : "";
  const start = c.line;
  const end = c.end_line ?? c.line;
  if (start === undefined) return "行级意见";
  return start === end ? `${prefix}L${start}` : `${prefix}L${start}-${end}`;
}

export function segmented(t, value, options, onPick) {
  return h_flex()
    .flex_none()
    .p(1)
    .gap(1)
    .rounded(6)
    .border_1()
    .border_color(t.border)
    .bg(t.background)
    .children(
      options.map((opt) => {
        const on = value === opt.id;
        return div()
          .id(`rv-seg-${opt.id}`)
          .px(7)
          .h(20)
          .flex()
          .items_center()
          .gap(4)
          .rounded(5)
          .text_size(11)
          .cursor_pointer()
          .when(on, (e) => e.bg(t.raised).text_color(t.foreground).font_medium())
          .when(!on, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
          .when(Boolean(opt.tip), (e) => e.tooltip(opt.tip))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            onPick(opt.id, cx);
          })
          .when(Boolean(opt.icon), (e) => e.child(icon(opt.icon, 11, on ? t.foreground : t.muted)))
          .child(opt.label);
      }),
    );
}

// ---- Keycap footer (exact gitview polish) ----

const MONO = "JetBrains Mono";
const SYMBOL = { enter: "⏎", escape: "esc", up: "↑", down: "↓" };
const capText = (k) => SYMBOL[k] ?? k;
const symbolic = (k) => k.length > 1 && capText(k).length === 1;

export function keycap(t, k) {
  return div()
    .flex_none()
    .min_w(16)
    .h(16)
    .px(4)
    .flex()
    .items_center()
    .justify_center()
    .rounded(4)
    .border_1()
    .border_color(t.border)
    .bg(t.raised)
    .when(!symbolic(k), (e) => e.font_family(MONO))
    .text_size(symbolic(k) ? 11.5 : 10)
    .text_color(t.foreground)
    .child(capText(k));
}

export function keyChip(t, caps, label) {
  return h_flex()
    .flex_none()
    .gap(4)
    .items_center()
    .child(h_flex().flex_none().gap(2).children(caps.map((k) => keycap(t, k))))
    .child(div().flex_none().text_size(11).text_color(t.dim).child(label));
}

export function keyFooter(t, chips, rightText = "") {
  return h_flex()
    .h(28)
    .flex_none()
    .px(12)
    .gap(12)
    .items_center()
    .border_t(1)
    .border_color(t.border)
    .bg(t.chrome)
    .text_size(11)
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .gap(12)
        .overflow_hidden()
        .children(chips.map((c) => keyChip(t, c.caps, c.label))),
    )
    .when(Boolean(rightText), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(rightText)));
}
