// Hover-only AI Coding Plan Quota floating popover card (Antigravity + ChatGPT Codex).
// Appears cleanly below the top-bar badge on hover; auto-hides when pointer leaves or window loses focus.
// Zero background polling timers while hidden.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, props, checking, closeOverlay } from "herdr";
import {
  quotaStore,
  isQuotaBusy,
  needsHoverRefresh,
  releaseOwnedQuotaRefresh,
  subscribeQuota,
  refreshAllQuotas,
  onQuotaCardHover,
  onQuotaCardClosed,
  onQuotaCardWatchdog,
  closeQuotaHoverImmediate,
  withAlpha,
  clampPct,
  formatPct,
  formatResetCountdown,
  formatClock,
  quotaColor,
} from "./quota-engine.js";

function formatNumber(n) {
  if (!Number.isFinite(n)) return "";
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export default class AiQuota extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.isHoverPopover = Boolean(this.given.hoverPopover);
    this.handle = cx.focus_handle();
    this.unsub = null;
    this.ownedReqId = 0;

    if (!checking()) {
      this.unsub = subscribeQuota(() => cx.notify());
      const st = quotaStore();
      if (needsHoverRefresh(st)) {
        refreshAllQuotas(false, cx, { owner: this });
      }
      if (this.isHoverPopover) {
        // Lightweight watchdog ONLY while hover card is visible (unmounts to 0 CPU when hidden)
        cx.timer.every(120, () => onQuotaCardWatchdog());
      }
    }
  }

  close() {
    this.unsub?.();
    this.unsub = null;
    if (!checking()) {
      if (this.ownedReqId) {
        releaseOwnedQuotaRefresh(this.ownedReqId);
        this.ownedReqId = 0;
      }
      if (this.isHoverPopover) {
        onQuotaCardClosed(this.given.overlay);
      }
    }
  }

  key(e, cx) {
    if (e.key === "escape" && this.given.overlay) {
      if (this.isHoverPopover) closeQuotaHoverImmediate();
      else closeOverlay(this.given.overlay);
      cx.stop_propagation();
    } else if (e.key === "r" && !e.modifiers?.control && !e.modifiers?.alt && !e.modifiers?.platform) {
      refreshAllQuotas(true, cx, { owner: this });
      cx.stop_propagation();
    }
  }

  progressBar(pct, t) {
    const p = clampPct(pct);
    const col = quotaColor(p, t);
    return div()
      .relative()
      .w_full()
      .h(6)
      .rounded_full()
      .overflow_hidden()
      .bg(withAlpha(t.border, "aa"))
      .when(p > 0, (el) => el.child(div().h_full().w(`${p}%`).rounded_full().bg(col)));
  }

  bucketRow(bucket, t, now) {
    const pct = bucket.remainingPct;
    const col = quotaColor(pct, t);
    const resetLabel = bucket.resetMs ? formatResetCountdown(bucket.resetMs, now) : bucket.resetText || "满额";
    return v_flex()
      .w_full()
      .gap(4)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .child(div().size(5.5).rounded_full().bg(col).flex_none())
              .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(bucket.label))
          )
          .child(
            h_flex()
              .items_center()
              .gap(7)
              .when(Boolean(resetLabel), (el) =>
                el.child(div().text_size(10.5).text_color(t.dim).child(resetLabel))
              )
              .child(
                div()
                  .min_w(36)
                  .text_size(12)
                  .font_semibold()
                  .text_color(col)
                  .child(pct !== null ? formatPct(pct) : "--")
              )
          )
      )
      .child(this.progressBar(pct ?? 0, t));
  }

  sectionCard(t, { id, iconEl, title, badgeText, badgeCol, bodyChildren, errorText }) {
    return v_flex()
      .id(id)
      .w_full()
      .p(10)
      .gap(8)
      .rounded(10)
      .bg(t.surface || t.background)
      .border_1()
      .border_color(withAlpha(t.border, "cc"))
      .child(
        h_flex()
          .w_full()
          .items_center()
          .gap(7)
          .child(
            h_flex()
              .size(20)
              .rounded(6)
              .items_center()
              .justify_center()
              .bg(withAlpha(t.raised || t.hover, "cc"))
              .flex_none()
              .child(iconEl)
          )
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
          .when(Boolean(badgeText), (el) =>
            el.child(
              div()
                .px(5)
                .py(0.5)
                .rounded(999)
                .bg(withAlpha(badgeCol || t.accent, "24"))
                .text_size(9.5)
                .font_semibold()
                .text_color(badgeCol || t.accent)
                .child(badgeText)
            )
          )
      )
      .children(bodyChildren)
      .when(Boolean(errorText), (el) =>
        el.child(
          div()
            .px(8)
            .py(5)
            .rounded(6)
            .bg(withAlpha(t.blocked || t.ansi1, "1c"))
            .border_1()
            .border_color(withAlpha(t.blocked || t.ansi1, "44"))
            .text_size(11)
            .text_color(t.blocked || t.ansi1)
            .child(errorText)
        )
      );
  }

  renderAntigravityCard(agy, t, now) {
    const body = [];
    if (!agy) {
      body.push(div().text_size(11.5).text_color(t.dim).child("正在读取…"));
    } else if (agy.groups?.length) {
      for (let i = 0; i < agy.groups.length; i++) {
        const g = agy.groups[i];
        body.push(
          v_flex()
            .w_full()
            .gap(6)
            .when(i > 0, (el) => el.pt(6).border_t(1).border_color(withAlpha(t.border, "88")))
            .child(
              h_flex()
                .items_center()
                .gap(5)
                .when(g.kind === "gemini", (el) =>
                  el.child(svg("icons/gemini.svg").size(11.5).text_color(t.accent).flex_none())
                )
                .when(g.kind === "claude", (el) =>
                  el.child(image("icons/claude.svg").size(11.5).flex_none())
                )
                .child(div().text_size(11).font_semibold().text_color(t.muted).child(g.shortName))
            )
            .children(g.buckets.map((b) => this.bucketRow(b, t, now)))
        );
      }
    }

    return this.sectionCard(t, {
      id: "quota-card-agy",
      iconEl: image("icons/antigravity.svg").size(13.5).flex_none(),
      title: "Antigravity",
      badgeText: null,
      badgeCol: t.accent,
      bodyChildren: body,
      errorText: agy?.error || null,
    });
  }

  renderCodexCard(codex, t, now) {
    const body = [];
    if (!codex) {
      body.push(div().text_size(11.5).text_color(t.dim).child("正在读取…"));
    } else if (codex.windows?.length) {
      for (const w of codex.windows) {
        body.push(this.bucketRow(w, t, now));
      }
      if (codex.credits) {
        const crTxt = codex.credits.unlimited
          ? "Credits: 无限制"
          : codex.credits.balance !== null
            ? `Credits: ${formatNumber(codex.credits.balance)}`
            : null;
        if (crTxt) {
          body.push(
            h_flex()
              .pt(5)
              .border_t(1)
              .border_color(withAlpha(t.border, "88"))
              .items_center()
              .justify_between()
              .child(div().text_size(11).text_color(t.muted).child(crTxt))
          );
        }
      }
    }

    return this.sectionCard(t, {
      id: "quota-card-codex",
      iconEl: image("icons/codex.svg").size(13.5).flex_none(),
      title: "ChatGPT Codex",
      badgeText: codex?.planType || null,
      badgeCol: t.done || t.ansi2,
      bodyChildren: body,
      errorText: codex?.error || null,
    });
  }

  render() {
    const t = theme();
    const now = Date.now();
    const st = checking()
      ? {
          busy: false,
          updatedAt: now,
          agy: {
            ok: true,
            source: "本机",
            groups: [
              {
                name: "Gemini Models",
                shortName: "Gemini",
                kind: "gemini",
                description: "Gemini 4 Neon, Carbon, Hydrogen",
                buckets: [
                  { id: "g5", window: "5h", label: "5h 窗口", remainingPct: 97, resetMs: now + 9000000, resetText: "" },
                  { id: "gw", window: "weekly", label: "周额度", remainingPct: 67, resetMs: now + 410000000, resetText: "" },
                ],
              },
            ],
          },
          codex: {
            ok: true,
            source: "cpu_dev_env",
            planType: "PRO",
            allowed: true,
            windows: [{ window: "weekly", label: "周额度", remainingPct: 98, resetMs: now + 590000000, resetText: "" }],
            credits: { unlimited: false, balance: 62500 },
          },
        }
      : quotaStore();

    const busy = checking() ? false : isQuotaBusy(st);
    const stop = (_e, cx) => cx.stop_propagation();

    return v_flex()
      .id("ai-quota-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .w_full()
      .when(!this.isHoverPopover, (el) => el.h_full())
      .when(this.isHoverPopover, (el) =>
        el
          .rounded(12)
          .overflow_hidden()
          .border_1()
          .border_color(withAlpha(t.accent, "44"))
          .shadow_lg()
          .on_hover((over, cx) => onQuotaCardHover(over, cx))
          .on_mouse_down("left", stop)
          .on_mouse_down_out(() => closeQuotaHoverImmediate())
      )
      .bg(t.popover || t.chrome)
      .text_color(t.foreground)
      // Compact header
      .child(
        h_flex()
          .h(36)
          .px(12)
          .gap(8)
          .flex_none()
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(svg("mods/sheet-tabs-plus/quota.svg").size(13.5).text_color(t.accent).flex_none())
              .child(div().text_size(12.5).font_semibold().child("AI 订阅额度"))
              .child(
                div()
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child(busy ? (st.updatedAt ? `${formatClock(st.updatedAt)} · 更新中…` : "刷新中…") : formatClock(st.updatedAt))
              )
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(
                h_flex()
                  .id("ai-quota-refresh")
                  .h(22)
                  .px(7)
                  .rounded(5)
                  .items_center()
                  .bg(t.raised || t.hover)
                  .text_size(10.5)
                  .text_color(busy ? t.dim : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => refreshAllQuotas(true, cx, { owner: this }))
                  .child(busy ? "刷新中" : "刷新")
              )
              .when(!this.isHoverPopover && Boolean(this.given.overlay), (el) =>
                el.child(
                  h_flex()
                    .id("ai-quota-close")
                    .size(22)
                    .rounded(5)
                    .items_center()
                    .justify_center()
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click(() => closeOverlay(this.given.overlay))
                    .child("×")
                )
              )
          )
      )
      // Cards body (auto-heights cleanly in hover popover mode, scrollable if standalone)
      .child(
        v_flex()
          .id("ai-quota-body")
          .w_full()
          .p(10)
          .gap(9)
          .when(!this.isHoverPopover, (el) => el.flex_1().min_h(0).overflow_y_scrollbar().mode("hover"))
          .child(this.renderAntigravityCard(st.agy, t, now))
          .child(this.renderCodexCard(st.codex, t, now))
      );
  }
}
