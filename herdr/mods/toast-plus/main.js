// Top-center Apple / HarmonyOS-inspired Dynamic Island notification capsule.
// Registered via layout root `"toast": "toast-plus"`.
// Intercepts Herdr's native notifications (agent blocked/done, errors, and any mod's notify())
// and floats sleek obsidian full-rounded capsules centered below the top tab bar.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, openOverlay, run, theme, checking } from "herdr";

const MAX_STACK = 3;
const CONTAINER_WIDTH = 448;

const islandState = (globalThis[Symbol.for("herdr.dynamicIsland.v3")] ??= {
  items: [],
  seq: 0,
  overlayId: null,
  dirty: false,
});

function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function firstLine(s) {
  return typeof s === "string" ? s.split("\n", 1)[0].trim() : "";
}

function visualUnits(str) {
  let u = 0;
  for (const ch of String(str ?? "")) {
    u += ch.charCodeAt(0) > 0x2e7f ? 1.85 : 1.0;
  }
  return u;
}

function classifyToast(p) {
  const title = String(p.title ?? "");
  const body = String(p.body ?? "");
  const hay = `${title} ${body}`;
  const lvl = p.level || "info";

  if (/needs you|needs input|等待确认|需要确认|blocked/i.test(hay)) {
    return { token: "blocked", fallbackColor: "#fb7185", tag: "待确认", actionLabel: "处理", glyph: "!", ttl: 7500 };
  }
  if (lvl === "error") {
    return { token: "blocked", fallbackColor: "#f87171", tag: "异常", actionLabel: "查看", glyph: "!", ttl: 7000 };
  }
  if (lvl === "success" || /finished|done|已完成|完成/i.test(hay)) {
    return { token: "done", fallbackColor: "#34d399", tag: "已完成", actionLabel: "查看", glyph: "✓", ttl: 5200 };
  }
  if (lvl === "warning") {
    return { token: "working", fallbackColor: "#fbbf24", tag: "提醒", actionLabel: "查看", glyph: "!", ttl: 5000 };
  }
  return { token: "accent", fallbackColor: "#60a5fa", tag: "", actionLabel: "前往", glyph: "●", ttl: 4200 };
}

function enqueueIslandNotification(p) {
  const now = Date.now();
  const title = String(p.title ?? "").trim();
  const body = String(p.body ?? "").trim();
  const meta = classifyToast(p);
  const ttl = typeof p.timeout === "number" && p.timeout > 0 ? Math.max(1800, p.timeout) : meta.ttl;

  // Dedupe rapid duplicate notifications within 1.5s
  const dup = islandState.items.find(
    (it) => it.title === title && it.body === body && now - it.createdAt < 1500
  );
  let activeItem = dup;
  if (dup) {
    dup.expiresAt = now + ttl;
    islandState.dirty = true;
  } else {
    islandState.seq += 1;
    activeItem = {
      id: islandState.seq,
      title,
      body,
      level: p.level || "info",
      icon: p.icon || null,
      action: p.action || null,
      token: meta.token,
      fallbackColor: meta.fallbackColor,
      tag: meta.tag,
      actionLabel: meta.actionLabel,
      glyph: meta.glyph,
      createdAt: now,
      expiresAt: now + ttl,
      copied: false,
    };
    islandState.items.unshift(activeItem);
    if (islandState.items.length > MAX_STACK) {
      islandState.items.length = MAX_STACK;
    }
    islandState.dirty = true;
  }

  // Forward every Dynamic Island notification to the desktop pet (reaction + speech bubble)
  try {
    globalThis[Symbol.for("herdr.naviPet.onToast.v1")]?.({
      id: activeItem.id,
      title: activeItem.title,
      body: activeItem.body,
      level: activeItem.level,
      token: activeItem.token,
      fallbackColor: activeItem.fallbackColor,
      tag: activeItem.tag,
      action: activeItem.action,
      actionLabel: activeItem.actionLabel,
      ttl,
    });
  } catch {}

  if (!islandState.overlayId) {
    const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1440;
    const width = Math.min(CONTAINER_WIDTH, Math.max(320, winW - 40));
    const x = Math.max(16, Math.round((winW - width) / 2));
    islandState.overlayId = openOverlay({
      mod: "toast-plus",
      kind: "window",
      frame: "none",
      at: { x, y: 52 },
      width,
      props: { island: true, width },
    });
  }
}

