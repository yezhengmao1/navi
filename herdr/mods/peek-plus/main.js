// Floating preview header for Swarm workers & sub-agents (`openOverlay` layout).
// Uses a clear "−" minimize/collapse button instead of "✕" so hiding the preview
// never feels like killing a live background agent.
// Props: { terminal, overlay }.

import { View, div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, spaces, run, theme, props, closeOverlay } from "herdr";

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function formatName(k, fallback) {
  const raw = String(k?.name || k?.template || k?.program?.name || fallback || "").trim();
  const sw = /^sw-[0-9a-f]+-(.+)$/i.exec(raw);
  if (sw) return { label: `@${sw[1]}`, raw, isSwarm: true };
  return { label: raw, raw, isSwarm: false };
}

const STATUS_META = {
  working: { text: "运行中", token: "working" },
  blocked: { text: "待确认", token: "blocked" },
  done: { text: "已完成", token: "done" },
  idle: { text: "空闲", token: "idle" },
  error: { text: "异常", token: "blocked" },
};

export default class PeekPlus extends View {
  term() {
    return terminals().find((t) => t.address === props()?.terminal);
  }

  status() {
    const addr = props()?.terminal;
    return agents().find((a) => a.address === addr)?.status ?? this.term()?.status ?? null;
  }

  // A pane stays on its terminal's machine (terminal.keep refuses another one's space).
  keepSpace(terminal, parent) {
    const machine = terminal?.includes("/") ? terminal.split("/")[0] : null;
    const all = spaces();
    const shown = all.find((s) => s.active) ?? all[0];
    if ((shown?.machine ?? null) === machine) return shown;
    const there = all.filter((s) => (s.machine ?? null) === machine);
    if (there.length < 2) return there[0];
    const allPanes = panes();
    const allTerminals = terminals();
    const seen = new Set();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const tab = allPanes.find((p) => p.terminal === parent)?.tab;
      const space = there.find((s) => s.tabs.some((c) => c.id === tab));
      if (space) return space;
      parent = allTerminals.find((t) => t.address === parent)?.parent;
    }
    return there[0];
  }

  actionBtn(t, id, tip, onClick, childEl) {
    return h_flex()
      .id(id)
      .h(24)
      .px(8)
      .gap(4)
      .rounded(6)
      .flex_none()
      .items_center()
      .justify_center()
      .text_color(t.muted)
      .cursor_pointer()
      .tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(childEl);
  }

  render() {
    const t = theme();
    const { terminal, overlay } = props() ?? {};
    const k = this.term();
    const st = this.status();
    const meta = st ? STATUS_META[st] ?? { text: st, token: "dim" } : null;
    const stCol = meta ? t[meta.token] ?? t.dim : t.dim;
    const pic = icon(k?.program, 14, t.foreground);
    const parent = k?.parent ? terminals().find((p) => p.address === k.parent) : null;
    const home = panes().some((p) => p.terminal === terminal);
    const space = home ? null : this.keepSpace(terminal, k?.parent);
    const { label, raw, isSwarm } = formatName(k, terminal);

    return h_flex()
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .bg(t.chrome || t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(12)
      // Static crisp status dot (zero spinner GPU cost)
      .child(
        h_flex()
          .size(12)
          .flex_none()
          .items_center()
          .justify_center()
          .when(st === "working" || st === "blocked", (el) =>
            el
              .rounded_full()
              .bg(withAlpha(stCol, "30"))
              .child(div().size(6).rounded_full().bg(stCol))
          )
          .when(st === "done", (el) => el.child(div().size(6.5).rounded_full().bg(stCol)))
          .when(st !== "working" && st !== "blocked" && st !== "done", (el) =>
            el.child(div().size(6).rounded_full().border(1.5).border_color(withAlpha(stCol, "99")))
          )
      )
      .when(Boolean(pic), (el) => el.child(pic))
      .child(
        div()
          .truncate()
          .font_semibold()
          .text_color(t.foreground)
          .tooltip(isSwarm ? `${label} (${raw} · ${terminal})` : raw)
          .child(label)
      )
      .when(Boolean(meta), (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .py(1)
            .rounded(999)
            .bg(withAlpha(stCol, "22"))
            .text_size(10.5)
            .font_medium()
            .text_color(stCol)
            .child(meta.text)
        )
      )
      .when(Boolean(parent), (el) =>
        el.child(
          div()
            .truncate()
            .text_size(11.5)
            .text_color(t.dim)
            .child(`来自 ${parent.name || parent.address}`)
        )
      )
      .child(div().flex_1())
      .when(home || Boolean(space), (el) =>
        el.child(
          this.actionBtn(
            t,
            "peek-keep",
            home ? "跳转到所在标签页" : "固定为独立标签页",
            () => {
              if (space && !space.active) run("space.select", { id: space.id });
              run(home ? "pane.focus" : "terminal.keep", { terminal });
              closeOverlay(overlay);
            },
            div().text_size(11.5).child(home ? "↗ 跳转" : "↗ 固定为标签")
          )
        )
      )
      // Minimize / collapse button ("−" instead of "✕") — hides preview while agent keeps running
      .child(
        h_flex()
          .id("peek-minimize")
          .h(24)
          .px(8)
          .gap(4)
          .rounded(6)
          .flex_none()
          .items_center()
          .justify_center()
          .bg(withAlpha(t.raised || t.hover, "90"))
          .text_color(t.muted)
          .cursor_pointer()
          .tooltip("收起预览窗口（Agent 继续在后台运行）")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => closeOverlay(overlay))
          .child(svg("mods/workspace-chrome/minus.svg").size(13).flex_none())
          .child(div().text_size(11).child("收起"))
      );
  }
}
