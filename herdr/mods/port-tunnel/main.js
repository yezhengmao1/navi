import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { spaces, machines, theme, props, checking, closeOverlay } from "herdr";
import {
  withAlpha,
  listActiveTunnels,
  scanRemotePorts,
  startTunnel,
  stopTunnel,
  stopAllTunnels,
  loadPresets,
  savePresets,
  openLocalPortInBrowser,
} from "./tunnel-engine.js";

const SYSTEM_PORTS = new Set([22, 2222, 53, 111]);
const NOISE_PROCS = new Set(["agy", "language_server", "sshd", "ssh", "herdr-core", "mainthread", "code-server", "cursor-server", "node-ipc"]);

function isInternalNoisePort(rp) {
  if (SYSTEM_PORTS.has(rp.port)) return true;
  const proc = String(rp.proc || "").toLowerCase();
  if (NOISE_PROCS.has(proc)) return true;
  // Ephemeral high localhost-only ports (>= 32768) from unknown/internal daemons
  if (rp.port >= 32768 && /^127\.0\.0\.1:|^::1:/.test(rp.addr || "")) return true;
  return false;
}

export default class PortTunnel extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.machine = this.defaultMachine();
    this.tunnels = [];
    this.remotePorts = [];
    this.presets = [];
    this.showSystemPorts = false;
    this.loading = false;
    this.scanning = false;
    this.busyKey = null;
    this.notice = null;
    this.error = null;
    this.gen = 0;

    this.remoteInput = InputState.new({ placeholder: "远端端口 (如 8000)", value: "" });
    this.localInput = InputState.new({ placeholder: "本机端口 (留空同远端)", value: "" });
    this.noteInput = InputState.new({ placeholder: "备注 (可选，如 vLLM)", value: "" });

    if (!checking()) {
      if (this.given.overlay) this.handle.focus();
      this.refreshAll(cx);
    }
  }

  close() {
    this.remoteInput?.release();
    this.localInput?.release();
    this.noteInput?.release();
  }

  availableMachines() {
    const ms = (machines() ?? []).filter((m) => m?.name).map((m) => m.name);
    const spMs = (spaces() ?? []).map((s) => s.machine).filter(Boolean);
    return [...new Set([...ms, ...spMs])];
  }

  defaultMachine() {
    const sp = spaces().find((s) => s.active);
    if (sp?.machine) return sp.machine;
    const ms = this.availableMachines();
    return ms[0] || null;
  }

  setNotice(text, isErr, cx) {
    this.notice = isErr ? null : text;
    this.error = isErr ? text : null;
    cx.notify();
  }

  refreshAll(cx) {
    const gen = ++this.gen;
    this.loading = true;
    this.scanning = Boolean(this.machine);
    this.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const [tunnels, presets] = await Promise.all([listActiveTunnels(), loadPresets()]);
        if (this.gen !== gen) return;
        this.tunnels = tunnels;
        this.presets = presets;
        this.loading = false;
        cx.notify();

        if (this.machine) {
          try {
            const ports = await scanRemotePorts(this.machine);
            if (this.gen !== gen) return;
            this.remotePorts = ports;
          } catch (e) {
            if (this.gen !== gen) return;
            this.remotePorts = [];
            this.error = e?.message || String(e);
          }
        } else {
          this.remotePorts = [];
        }
      } catch (e) {
        if (this.gen === gen) this.error = e?.message || String(e);
      } finally {
        if (this.gen === gen) {
          this.loading = false;
          this.scanning = false;
          cx.notify();
        }
      }
    });
  }

  selectMachine(name, cx) {
    if (name === this.machine) return;
    this.machine = name;
    this.remotePorts = [];
    this.notice = null;
    this.error = null;
    this.refreshAll(cx);
  }

  pickFreeLocalPort(preferred) {
    const used = new Set(this.tunnels.map((t) => t.localPort));
    let p = Number(preferred);
    if (!used.has(p)) return p;
    for (let cand = p + 10000; cand <= 65000; cand += 1) {
      if (!used.has(cand)) return cand;
    }
    return p + 1;
  }

  doForward({ machine, remotePort, localPort, label = "" }, cx) {
    const targetMachine = machine || this.machine;
    if (!targetMachine) {
      this.setNotice("请先选择一台远端服务器", true, cx);
      return;
    }
    const rPort = Number(remotePort);
    const lPort = localPort ? Number(localPort) : this.pickFreeLocalPort(rPort);
    const key = `fwd:${targetMachine}:${rPort}:${lPort}`;
    this.busyKey = key;
    this.notice = `正在建立转发 ${targetMachine}:${rPort} → 127.0.0.1:${lPort}…`;
    this.error = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await startTunnel({ machine: targetMachine, remotePort: rPort, localPort: lPort });
        this.tunnels = await listActiveTunnels();
        this.busyKey = null;
        this.setNotice(`已转发：127.0.0.1:${lPort} → ${targetMachine}:${rPort}${label ? ` (${label})` : ""}`, false, cx);
      } catch (e) {
        this.busyKey = null;
        this.setNotice(`转发失败：${e?.message || String(e)}`, true, cx);
      }
    });
  }

  doForwardFromForm(cx) {
    const rStr = (this.remoteInput?.value() || "").trim();
    const lStr = (this.localInput?.value() || "").trim();
    const note = (this.noteInput?.value() || "").trim();
    const rPort = Number(rStr);
    if (!Number.isInteger(rPort) || rPort < 1 || rPort > 65535) {
      this.setNotice("请输入有效的远端端口号（1~65535）", true, cx);
      return;
    }
    const lPort = lStr ? Number(lStr) : rPort;
    if (!Number.isInteger(lPort) || lPort < 1 || lPort > 65535) {
      this.setNotice("本机端口号无效（1~65535）", true, cx);
      return;
    }
    this.doForward({ machine: this.machine, remotePort: rPort, localPort: lPort, label: note }, cx);
  }

  doSavePresetFromForm(cx) {
    const rPort = Number((this.remoteInput?.value() || "").trim());
    const lStr = (this.localInput?.value() || "").trim();
    const lPort = lStr ? Number(lStr) : rPort;
    const note = (this.noteInput?.value() || "").trim();
    if (!this.machine || !Number.isInteger(rPort) || rPort < 1 || rPort > 65535) {
      this.setNotice("收藏前请先填好有效的远端端口", true, cx);
      return;
    }
    const next = [
      ...this.presets.filter((p) => !(p.machine === this.machine && p.remotePort === rPort && p.localPort === lPort)),
      { machine: this.machine, remotePort: rPort, localPort: lPort, note: note || `端口 ${rPort}` },
    ];
    this.presets = next;
    savePresets(next);
    this.setNotice(`已收藏 ${this.machine}:${rPort} → :${lPort}`, false, cx);
  }

  doRemovePreset(idx, cx) {
    const next = this.presets.filter((_, i) => i !== idx);
    this.presets = next;
    savePresets(next);
    cx.notify();
  }

  doStop(pid, cx) {
    this.busyKey = `stop:${pid}`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await stopTunnel(pid);
        this.tunnels = await listActiveTunnels();
        this.busyKey = null;
        this.setNotice(`已断开转发 (PID ${pid})`, false, cx);
      } catch (e) {
        this.busyKey = null;
        this.setNotice(e?.message || String(e), true, cx);
      }
    });
  }

  doStopAll(cx) {
    if (!this.tunnels.length) return;
    this.busyKey = "stop-all";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await stopAllTunnels(this.tunnels);
        this.tunnels = await listActiveTunnels();
        this.busyKey = null;
        this.setNotice("已断开全部 SSH 端口转发", false, cx);
      } catch (e) {
        this.busyKey = null;
        this.setNotice(e?.message || String(e), true, cx);
      }
    });
  }

  btn(id, label, variant, disabled, onClick, t) {
    const primary = variant === "primary";
    const danger = variant === "danger";
    const ok = variant === "ok";
    return div()
      .id(id)
      .px(8)
      .h(26)
      .flex()
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_size(11.5)
      .when(primary && !disabled, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold().cursor_pointer())
      .when(danger && !disabled, (el) =>
        el
          .bg(withAlpha(t.ansi1, "20"))
          .text_color(t.ansi1)
          .border_1()
          .border_color(withAlpha(t.ansi1, "55"))
          .cursor_pointer()
          .hover((s) => s.bg(withAlpha(t.ansi1, "34")))
      )
      .when(ok && !disabled, (el) =>
        el
          .bg(withAlpha(t.ansi2, "20"))
          .text_color(t.ansi2)
          .border_1()
          .border_color(withAlpha(t.ansi2, "55"))
          .cursor_pointer()
          .hover((s) => s.bg(withAlpha(t.ansi2, "34")))
      )
      .when(!primary && !danger && !ok && !disabled, (el) =>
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
    const machineList = this.availableMachines();
    const visiblePorts = this.remotePorts.filter((p) => this.showSystemPorts || !isInternalNoisePort(p));
    const hiddenNoiseCount = this.remotePorts.length - this.remotePorts.filter((p) => !isInternalNoisePort(p)).length;
    const activeByRemote = new Map();
    for (const tn of this.tunnels) {
      if (tn.machine === this.machine) activeByRemote.set(tn.remotePort, tn);
    }

    return v_flex()
      .id("port-tunnel-root")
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
      // Header
      .child(
        h_flex()
          .h(48)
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
              .bg(withAlpha(t.ansi6 || t.accent, "28"))
              .text_color(t.ansi6 || t.accent)
              .child("SSH")
          )
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .child(div().font_semibold().text_size(13.5).child("端口转发到本机（SSH Tunnel）"))
              .child(div().text_size(11).text_color(t.dim).child(`活跃转发 ${this.tunnels.length} 条 · 自动扫描远端监听端口，一键映射 127.0.0.1`))
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .children(
                machineList.map((m) =>
                  div()
                    .id(`pt-m-${m}`)
                    .h(26)
                    .px(9)
                    .flex()
                    .items_center()
                    .rounded(6)
                    .text_size(11.5)
                    .cursor_pointer()
                    .when(m === this.machine, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold())
                    .when(m !== this.machine, (el) => el.bg(withAlpha(t.raised || t.hover, "bb")).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                    .on_click((_e, cx) => this.selectMachine(m, cx))
                    .child(m)
                )
              )
          )
          .child(this.btn("pt-refresh", this.scanning ? "扫描中…" : "刷新", "default", this.scanning, (_e, cx) => this.refreshAll(cx), t))
          .when(isOverlay, (el) => el.child(this.btn("pt-close", "×", "default", false, () => closeOverlay(this.given.overlay), t)))
      )
      // Status / Error Banner
      .when(Boolean(this.notice || this.error), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(14)
            .py(7)
            .bg(withAlpha(this.error ? t.ansi1 : t.ansi2, "18"))
            .border_b(1)
            .border_color(t.border)
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(this.error ? t.ansi1 : t.ansi2).child(this.error || this.notice))
        )
      )
      // Quick Custom Forward Form
      .child(
        h_flex()
          .flex_none()
          .px(14)
          .py(10)
          .gap(8)
          .items_center()
          .bg(withAlpha(t.surface || t.chrome, "88"))
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .w(150)
              .h(30)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.input || t.border)
              .child(Input.new(this.remoteInput).size_full().text_size(12).text_color(t.foreground))
          )
          .child(div().text_size(12).text_color(t.dim).child("→"))
          .child(
            div()
              .w(160)
              .h(30)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.input || t.border)
              .child(Input.new(this.localInput).size_full().text_size(12).text_color(t.foreground))
          )
          .child(
            div()
              .flex_1()
              .min_w(100)
              .h(30)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.input || t.border)
              .child(Input.new(this.noteInput).size_full().text_size(12).text_color(t.foreground))
          )
          .child(this.btn("pt-add-go", "+ 启动转发", "primary", Boolean(this.busyKey), (_e, cx) => this.doForwardFromForm(cx), t))
          .child(this.btn("pt-add-fav", "★ 收藏", "default", false, (_e, cx) => this.doSavePresetFromForm(cx), t))
      )
      // Main Scrollable Body
      .child(
        v_flex()
          .id("port-tunnel-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_y_scrollbar()
          .p(14)
          .gap(16)
          // Section 1: Active Tunnels
          .child(
            v_flex()
              .flex_none()
              .w_full()
              .gap(6)
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .justify_between()
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`正在运行的转发（${this.tunnels.length}）`))
                      .when(this.tunnels.length > 0, (el) => el.child(div().size(7).rounded_full().bg(t.ansi2)))
                  )
                  .when(this.tunnels.length > 0, (el) =>
                    el.child(this.btn("pt-stop-all", "全部断开", "danger", this.busyKey === "stop-all", (_e, cx) => this.doStopAll(cx), t))
                  )
              )
              .when(this.tunnels.length === 0, (el) =>
                el.child(
                  div()
                    .flex_none()
                    .p(10)
                    .rounded(7)
                    .bg(withAlpha(t.surface || t.chrome, "66"))
                    .border_1()
                    .border_color(withAlpha(t.border, "99"))
                    .text_size(12)
                    .text_color(t.dim)
                    .child("当前没有活跃的 SSH 端口转发。可在下方远端监听列表一键转发，或在上方输入任意端口号启动。")
                )
              )
              .children(
                this.tunnels.map((tn, idx) => {
                  const url = `http://127.0.0.1:${tn.localPort}`;
                  return h_flex()
                    .id(`pt-act-${tn.pid}-${idx}`)
                    .h(38)
                    .flex_none()
                    .px(10)
                    .gap(8)
                    .items_center()
                    .rounded(7)
                    .bg(withAlpha(t.ansi2, "12"))
                    .border_1()
                    .border_color(withAlpha(t.ansi2, "44"))
                    .child(div().size(7).rounded_full().flex_none().bg(t.ansi2))
                    .child(div().font_semibold().text_size(12.5).text_color(t.foreground).child(`127.0.0.1:${tn.localPort}`))
                    .child(div().text_size(12).text_color(t.dim).child("→"))
                    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${tn.machine || "?"}:${tn.remotePort}  (PID ${tn.pid})`))
                    .child(this.btn(`pt-open-${tn.pid}`, "浏览器打开 ↗", "ok", false, (_e, cx) => openLocalPortInBrowser(tn.localPort, cx), t))
                    .child(
                      this.btn(
                        `pt-copy-${tn.pid}`,
                        "复制地址",
                        "default",
                        false,
                        (_e, cx) => {
                          cx.write_to_clipboard(url);
                          this.setNotice(`已复制 ${url}`, false, cx);
                        },
                        t
                      )
                    )
                    .child(this.btn(`pt-stop-${tn.pid}`, "断开", "danger", this.busyKey === `stop:${tn.pid}`, (_e, cx) => this.doStop(tn.pid, cx), t));
                })
              )
          )
          // Section 2: Remote Listening Ports
          .child(
            v_flex()
              .flex_none()
              .w_full()
              .gap(6)
              .child(
                h_flex()
                  .flex_none()
                  .items_center()
                  .justify_between()
                  .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`${this.machine || "远端"} 正在监听的端口（${visiblePorts.length}）`))
                  .when(hiddenNoiseCount > 0 || this.showSystemPorts, (el) =>
                    el.child(
                      div()
                        .id("pt-toggle-sys")
                        .text_size(11)
                        .text_color(t.dim)
                        .cursor_pointer()
                        .hover((s) => s.text_color(t.foreground))
                        .on_click((_e, cx) => {
                          this.showSystemPorts = !this.showSystemPorts;
                          cx.notify();
                        })
                        .child(this.showSystemPorts ? "隐藏系统/内部端口" : `显示内部端口 (+${hiddenNoiseCount})`)
                    )
                  )
              )
              .when(this.scanning && visiblePorts.length === 0, (el) =>
                el.child(div().flex_none().p(10).text_size(12).text_color(t.dim).child(`正在扫描 ${this.machine} 的监听端口…`))
              )
              .when(!this.scanning && visiblePorts.length === 0, (el) =>
                el.child(
                  div()
                    .flex_none()
                    .p(10)
                    .rounded(7)
                    .bg(withAlpha(t.surface || t.chrome, "55"))
                    .text_size(12)
                    .text_color(t.dim)
                    .child("当前没有常规业务服务监听端口（已自动隐藏内部随机端口；你也可以直接在上方输入端口号启动转发，或点右上角展开全部端口）。")
                )
              )
              .children(
                visiblePorts.map((rp) => {
                  const active = activeByRemote.get(rp.port);
                  return h_flex()
                    .id(`pt-rp-${rp.port}`)
                    .h(36)
                    .flex_none()
                    .px(10)
                    .gap(8)
                    .items_center()
                    .rounded(7)
                    .bg(withAlpha(t.surface || t.chrome, "88"))
                    .border_1()
                    .border_color(withAlpha(t.border, "99"))
                    .child(
                      div()
                        .w(62)
                        .flex_none()
                        .font_semibold()
                        .text_size(12.5)
                        .text_color(active ? t.ansi2 : t.accent)
                        .child(`:${rp.port}`)
                    )
                    .child(
                      div()
                        .px(6)
                        .py(1)
                        .rounded(4)
                        .flex_none()
                        .text_size(10.5)
                        .bg(withAlpha(t.raised || t.hover, "cc"))
                        .text_color(t.foreground)
                        .child(rp.label)
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child([rp.proc, rp.addr].filter(Boolean).join(" · "))
                    )
                    .when(Boolean(active), (el) =>
                      el
                        .child(this.btn(`pt-rp-open-${rp.port}`, `打开 :${active.localPort} ↗`, "ok", false, (_e, cx) => openLocalPortInBrowser(active.localPort, cx), t))
                        .child(this.btn(`pt-rp-stop-${rp.port}`, "断开", "danger", Boolean(this.busyKey), (_e, cx) => this.doStop(active.pid, cx), t))
                    )
                    .when(!active, (el) =>
                      el.child(
                        this.btn(
                          `pt-rp-go-${rp.port}`,
                          "转发到本机",
                          "primary",
                          Boolean(this.busyKey),
                          (_e, cx) => this.doForward({ machine: this.machine, remotePort: rp.port, label: rp.label }, cx),
                          t
                        )
                      )
                    );
                })
              )
          )
          // Section 3: Saved Presets
          .when(this.presets.length > 0, (el) =>
            el.child(
              v_flex()
                .flex_none()
                .w_full()
                .gap(6)
                .child(div().flex_none().text_size(12).font_semibold().text_color(t.foreground).child(`常用收藏（${this.presets.length}）`))
                .children(
                  this.presets.map((pr, idx) => {
                    const active = this.tunnels.find((tn) => tn.machine === pr.machine && tn.remotePort === pr.remotePort && tn.localPort === pr.localPort);
                    return h_flex()
                      .id(`pt-pre-${idx}`)
                      .h(34)
                      .flex_none()
                      .px(10)
                      .gap(8)
                      .items_center()
                      .rounded(7)
                      .bg(withAlpha(t.surface || t.chrome, "66"))
                      .border_1()
                      .border_color(withAlpha(t.border, "77"))
                      .child(div().text_size(11).text_color(t.ansi3).child("★"))
                      .child(div().font_medium().text_size(12).child(pr.note || `:${pr.remotePort}`))
                      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${pr.machine}:${pr.remotePort} → 127.0.0.1:${pr.localPort}`))
                      .when(Boolean(active), (el) =>
                        el
                          .child(this.btn(`pt-pre-open-${idx}`, "打开 ↗", "ok", false, (_e, cx) => openLocalPortInBrowser(active.localPort, cx), t))
                          .child(this.btn(`pt-pre-stop-${idx}`, "断开", "danger", Boolean(this.busyKey), (_e, cx) => this.doStop(active.pid, cx), t))
                      )
                      .when(!active, (el) =>
                        el.child(
                          this.btn(
                            `pt-pre-go-${idx}`,
                            "启动",
                            "primary",
                            Boolean(this.busyKey),
                            (_e, cx) => this.doForward({ machine: pr.machine, remotePort: pr.remotePort, localPort: pr.localPort, label: pr.note }, cx),
                            t
                          )
                        )
                      )
                      .child(this.btn(`pt-pre-del-${idx}`, "删", "default", false, (_e, cx) => this.doRemovePreset(idx, cx), t));
                  })
                )
            )
          )
      );
  }
}