export default class ToastPlus extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.isIsland = Boolean(p.island);
    this.hovered = false;
    this.containerWidth = p.width || CONTAINER_WIDTH;
    this.popScale = 1;
    this.popTimer = null;

    if (checking()) {
      this.isIsland = true;
      return;
    }

    // Native toast host entry: forward to top-center Dynamic Island and dismiss host box immediately.
    if (!this.isIsland) {
      enqueueIslandNotification(p);
      if (p.overlay) {
        try { closeOverlay(p.overlay); } catch {}
        cx.timer.after(0, () => {
          try { closeOverlay(p.overlay); } catch {}
        });
      }
      return;
    }

    // Subtle Apple/HarmonyOS capsule spring-out animation on first appearance (~120ms, then 0 CPU).
    this.animatePop(cx);

    // Lifecycle timer (runs ONLY while notifications are visible; closes overlay to 0 CPU once empty).
    cx.timer.every(200, (cx) => {
      const now = Date.now();
      let changed = islandState.dirty;
      if (islandState.dirty) {
        islandState.dirty = false;
        this.animatePop(cx);
      }

      if (this.hovered) {
        for (const it of islandState.items) {
          it.expiresAt += 200;
        }
      } else {
        const before = islandState.items.length;
        islandState.items = islandState.items.filter((it) => it.expiresAt > now);
        if (islandState.items.length !== before) changed = true;
      }

      if (islandState.items.length === 0) {
        const oid = props()?.overlay || islandState.overlayId;
        islandState.overlayId = null;
        if (oid) {
          try { closeOverlay(oid); } catch {}
        }
        return;
      }

      if (changed) cx.notify();
    });
  }

  animatePop(cx) {
    this.popTimer?.cancel();
    this.popScale = 0.78;
    const startAt = Date.now();
    const duration = 120;
    const step = (cx) => {
      const t = Math.min(1, (Date.now() - startAt) / duration);
      // Smooth cubic ease-out expansion from compact pill to target width
      this.popScale = 0.78 + 0.22 * (1 - Math.pow(1 - t, 3));
      cx.notify();
      if (t < 1) {
        this.popTimer = cx.timer.after(16, step);
      } else {
        this.popScale = 1;
        this.popTimer = null;
      }
    };
    this.popTimer = cx.timer.after(8, step);
  }

  close() {
    this.popTimer?.cancel();
    this.popTimer = null;
    if (this.isIsland) {
      const oid = props()?.overlay;
      if (oid && islandState.overlayId === oid) {
        islandState.overlayId = null;
      }
    }
  }

  dismissItem(id, cx) {
    islandState.items = islandState.items.filter((it) => it.id !== id);
    if (islandState.items.length === 0) {
      const oid = props()?.overlay || islandState.overlayId;
      islandState.overlayId = null;
      if (oid) {
        try { closeOverlay(oid); } catch {}
      }
      return;
    }
    cx.notify();
  }

  computeCapsuleWidth(titleText, bodyText, showTag, tagText, hasAction, isLogin) {
    const hasBody = Boolean(bodyText || isLogin);
    const titlePx = visualUnits(titleText) * 7.4 + (showTag ? visualUnits(tagText) * 6.4 + 24 : 0);
    const bodyPx = isLogin ? 220 : visualUnits(bodyText) * 6.6;
    const textPx = Math.max(titlePx, bodyPx);
    // Left pad + circular orb + gap + action pill + close orb + right pad
    const chromePx = (hasBody ? 12 : 8) + (hasBody ? 32 : 26) + 10 + (hasAction ? 64 : 0) + 26 + 14;
    const minW = hasBody ? 268 : 148;
    const maxW = Math.min(436, this.containerWidth - 8);
    const target = Math.max(minW, Math.min(maxW, Math.ceil(textPx + chromePx)));
    return Math.round(target * (this.popScale ?? 1));
  }

  renderCapsule(item, t) {
    const accentCol = t[item.token] ?? item.fallbackColor ?? t.accent;
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(item.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const titleText = login ? `${login[1]} needs login` : item.title || "通知";
    const bodyText = login ? "" : firstLine(item.body);
    const hasBody = Boolean(login || bodyText);
    const hasAction = Boolean(item.action?.name);
    const showTag = Boolean(item.tag) && item.tag !== titleText;

    const capsuleW = this.computeCapsuleWidth(titleText, bodyText, showTag, item.tag, hasAction, Boolean(login));
    // Apple Dynamic Island & HarmonyOS Live Window geometry:
    // True full stadium capsule for both 1-line (h 40, r 999) and 2-line (h 56, r 28).
    const radius = hasBody ? 28 : 999;
    const orbSize = hasBody ? 32 : 26;

    // Signature solid OLED-black Dynamic Island capsule (zero pane-divider bleed-through)
    const islandBg = "#07090e";
    const islandHoverBg = "#10141f";
    const rimBorder = "#ffffff20";
    const rimHoverBorder = withAlpha(accentCol, "77");

    return h_flex()
      .id(`island-toast-${item.id}`)
      .w(capsuleW)
      .min_h(hasBody ? 56 : 40)
      .flex_none()
      .pl(hasBody ? 11 : 7)
      .pr(hasBody ? 12 : 9)
      .py(hasBody ? 9 : 6)
      .gap(10)
      .items_center()
      .rounded(radius)
      .overflow_hidden()
      .bg(islandBg)
      .border_1()
      .border_color(rimBorder)
      .shadow_lg()
      .cursor_pointer()
      .hover((s) => s.bg(islandHoverBg).border_color(rimHoverBorder))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (hasAction) run(item.action.name, item.action.args ?? {});
        this.dismissItem(item.id, cx);
      })
      // Left circular glowing orb (signature Apple / HarmonyOS Live Window badge)
      .child(
        h_flex()
          .relative()
          .size(orbSize)
          .flex_none()
          .rounded(999)
          .items_center()
          .justify_center()
          .bg(withAlpha(accentCol, "2b"))
          .border_1()
          .border_color(withAlpha(accentCol, "44"))
          .when(Boolean(item.icon), (el) =>
            el
              .child(image(item.icon).size(hasBody ? 17 : 15).rounded(999).flex_none())
              .child(
                div()
                  .absolute()
                  .right(0)
                  .bottom(0)
                  .size(8)
                  .rounded(999)
                  .bg(accentCol)
                  .border_1()
                  .border_color(islandBg)
              )
          )
          .when(!item.icon, (el) =>
            el.child(
              div()
                .text_size(hasBody ? 13 : 11.5)
                .font_bold()
                .text_color(accentCol)
                .child(item.glyph)
            )
          )
      )
      // Center title + optional subtitle
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(hasBody ? 2 : 0)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(12.5)
                  .font_semibold()
                  .text_color("#f5f7fc")
                  .child(titleText)
              )
              .when(showTag, (el) =>
                el.child(
                  h_flex()
                    .flex_none()
                    .items_center()
                    .gap(4)
                    .px(7)
                    .py(1.5)
                    .rounded(999)
                    .bg(withAlpha(accentCol, "24"))
                    .child(div().size(5).rounded(999).bg(accentCol))
                    .child(
                      div()
                        .text_size(10)
                        .font_semibold()
                        .text_color(accentCol)
                        .child(item.tag)
                    )
                )
              )
          )
          .when(!login && Boolean(bodyText), (el) =>
            el.child(
              div()
                .truncate()
                .text_size(11.5)
                .text_color("#99a3ba")
                .child(bodyText)
            )
          )
          .when(Boolean(login), (el) =>
            el.child(
              h_flex()
                .gap(8)
                .items_center()
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .tooltip(command)
                    .text_size(11.5)
                    .text_color("#99a3ba")
                    .child(command)
                )
                .child(
                  div()
                    .id(`island-login-copy-${item.id}`)
                    .flex_none()
                    .px(8)
                    .py(2)
                    .rounded(999)
                    .bg("#ffffff1a")
                    .text_size(11)
                    .font_semibold()
                    .text_color("#f5f7fc")
                    .cursor_pointer()
                    .hover((s) => s.bg("#ffffff2e"))
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      cx.write_to_clipboard(command);
                      item.copied = true;
                      cx.notify();
                    })
                    .child(item.copied ? "已复制" : "复制")
                )
            )
          )
      )
      // Right pill action button (Apple / HarmonyOS style)
      .when(hasAction, (el) =>
        el.child(
          div()
            .flex_none()
            .px(10)
            .py(4)
            .rounded(999)
            .bg(withAlpha(accentCol, "2e"))
            .text_size(11)
            .font_semibold()
            .text_color(accentCol)
            .child(item.actionLabel || "查看")
        )
      )
      // Minimal circular dismiss orb
      .child(
        h_flex()
          .id(`island-close-${item.id}`)
          .size(22)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(999)
          .text_size(12.5)
          .text_color("#7a8499")
          .hover((s) => s.bg("#ffffff1c").text_color("#f5f7fc"))
          .tooltip("关闭")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.dismissItem(item.id, cx);
          })
          .child("×")
      );
  }

  render() {
    if (!this.isIsland) return div().size(0);
    const t = theme();
    const list = checking()
      ? [
          {
            id: 0,
            title: "评测 · PT-测试",
            body: "任务已完成，点击前往查看结果",
            token: "done",
            fallbackColor: "#34d399",
            tag: "已完成",
            actionLabel: "查看",
            glyph: "✓",
            icon: null,
            action: { name: "tab.next" },
            copied: false,
          },
        ]
      : islandState.items;

    return v_flex()
      .id("dynamic-island-stack")
      .w_full()
      .items_center()
      .gap(8)
      .on_hover((over) => {
        this.hovered = Boolean(over);
      })
      .children(list.map((it) => this.renderCapsule(it, t)));
  }
}
