// Floating Chibi Q&A Desktop Pet for Herdr (frameless, draggable, animated WebP + native GPUI float).
// Dual backend: fast remote Pi (via hc/exec) with automatic local agy CLI fallback.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle, Scrollbar, TextView } from "gpui-base";
import { theme, props, checking, closeOverlay, run, window, settings } from "herdr";
import {
  petStore,
  subscribePet,
  notifyPet,
  setPetOverlayId,
  getPetOverlayId,
  setPetPos,
  setChatOverlayId,
  getChatOverlayId,
  closeChatOverlay,
  setBubbleOverlayId,
  getBubbleOverlayId,
  closeBubbleOverlay,
  toggleChatOverlayAt,
  withAlpha,
  getBackendPref,
  setBackendPref,
  getUseContextPref,
  setUseContextPref,
  clearHistory,
  pickConnectedRemote,
  cancelPetAsk,
  runPetAsk,
  PET_SPRITE_W,
  PET_SPRITE_H,
  isDockedToInput,
  resetDockOffsets,
  repositionPetOverlay,
  openDockedPet,
  recordManualDrop,
  setPetVisiblePref,
} from "./pet-engine.js";
import {
  ACTIONS,
  MOOD_GROUPS,
  moodState,
  getMoodLock,
  setMoodLock,
  resolveCurrentMood,
} from "./mood-engine.js";

const QUICK_PROMPTS = [
  { id: "qp-err", label: "解释报错", text: "帮我分析一下这个报错的原因和最短修复方案：" },
  { id: "qp-cmd", label: "写条命令", text: "给我一条安全简洁的 Linux 命令，用于" },
  { id: "qp-ctx", label: "看当前状态", text: "结合当前工作台上下文，简述我现在各个 Agent 的状态，并告诉我最该优先处理哪件事。" },
  { id: "qp-chat", label: "随便聊聊", text: "夸我一句，顺便提醒我注意休息。" },
];

