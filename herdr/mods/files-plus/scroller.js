// Custom virtualized scroller with variable item heights, optional sideways scrolling,
// draggable scrollbar thumbs, and full interactive row support (buttons, inline cards, drag select).

import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { settings } from "herdr";

const BAR = 6;

export function unzoom(px) {
  const z = Number(settings().zoom);
  return Number.isFinite(z) && z > 0 ? px / z : px;
}

export class Scroller {
  constructor(id, { horizontal = false } = {}) {
    this.id = id;
    this.top = 0;
    this.height = 0;
    this.sizes = [];
    this.offsets = [0];
    this.dragging = null;
    this.horizontal = horizontal;
    this.left = 0;
    this.vw = 0;
    this.content = 0;
    this.pending = null;
  }

  rangeX() {
    return Math.max(this.content, this.vw);
  }

  clampX() {
    this.left = Math.max(0, Math.min(this.left, this.rangeX() - this.vw));
  }

  setContent(px) {
    if (px === this.content) return false;
    this.content = px;
    this.clampX();
    return true;
  }

  scrollByX(px) {
    const before = this.left;
    this.left += px;
    this.clampX();
    return this.left !== before;
  }

  resetX() {
    const changed = this.left !== 0 || this.content !== 0;
    this.left = 0;
    this.content = 0;
    return changed;
  }

  resetTop() {
    this.top = 0;
  }

  measure(list) {
    const offsets = new Array(list.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < list.length; i++) offsets[i + 1] = offsets[i] + list[i];
    this.sizes = list;
    this.offsets = offsets;
    this.clamp();
  }

  total() {
    return this.offsets[this.offsets.length - 1] ?? 0;
  }

  clamp() {
    this.top = Math.max(0, Math.min(this.top, Math.max(0, this.total() - this.height)));
  }

  indexAt(y) {
    const at = this.top + y;
    let lo = 0;
    let hi = this.sizes.length - 1;
    if (hi < 0 || at < 0 || at >= this.total()) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  reveal(i, { center = false, margin = 0 } = {}) {
    this.pending = { i, center, margin };
  }

  apply({ i, center, margin }) {
    if (i < 0 || i >= this.sizes.length) return;
    const a = this.offsets[i];
    const b = this.offsets[i + 1];
    if (center) this.top = a - (this.height - (b - a)) / 2;
    else if (a - margin < this.top) this.top = a - margin;
    else if (b + margin > this.top + this.height) this.top = b + margin - this.height;
    this.clamp();
  }

  thumb(t, axis, pos, size, start) {
    const e = div()
      .id(`${this.id}-thumb${axis === "x" ? "-x" : ""}`)
      .absolute()
      .rounded(3)
      .bg(t.border)
      .hover((s) => s.bg(t.input ?? t.muted))
      .on_mouse_down("left", (ev, cx) => {
        this.dragging = start(ev);
        cx.stop_propagation();
      });
    return axis === "x" ? e.bottom(1).left(pos).h(BAR).w(size) : e.right(1).top(pos).w(BAR).h(size);
  }

  view(t, renderItem, { horizontal = this.horizontal } = {}) {
    if (this.pending && this.height > 0) {
      const p = this.pending;
      this.pending = null;
      this.apply(p);
    }
    const n = this.sizes.length;
    let start = Math.max(0, this.indexAt(0));
    let end = start;
    while (end < n && this.offsets[end] < this.top + this.height + 1) end++;
    if (!this.height) end = Math.min(n, 60);
    const items = [];
    for (let i = start; i < end; i++) items.push(renderItem(i));
    const total = this.total();
    const overY = total > this.height + 1 && this.height > 0;
    const thumbY = overY ? Math.max(24, (this.height * this.height) / total) : 0;
    const thumbTop = overY ? ((this.height - thumbY) * this.top) / Math.max(1, total - this.height) : 0;
    const rx = this.rangeX();
    const overX = horizontal && rx > this.vw + 1 && this.vw > 0;
    const thumbX = overX ? Math.max(24, (this.vw * this.vw) / rx) : 0;
    const thumbLeft = overX ? ((this.vw - thumbX) * this.left) / Math.max(1, rx - this.vw) : 0;

    return div()
      .id(this.id)
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_hidden()
      .on_size_change((size, cx) => {
        const height = unzoom(size.height);
        const width = unzoom(size.width);
        const changed = height !== this.height || width !== this.vw;
        if (!changed) return;
        this.height = height;
        this.vw = width;
        this.clamp();
        this.clampX();
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        const beforeTop = this.top;
        const beforeLeft = this.left;
        const dx = unzoom(e.delta.x ?? 0);
        const dy = unzoom(e.delta.y ?? 0);
        if (!horizontal) {
          this.top -= dy;
        } else if (e.modifiers?.shift && dx === 0) {
          this.left -= dy;
        } else if (Math.abs(dx) > Math.abs(dy)) {
          this.left -= dx;
        } else {
          this.top -= dy;
        }
        this.clamp();
        this.clampX();
        if (this.top !== beforeTop || this.left !== beforeLeft) cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.dragging) return;
        if (e.pressed_button !== "left") {
          this.dragging = null;
          return;
        }
        const d = this.dragging;
        if (d.axis === "x") {
          this.left = d.left + (unzoom(e.position.x - d.x) * (rx - this.vw)) / Math.max(1, this.vw - thumbX);
          this.clampX();
        } else {
          this.top = d.top + (unzoom(e.position.y - d.y) * (total - this.height)) / Math.max(1, this.height - thumbY);
          this.clamp();
        }
        cx.notify();
      })
      .on_window_mouse_up("left", () => {
        this.dragging = null;
      })
      .child(v_flex().absolute().left(0).right(0).top((this.offsets[start] ?? 0) - this.top).children(items))
      .when(overY, (e) => e.child(this.thumb(t, "y", thumbTop, thumbY, (ev) => ({ axis: "y", y: ev.position.y, top: this.top }))))
      .when(overX, (e) => e.child(this.thumb(t, "x", thumbLeft, thumbX, (ev) => ({ axis: "x", x: ev.position.x, left: this.left }))));
  }
}