export default class NaviPet extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.isChat = this.given.part === "chat";
    this.isBubble = this.given.part === "bubble";
    this.handle = cx.focus_handle();
    this.unsub = null;
    this.downPos = null;
    this.bubbleTimer = null;
    this.bubbleHovered = false;

    if (this.isChat) {
      this.scroll = ScrollHandle.new();
      this.moodScroll = ScrollHandle.new();
      this.typing = false;
      this.copiedId = null;
      this.showMoodPicker = false;
      this.input = InputState.new({ placeholder: "问点什么… (Enter 发送)" });
      this.input.on("submit", (_e, cx) => this.submitQuestion(cx));
      this.input.on("focus", (_e, cx) => {
        this.typing = true;
        cx.notify();
      });
      this.input.on("blur", (_e, cx) => {
        this.typing = false;
        cx.notify();
      });
    }

    if (!checking()) {
      this.unsub = subscribePet(() => cx.notify());
      if (this.isChat) {
        if (this.given.overlay) setChatOverlayId(this.given.overlay);
        closeBubbleOverlay();
        cx.timer.after(40, () => {
          this.input?.focus?.();
          this.scrollToBottom();
        });
      } else if (this.isBubble) {
        if (this.given.overlay) setBubbleOverlayId(this.given.overlay);
        // Auto-dismiss timer (runs ONLY while a speech bubble is visible -> 0 CPU once closed)
        cx.timer.every(250, () => {
          const b = petStore().bubble;
          if (!b) {
            closeBubbleOverlay();
            return;
          }
          if (this.bubbleHovered) {
            b.expiresAt += 250;
            return;
          }
          if (Date.now() >= b.expiresAt) {
            closeBubbleOverlay();
          }
        });
      } else {
        // Handle hotkey `mod.open:navi-pet` (Alt+Shift+N) which opens without `placed: true`:
        // if already open -> toggle off; otherwise open at saved free position or docked onto input box!
        if (!this.given.placed && !this.given.docked) {
          const existing = getPetOverlayId();
          if (existing && existing !== this.given.overlay) {
            setPetVisiblePref(false);
            closeChatOverlay();
            closeBubbleOverlay();
            try { closeOverlay(existing); } catch {}
            if (this.given.overlay) {
              try { closeOverlay(this.given.overlay); } catch {}
            }
            return;
          }
          if (this.given.overlay) setPetOverlayId(this.given.overlay);
          setPetVisiblePref(true);
          cx.timer.after(16, () => openDockedPet(false));
        } else {
          if (this.given.overlay) setPetOverlayId(this.given.overlay);
          if (typeof this.given.x === "number" && typeof this.given.y === "number") {
            this.spawnPos = { x: this.given.x, y: this.given.y };
            setPetPos(this.given.x, this.given.y);
          }
        }
        // Low-frequency organic mood drift check (every 15s, skipped when hidden -> ~0% CPU).
        // NO auto-reposition timer here so dragging the character anywhere is 100% free & smooth!
        cx.timer.every(15000, () => {
          if (window()?.visible === false) return;
          const st = petStore();
          const before = moodState().currentAction;
          const after = resolveCurrentMood(st.busy, Date.now(), true).action.id;
          if (after !== before) notifyPet();
        });
      }
    }
  }

  close() {
    this.unsub?.();
    this.unsub = null;
    this.bubbleTimer?.cancel?.();
    this.bubbleTimer = null;
    this.input?.release?.();
    this.input = null;
    if (!checking()) {
      if (this.isChat) {
        if (this.given.overlay && getChatOverlayId() === this.given.overlay) {
          setChatOverlayId(null);
        }
      } else if (this.isBubble) {
        if (this.given.overlay && getBubbleOverlayId() === this.given.overlay) {
          setBubbleOverlayId(null);
        }
      } else {
        // Only clear global overlay id & close chat/bubble if WE are still the active pet overlay
        // (avoids tearing down chat/bubble when seamlessly repositioning the docked pet!)
        if (this.given.overlay && getPetOverlayId() === this.given.overlay) {
          setPetOverlayId(null);
          closeChatOverlay();
          closeBubbleOverlay();
        }
      }
    }
  }

  scrollToBottom() {
    if (!this.scroll) return;
    const n = petStore().messages.length;
    if (n > 0) {
      try { this.scroll.scroll_to_item(n - 1); } catch {}
    }
  }

  submitQuestion(cx, overrideText = null) {
    const st = petStore();
    if (st.busy) return;
    const raw = overrideText !== null ? overrideText : (this.input?.value?.() || "");
    const q = raw.trim();
    if (!q) return;
    if (overrideText === null) this.input?.set_value?.("");
    cx.notify();
    cx.timer.after(20, () => this.scrollToBottom());
    cx.spawn(async (cx) => {
      await runPetAsk(q);
      cx.notify();
      cx.timer.after(30, () => this.scrollToBottom());
    });
  }

  cycleBackend(cx) {
    const order = ["auto", "pi", "agy"];
    const cur = getBackendPref();
    const next = order[(order.indexOf(cur) + 1) % order.length];
    setBackendPref(next);
    cx.notify();
  }

  toggleContext(cx) {
    setUseContextPref(!getUseContextPref());
    cx.notify();
  }

  renderChip(id, label, active, onClick, t, tip = null) {
    const stop = (_e, cx) => cx.stop_propagation();
    return h_flex()
      .id(id)
      .h(20)
      .px(6)
      .rounded(5)
      .items_center()
      .justify_center()
      .text_size(10)
      .cursor_pointer()
      .on_mouse_down("left", stop)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .when(active, (el) => el.bg(withAlpha(t.accent, "2c")).text_color(t.accent).font_semibold())
      .when(!active, (el) =>
        el
          .bg(withAlpha(t.raised || t.hover, "99"))
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
      )
      .on_click(onClick)
      .child(label);
  }

  renderSpeechBubble(b, t) {
    const stop = (_e, cx) => cx.stop_propagation();
    const accentCol = t[b.token] || b.fallbackColor || t.accent;
    const hasAction = Boolean(b.action?.name);
    const detail = [b.title, b.body].filter(Boolean).join(" · ");
    const showTopTail = (b.side ?? this.given?.side) === "top";
    const tailX = typeof b.tailX === "number" ? b.tailX : (typeof this.given?.tailX === "number" ? this.given.tailX : 210);

    return v_flex()
      .id(`navi-pet-bubble-wrap-${b.id}`)
      .w(276)
      .h(78)
      .justify_end()
      .on_hover((over) => {
        this.bubbleHovered = Boolean(over);
      })
      .child(
        v_flex()
          .id(`navi-pet-bubble-${b.id}`)
          .w_full()
          .px(11)
          .py(8)
          .gap(4)
          .rounded(12)
          .bg(withAlpha(t.popover || t.chrome || "#121728", "f8"))
          .border_1()
          .border_color(withAlpha(accentCol, "77"))
          .shadow_lg()
          .cursor_pointer()
          .hover((s) => s.border_color(withAlpha(accentCol, "bb")))
          .on_mouse_down("left", stop)
          .on_click(() => {
            if (hasAction) run(b.action.name, b.action.args ?? {});
            closeBubbleOverlay();
          })
          // Top row: glowing status dot + badge + voice line + close
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(6)
              .child(
                h_flex()
                  .items_center()
                  .gap(5)
                  .flex_1()
                  .min_w(0)
                  .child(div().size(6).rounded_full().flex_none().bg(accentCol))
                  .child(
                    div()
                      .px(5)
                      .py(1)
                      .rounded(999)
                      .flex_none()
                      .bg(withAlpha(accentCol, "26"))
                      .text_size(9.5)
                      .font_semibold()
                      .text_color(accentCol)
                      .child(b.badge || "通知")
                  )
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(11.5)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(b.lead || "有新通知哦")
                  )
              )
              .child(
                div()
                  .id("navi-pet-bubble-close")
                  .px(4)
                  .rounded(4)
                  .text_size(11.5)
                  .text_color(t.dim)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    closeBubbleOverlay();
                  })
                  .child("×")
              )
          )
          // Bottom row: actual Dynamic Island notification summary + clickable jump pill
          .when(Boolean(detail) || hasAction, (el) =>
            el.child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(6)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .text_color(t.muted)
                    .child(detail || "点击查看详情")
                )
                .when(hasAction, (bEl) =>
                  bEl.child(
                    div()
                      .flex_none()
                      .px(7)
                      .py(2)
                      .rounded(999)
                      .bg(withAlpha(accentCol, "2b"))
                      .text_size(10)
                      .font_semibold()
                      .text_color(accentCol)
                      .child(`${b.actionLabel || "查看"} →`)
                  )
                )
            )
          )
      )
      // Comic speech-bubble pointer dots leading straight down to the top of her head
      .when(showTopTail, (el) =>
        el.child(
          v_flex()
            .w_full()
            .h(12)
            .pt(2)
            .gap(2)
            .child(
              div()
                .ml(tailX)
                .size(6)
                .rounded_full()
                .bg(withAlpha(t.popover || t.chrome || "#121728", "f8"))
                .border_1()
                .border_color(withAlpha(accentCol, "88"))
            )
            .child(
              div()
                .ml(tailX + 3)
                .size(4)
                .rounded_full()
                .bg(withAlpha(accentCol, "aa"))
            )
        )
      );
  }

  renderPetFigure(moodInfo, t) {
    const sprite = moodInfo.spritePath;
    const w = PET_SPRITE_W;
    const h = PET_SPRITE_H;
    const isReactive = moodInfo.group.id === "reactive";
    const glowCol = isReactive ? (t.blocked || t.ansi1) : t.accent;

    return v_flex()
      .id("navi-pet-figure-wrap")
      .items_center()
      // Draggable character area: DO NOT stop mouse_down so Herdr drags the floating window smoothly!
      .child(
        div()
          .id("navi-pet-sprite-box")
          .relative()
          .w(w)
          .h(h)
          .cursor_pointer()
          .on_mouse_down("left", (e) => {
            this.downPos = e?.position ? { x: e.position.x, y: e.position.y } : null;
            if (e?.bounds) {
              const z = settings()?.zoom || 1;
              setPetPos(e.bounds.x / z - 2, e.bounds.y / z - 2);
            }
          })
          .on_mouse_move((e) => {
            if (e?.bounds) {
              const z = settings()?.zoom || 1;
              const nx = Math.round(e.bounds.x / z - 2);
              const ny = Math.round(e.bounds.y / z - 2);
              setPetPos(nx, ny);
              // If native window drag moved her away from spawnPos, automatically unlock free position!
              if (this.spawnPos && (Math.abs(nx - this.spawnPos.x) >= 6 || Math.abs(ny - this.spawnPos.y) >= 6)) {
                this.spawnPos = { x: nx, y: ny };
                recordManualDrop(nx, ny);
              }
            }
          })
          .on_window_mouse_up("left", (e) => {
            if (!this.downPos || !e?.position) return;
            const dx = e.position.x - this.downPos.x;
            const dy = e.position.y - this.downPos.y;
            this.downPos = null;
            if (Math.hypot(dx, dy) < 5) {
              toggleChatOverlayAt(e);
            } else {
              // Persist exact dragged location so she stays freely wherever you dropped her!
              if (e?.bounds) {
                const z = settings()?.zoom || 1;
                const nx = Math.round(e.bounds.x / z - 2);
                const ny = Math.round(e.bounds.y / z - 2);
                this.spawnPos = { x: nx, y: ny };
                recordManualDrop(nx, ny);
              }
              closeChatOverlay();
              closeBubbleOverlay();
            }
          })
          // Subtle grounded contact shadow directly under her shoes on top of the input box border
          .child(
            div()
              .absolute()
              .left(Math.round(w * 0.28))
              .right(Math.round(w * 0.28))
              .bottom(1)
              .h(4)
              .rounded_full()
              .bg(isReactive ? withAlpha(glowCol, "34") : "#07090e78")
          )
          // Full-motion Live2D-style animated WebP (feet 100% locked on input box top edge!)
          .child(
            div()
              .absolute()
              .left(0)
              .top(0)
              .w(w)
              .h(h)
              .child(image(sprite).w(w).h(h))
          )
      );
  }

  renderMoodPicker(moodInfo, t) {
    const stop = (_e, cx) => cx.stop_propagation();
    const curLock = getMoodLock();
    return v_flex()
      .id("navi-pet-mood-picker")
      .w_full()
      .flex_none()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface || t.background)
      .on_mouse_down("left", stop)
      // Sticky header bar (stays pinned while scrolling the 24 actions below)
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .px(10)
          .pt(8)
          .pb(6)
          .items_center()
          .justify_between()
          .child(div().text_size(10.5).font_semibold().text_color(t.muted).child(`心情动作库（${ACTIONS.length} 套）`))
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .child(
                this.renderChip(
                  "pet-mood-auto",
                  curLock === "auto" ? "✓ 自动随心情" : "切回自动",
                  curLock === "auto",
                  () => {
                    setMoodLock("auto");
                    notifyPet();
                  },
                  t
                )
              )
              .child(
                this.renderChip(
                  "pet-mood-close",
                  "收起",
                  false,
                  (_e, cx) => {
                    this.showMoodPicker = false;
                    cx.notify();
                  },
                  t
                )
              )
          )
      )
      // Explicit fixed-height scroll area + paired vertical Scrollbar (official GPUI pattern)
      .child(
        div()
          .relative()
          .w_full()
          .h(208)
          .flex_none()
          .child(
            v_flex()
              .id("navi-pet-mood-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .track_scroll(this.moodScroll)
              .pl(10)
              .pr(14)
              .pt(2)
              .pb(10)
              .gap(8)
              .children(
                MOOD_GROUPS.map((grp) => {
                  const items = ACTIONS.filter((a) => a.group === grp.id);
                  const col = t[grp.colorKey] || t.accent;
                  return v_flex()
                    .w_full()
                    .flex_none()
                    .gap(4)
                    .child(
                      h_flex()
                        .w_full()
                        .items_center()
                        .gap(5)
                        .child(div().size(5).rounded_full().bg(col))
                        .child(div().text_size(10).font_semibold().text_color(t.dim).child(`${grp.label} (${items.length})`))
                    )
                    .child(
                      h_flex()
                        .w_full()
                        .flex_wrap()
                        .gap(4)
                        .children(
                          items.map((a) => {
                            const isCur = moodInfo.action.id === a.id;
                            return div()
                              .id(`pet-act-${a.id}`)
                              .px(7)
                              .py(3)
                              .rounded(6)
                              .text_size(10.5)
                              .cursor_pointer()
                              .on_mouse_down("left", stop)
                              .when(isCur, (el) =>
                                el.bg(withAlpha(col, "2e")).border_1().border_color(withAlpha(col, "88")).text_color(t.foreground).font_semibold()
                              )
                              .when(!isCur, (el) =>
                                el.bg(withAlpha(t.raised || t.hover, "88")).border_1().border_color(withAlpha(t.border, "99")).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
                              )
                              .on_click(() => {
                                setMoodLock(a.id);
                                notifyPet();
                              })
                              .child(a.label);
                          })
                        )
                    );
                })
              )
          )
          .child(Scrollbar.vertical("navi-pet-mood-scroll").mode("always").absolute().inset_0())
      );
  }

  renderChatCard(st, moodInfo, t, cx) {
    const stop = (_e, cx) => cx.stop_propagation();
    const backend = getBackendPref();
    const useCtx = getUseContextPref();
    const remote = pickConnectedRemote();
    const backendLabel = backend === "auto" ? (remote ? "Auto·Pi" : "Auto·agy") : backend === "pi" ? "Pi" : "agy";
    const messages = st.messages || [];
    const moodCol = t[moodInfo.group.colorKey] || t.accent;

    return v_flex()
      .id("navi-pet-chat-card")
      .w(404)
      .rounded(14)
      .overflow_hidden()
      .bg(withAlpha(t.popover || t.chrome, "fa"))
      .border_1()
      .border_color(withAlpha(t.accent, "4a"))
      .shadow_lg()
      // Header (dragging on blank header area also drags the chat card!)
      .child(
        h_flex()
          .h(38)
          .px(11)
          .gap(7)
          .flex_none()
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .size(22)
                  .rounded_full()
                  .overflow_hidden()
                  .border_1()
                  .border_color(withAlpha(t.accent, "80"))
                  .bg(t.surface || t.background)
                  .flex_none()
                  .child(image("mods/navi-pet/sprites/avatar.png").size(22))
              )
              .child(
                h_flex()
                  .id("pet-mood-toggle")
                  .h(21)
                  .px(7)
                  .gap(4)
                  .rounded(999)
                  .items_center()
                  .bg(withAlpha(moodCol, "22"))
                  .border_1()
                  .border_color(withAlpha(moodCol, this.showMoodPicker ? "99" : "44"))
                  .cursor_pointer()
                  .hover((s) => s.bg(withAlpha(moodCol, "34")))
                  .tooltip("点击展开 24 套心情动作切换 / 自动随心情")
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => {
                    this.showMoodPicker = !this.showMoodPicker;
                    cx.notify();
                  })
                  .child(div().size(5).rounded_full().bg(moodCol))
                  .child(
                    div()
                      .text_size(10.5)
                      .font_medium()
                      .text_color(t.foreground)
                      .child(st.busy ? "思考中…" : `${moodInfo.action.label}${moodInfo.locked ? " · 固定" : ""}`)
                  )
              )
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .on_mouse_down("left", stop)
              .child(
                this.renderChip(
                  "pet-dock",
                  "回输入框",
                  isDockedToInput(),
                  (_e, cx) => {
                    resetDockOffsets();
                    repositionPetOverlay(true);
                    closeChatOverlay();
                    closeBubbleOverlay();
                    cx.notify();
                  },
                  t,
                  "一键回到终端输入框右上角（平时可任意自由拖动）"
                )
              )
              .child(
                this.renderChip(
                  "pet-backend",
                  backendLabel,
                  false,
                  (_e, cx) => this.cycleBackend(cx),
                  t,
                  "切换问答后端：Auto（远端 Pi 优先，离线自动本机 agy）/ Pi / agy"
                )
              )
              .child(
                this.renderChip(
                  "pet-ctx",
                  "+上下文",
                  useCtx,
                  (_e, cx) => this.toggleContext(cx),
                  t,
                  "提问时自动附上当前 Space 目录与 Agent 状态"
                )
              )
              .when(messages.length > 0, (b) =>
                b.child(
                  this.renderChip(
                    "pet-clear",
                    "清",
                    false,
                    (_e, cx) => {
                      clearHistory();
                      cx.notify();
                    },
                    t,
                    "清空对话记录"
                  )
                )
              )
              .child(
                this.renderChip("pet-fold", "−", false, () => closeChatOverlay(), t, "收起问答框（Esc）")
              )
          )
      )
      .when(this.showMoodPicker, (el) => el.child(this.renderMoodPicker(moodInfo, t)))
      // Messages Area
      .child(
        div()
          .relative()
          .w_full()
          .h(this.showMoodPicker ? 128 : 292)
          .flex_none()
          .on_mouse_down("left", stop)
          .child(
            v_flex()
              .id("navi-pet-messages")
              .absolute()
              .inset_0()
              .px(11)
              .py(9)
              .gap(8)
              .overflow_y_scroll()
              .track_scroll(this.scroll)
          .when(messages.length === 0, (el) =>
            el.child(
              v_flex()
                .w_full()
                .flex_none()
                .pt(6)
                .gap(10)
                .child(
                  div()
                    .px(10)
                    .py(8)
                    .rounded(10)
                    .bg(t.surface || t.background)
                    .border_1()
                    .border_color(withAlpha(t.border, "aa"))
                    .text_size(12)
                    .line_height("18px")
                    .text_color(t.muted)
                    .child("哼，有什么想问的就快说吧。查命令、看报错、问概念都行，不打扰你旁边正在跑的 Agent。")
                )
                .child(
                  h_flex()
                    .flex_wrap()
                    .gap(6)
                    .children(
                      QUICK_PROMPTS.map((qp) =>
                        div()
                          .id(qp.id)
                          .px(9)
                          .py(4)
                          .rounded(999)
                          .bg(withAlpha(t.raised || t.hover, "cc"))
                          .border_1()
                          .border_color(withAlpha(t.border, "cc"))
                          .text_size(11)
                          .text_color(t.muted)
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover).text_color(t.foreground).border_color(withAlpha(t.accent, "66")))
                          .on_mouse_down("left", stop)
                          .on_click((_e, cx) => {
                            if (qp.id === "qp-ctx" || qp.id === "qp-chat") {
                              this.submitQuestion(cx, qp.text);
                            } else {
                              this.input?.set_value?.(qp.text);
                              this.input?.focus?.();
                              cx.notify();
                            }
                          })
                          .child(qp.label)
                      )
                    )
                )
            )
          )
          .children(
            messages.map((m) => {
              const isUser = m.role === "user";
              const isErr = m.role === "error";
              return v_flex()
                .id(`pet-msg-${m.id}`)
                .w_full()
                .flex_none()
                .when(isUser, (el) => el.items_end())
                .when(!isUser, (el) => el.items_start())
                .child(
                  v_flex()
                    .when(isUser, (b) => b.max_w(300))
                    .when(!isUser, (b) => b.w_full())
                    .px(10)
                    .py(7)
                    .gap(4)
                    .rounded(10)
                    .when(isUser, (b) =>
                      b
                        .bg(withAlpha(t.accent, "28"))
                        .border_1()
                        .border_color(withAlpha(t.accent, "55"))
                    )
                    .when(!isUser && !isErr, (b) =>
                      b
                        .bg(t.surface || t.background)
                        .border_1()
                        .border_color(withAlpha(t.border, "cc"))
                    )
                    .when(isErr, (b) =>
                      b
                        .bg(withAlpha(t.blocked || t.ansi1, "1e"))
                        .border_1()
                        .border_color(withAlpha(t.blocked || t.ansi1, "55"))
                    )
                    .when(isUser || isErr, (b) =>
                      b.child(
                        div()
                          .text_size(12)
                          .line_height("18px")
                          .text_color(isErr ? (t.blocked || t.ansi1) : t.foreground)
                          .child(m.text)
                      )
                    )
                    .when(!isUser && !isErr, (b) =>
                      b.child(
                        div()
                          .w_full()
                          .min_w(0)
                          .text_size(12)
                          .line_height("18px")
                          .text_color(t.foreground)
                          .child(TextView.markdown(`pet-md-${m.id}`, m.text || " ").w_full().raw_html(false).selectable(true))
                      )
                    )
                    .when(!isUser && !isErr, (b) =>
                      b.child(
                        h_flex()
                          .items_center()
                          .justify_between()
                          .gap(8)
                          .pt(2)
                          .child(
                            div()
                              .text_size(9.5)
                              .text_color(t.dim)
                              .child(
                                [m.backend, m.ms ? `${(m.ms / 1000).toFixed(1)}s` : null].filter(Boolean).join(" · ")
                              )
                          )
                          .child(
                            div()
                              .id(`pet-copy-${m.id}`)
                              .px(5)
                              .py(1)
                              .rounded(4)
                              .text_size(9.5)
                              .text_color(this.copiedId === m.id ? (t.done || t.ansi2) : t.dim)
                              .cursor_pointer()
                              .hover((s) => s.bg(t.hover).text_color(t.foreground))
                              .on_mouse_down("left", stop)
                              .on_click((_e, cx) => {
                                cx.write_to_clipboard(m.text);
                                this.copiedId = m.id;
                                cx.notify();
                                cx.timer.after(1400, (cx) => {
                                  if (this.copiedId === m.id) {
                                    this.copiedId = null;
                                    cx.notify();
                                  }
                                });
                              })
                              .child(this.copiedId === m.id ? "已复制" : "复制")
                          )
                      )
                    )
                );
            })
          )
          .when(st.busy, (el) =>
            el.child(
              h_flex()
                .w_full()
                .flex_none()
                .px(10)
                .py(7)
                .gap(7)
                .rounded(10)
                .bg(t.surface || t.background)
                .border_1()
                .border_color(withAlpha(t.working || t.ansi4, "55"))
                .items_center()
                .child(div().size(6).rounded_full().bg(t.working || t.ansi4).loop("opacity", { from: 0.3, to: 1, period: 900 }))
                .child(div().text_size(11.5).text_color(t.muted).child("正在思考回答…"))
            )
          )
          )
          .child(Scrollbar.vertical("navi-pet-messages").absolute().inset_0())
      )
      // Input Bar
      .child(
        h_flex()
          .h(44)
          .px(10)
          .gap(7)
          .flex_none()
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .bg(withAlpha(t.chrome || t.background, "aa"))
          .on_mouse_down("left", stop)
          .child(
            div()
              .id("navi-pet-input-box")
              .flex_1()
              .min_w(0)
              .h(30)
              .px(9)
              .flex()
              .items_center()
              .rounded(8)
              .bg(t.surface || t.background)
              .border_1()
              .border_color(this.typing ? t.accent : t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => {
                cx.stop_propagation();
                this.input?.focus?.();
              })
              .child(Input.new(this.input).h_full().text_size(12).text_color(t.foreground))
          )
          .when(!st.busy, (el) =>
            el.child(
              h_flex()
                .id("navi-pet-send")
                .h(30)
                .px(12)
                .rounded(8)
                .items_center()
                .justify_center()
                .bg(t.accent)
                .text_size(11.5)
                .font_semibold()
                .text_color(t.accent_foreground || "#141a2c")
                .cursor_pointer()
                .hover((s) => s.opacity(0.9))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.submitQuestion(cx))
                .child("发送")
            )
          )
          .when(st.busy, (el) =>
            el.child(
              h_flex()
                .id("navi-pet-stop")
                .h(30)
                .px(10)
                .rounded(8)
                .items_center()
                .justify_center()
                .bg(withAlpha(t.blocked || t.ansi1, "2a"))
                .border_1()
                .border_color(withAlpha(t.blocked || t.ansi1, "66"))
                .text_size(11.5)
                .font_semibold()
                .text_color(t.blocked || t.ansi1)
                .cursor_pointer()
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  cancelPetAsk();
                  cx.notify();
                })
                .child("停止")
            )
          )
      );
  }

  render(cx) {
    const t = theme();
    const st = checking()
      ? { messages: [], busy: false }
      : petStore();
    const moodInfo = checking()
      ? { action: ACTIONS[0], group: MOOD_GROUPS[0], locked: false, spritePath: "mods/navi-pet/sprites/idle.webp", statusText: "悠闲 · 微笑待机" }
      : resolveCurrentMood(st.busy, Date.now(), false);

    if (this.isBubble) {
      const b = checking()
        ? {
            id: 0,
            lead: "跑完啦！算它没让你白等~",
            title: "评测 · PT-测试",
            body: "任务已完成",
            token: "done",
            fallbackColor: "#34d399",
            badge: "已完成",
            action: { name: "tab.next" },
            actionLabel: "去看看",
          }
        : st.bubble;
      if (!b) return div().size(0);
      return this.renderSpeechBubble(b, t);
    }

    if (this.isChat) {
      return div()
        .id("navi-pet-chat-shell")
        .track_focus(this.handle)
        .w_full()
        .on_key_down((e, cx) => {
          if (e.key === "escape") {
            if (this.showMoodPicker) {
              this.showMoodPicker = false;
              cx.notify();
            } else {
              closeChatOverlay();
            }
            cx.stop_propagation();
          }
        })
        .child(this.renderChatCard(st, moodInfo, t, cx));
    }

    // Grounded live-animated pet overlay perched flush on top of the terminal input box
    return v_flex()
      .id("navi-pet-root")
      .track_focus(this.handle)
      .items_center()
      .pt(2)
      .px(2)
      .pb(0)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.given.overlay) {
          setPetVisiblePref(false);
          closeChatOverlay();
          closeOverlay(this.given.overlay);
          cx.stop_propagation();
        }
      })
      .child(this.renderPetFigure(moodInfo, t));
  }
}
