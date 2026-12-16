import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, machines, theme, props, checking, openOverlay, closeOverlay, run, window } from "herdr";
import { collectServerMetrics, formatBytes, formatRate, formatUptime, withAlpha, clampPct } from "./metrics.js";

const INTERVAL_CHOICES = [2000, 3000, 5000, 10000];
const CACHE_KEY = Symbol.for("herdr.serverMonitor.cache.v1");
const BADGE_CACHE_KEY = Symbol.for("herdr.serverMonitor.badge.v1");
const BUS_KEY = Symbol.for("herdr.serverMonitor.bus.v1");
const HOVER_KEY = Symbol.for("herdr.serverMonitor.hover.v1");

function sharedCache() {
  return (globalThis[CACHE_KEY] ??= new Map());
}

function badgeCache() {
  return (globalThis[BADGE_CACHE_KEY] ??= new Map());
}

function isWindowInteractive() {
  const w = window();
  return !w || (w.active !== false && w.visible !== false);
}

function monitorHoverState() {
  return (globalThis[HOVER_KEY] ??= {
    badgeOver: false,
    cardOver: false,
    overlayId: null,
    openTimer: null,
    closeTimer: null,
    badgeCenterX: 0,
    machine: null,
  });
}

function closeMonitorHoverImmediate() {
  const h = monitorHoverState();
  h.openTimer?.cancel?.();
  h.openTimer = null;
  h.closeTimer?.cancel?.();
  h.closeTimer = null;
  h.badgeOver = false;
  h.cardOver = false;
  if (h.overlayId) {
    const id = h.overlayId;
    h.overlayId = null;
    try { closeOverlay(id); } catch {}
  }
}

function onMonitorCardHover(over, cx) {
  const h = monitorHoverState();
  if (!isWindowInteractive()) {
    closeMonitorHoverImmediate();
    return;
  }
  h.cardOver = Boolean(over);
  if (over) {
    h.closeTimer?.cancel?.();
    h.closeTimer = null;
  } else if (!h.badgeOver && h.overlayId) {
    h.closeTimer?.cancel?.();
    h.closeTimer = cx.timer.after(140, () => {
      h.closeTimer = null;
      if (!h.badgeOver && !h.cardOver) closeMonitorHoverImmediate();
    });
  }
}

function onMonitorCardClosed(overlayId) {
  const h = monitorHoverState();
  if (overlayId && h.overlayId === overlayId) {
    h.overlayId = null;
    h.cardOver = false;
    h.closeTimer?.cancel?.();
    h.closeTimer = null;
  }
}

function onMonitorCardWatchdog() {
  const h = monitorHoverState();
  if (!h.overlayId) return;
  if (!isWindowInteractive()) closeMonitorHoverImmediate();
}

function notifyBadgeListeners() {
  const listeners = globalThis[BUS_KEY];
  if (!listeners) return;
  for (const fn of [...listeners]) {
    try { fn(); } catch {}
  }
}

function activeSpaceMachine() {
  const sp = (spaces() ?? []).find((s) => s.active);
  return sp?.machine || null;
}

function discoverMachines() {
  const byName = new Map();
  for (const m of machines() ?? []) {
    if (!m?.name) continue;
    byName.set(m.name, {
      key: m.name,
      label: m.name,
      host: m.host || m.name,
      ready: m.layout === "ready" || m.state === "connected",
    });
  }
  for (const s of spaces() ?? []) {
    if (s?.machine && !byName.has(s.machine)) {
      byName.set(s.machine, { key: s.machine, label: s.machine, host: s.machine, ready: true });
    }
  }
  return [...byName.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function statusColor(pct, t) {
  if (pct >= 85) return t.ansi1;
  if (pct >= 65) return t.ansi3;
  return t.ansi2;
}

function rttColor(ms, t) {
  if (ms >= 350) return t.ansi1;
  if (ms >= 150) return t.ansi3;
  return t.ansi2;
}

export default class ServerMonitor extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.isHoverPopover = Boolean(this.given.hoverPopover);
    this.isOverlay = Boolean(this.given.overlay);
    const list = discoverMachines();
    const preferred = this.given.machine || activeSpaceMachine() || list[0]?.key || "__local__";
    this.selected = preferred; // machine name | "__all__" | "__local__"
    let savedScope = "container", savedSort = "cpu", savedInt = 3000;
    try {
      const sc = localStorage.getItem("herdr.serverMonitor.scope");
      if (sc === "container" || sc === "host") savedScope = sc;
      const so = localStorage.getItem("herdr.serverMonitor.sort");
      if (so === "cpu" || so === "mem") savedSort = so;
      const iv = Number(localStorage.getItem("herdr.serverMonitor.interval"));
      if (INTERVAL_CHOICES.includes(iv)) savedInt = iv;
    } catch {}
    this.scope = savedScope;
    this.sortBy = savedSort;
    this.intervalMs = savedInt;
    this.paused = false;
    this.polling = false;
    this.lastPollAt = 0;
    this.errors = new Map();
    this.samples = sharedCache();
    this.pollGen = 0;

    if (!checking()) {
      this.pollNow(cx, true);
      cx.timer.every(1000, (cx) => {
        if (this.paused || this.polling) return;
        if (window()?.visible === false) return;
        if (!this.isOverlay && !this.isTabActive()) return;
        if (Date.now() - this.lastPollAt >= this.intervalMs) {
          this.pollNow(cx, false);
        }
      });
      if (this.isHoverPopover) {
        cx.timer.every(120, () => onMonitorCardWatchdog());
      }
    }
  }

  isTabActive() {
    const sp = (spaces() ?? []).find((s) => s.active);
    const activeTab = (sp?.tabs ?? []).find((tb) => tb.active);
    if (!activeTab) return false;
    return (panes() ?? []).some((p) => p.tab === activeTab.id && p.mod === "server-monitor");
  }

  close() {
    this.pollGen += 1;
    if (this.isHoverPopover && !checking()) {
      onMonitorCardClosed(this.given.overlay);
    }
  }

  pollTargets() {
    if (this.selected === "__all__") {
      const remotes = discoverMachines().map((m) => m.key);
      return remotes.length ? remotes : ["__local__"];
    }
    return [this.selected];
  }

  pollNow(cx, force = false) {
    if (this.polling && !force) return;
    const targets = this.pollTargets();
    const gen = ++this.pollGen;
    this.polling = true;
    this.lastPollAt = Date.now();
    if (force) cx.notify();

    const isDetail = this.selected !== "__all__";
    cx.spawn(async (cx) => {
      try {
        await Promise.all(
          targets.map(async (key) => {
            try {
              const prev = this.samples.get(key) || null;
              const snap = await collectServerMetrics(key, prev, this.sortBy, { detail: isDetail, forceDisk: force });
              if (this.pollGen !== gen) return;
              this.samples.set(key, snap);
              this.errors.delete(key);
              notifyBadgeListeners();
            } catch (e) {
              if (this.pollGen !== gen) return;
              this.errors.set(key, e?.message || String(e));
            }
          })
        );
      } finally {
        if (this.pollGen === gen) {
          this.polling = false;
          this.lastPollAt = Date.now();
          cx.notify();
        }
      }
    });
  }

  selectTarget(key, cx) {
    if (this.selected === key) return;
    this.selected = key;
    this.pollNow(cx, true);
  }

  cycleInterval(cx) {
    const idx = INTERVAL_CHOICES.indexOf(this.intervalMs);
    this.intervalMs = INTERVAL_CHOICES[(idx + 1) % INTERVAL_CHOICES.length];
    try { localStorage.setItem("herdr.serverMonitor.interval", String(this.intervalMs)); } catch {}
    cx.notify();
  }

  openInTab() {
    run("tab.new", {
      name: this.selected === "__all__" ? "服务器监控" : this.selected === "__local__" ? "本机监控" : `监控 · ${this.selected}`,
      mod: "server-monitor",
      props: { machine: this.selected },
    });
    if (this.isHoverPopover) closeMonitorHoverImmediate();
    else if (this.given.overlay) closeOverlay(this.given.overlay);
  }

  openFloating() {
    openOverlay({
      mod: "server-monitor",
      kind: "window",
      key: "server-monitor-float",
      keep: true,
      width: 500,
      height: 680,
      props: { machine: this.selected },
    });
  }

  chipBtn(id, label, active, onClick, t) {
    return div()
      .id(id)
      .px(8)
      .h(23)
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_size(11)
      .cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .when(active, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold())
      .when(!active, (el) =>
        el
          .bg(withAlpha(t.raised || t.hover, "cc"))
          .text_color(t.muted)
          .border_1()
          .border_color(t.border)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
      )
      .on_click(onClick)
      .child(label);
  }

  renderBar(pct, color, t, secondaryPct = 0, secondaryColor = null, height = 7) {
    const p1 = clampPct(pct);
    const p2 = clampPct(Math.max(0, secondaryPct - p1));
    const rem = Math.max(0, 100 - p1 - p2);
    return h_flex()
      .w_full()
      .h(height)
      .rounded(Math.ceil(height / 2))
      .overflow_hidden()
      .bg(withAlpha(t.border, "55"))
      .when(p1 > 0.2, (el) => el.child(div().h_full().w(`${p1.toFixed(1)}%`).bg(color)))
      .when(p2 > 0.2 && Boolean(secondaryColor), (el) => el.child(div().h_full().w(`${p2.toFixed(1)}%`).bg(secondaryColor)))
      .when(rem > 0, (el) => el.child(div().h_full().flex_1()));
  }

  renderSparkline(values, color, t, height = 28) {
    const arr = values && values.length ? values : [0];
    const peak = Math.max(...arr, 1);
    const scaleMax = peak <= 20 ? 25 : peak <= 45 ? 50 : 100;
    const maxSlots = 32;
    const padCount = Math.max(0, maxSlots - arr.length);
    const cells = [];
    for (let i = 0; i < padCount; i++) {
      cells.push(div().flex_1().h(2).rounded(1).bg(withAlpha(t.border, "38")));
    }
    for (let i = 0; i < arr.length; i++) {
      const v = clampPct(arr[i]);
      const h = Math.max(2, Math.min(height, Math.round((v / scaleMax) * height)));
      const isLast = i === arr.length - 1;
      const c = v >= 85 ? t.ansi1 : v >= 65 ? t.ansi3 : color;
      cells.push(
        div()
          .flex_1()
          .h(h)
          .rounded(1)
          .bg(isLast ? c : withAlpha(c, "8c"))
      );
    }
    return div()
      .relative()
      .w_full()
      .h(height + 6)
      .rounded(5)
      .bg(withAlpha(t.canvas || t.chrome, "aa"))
      .border_1()
      .border_color(withAlpha(t.border, "55"))
      .child(h_flex().size_full().px(4).py(3).gap(2).items_end().children(cells))
      .child(
        div()
          .absolute()
          .top(2)
          .right(5)
          .text_size(9.5)
          .text_color(withAlpha(t.dim, "bb"))
          .child(`0–${scaleMax}%`)
      );
  }

  renderRateSparkline(values, color, t, height = 22) {
    const arr = values && values.length ? values : [0];
    const peak = Math.max(...arr, 1);
    const steps = [
      100 * 1024,
      512 * 1024,
      2 * 1024 * 1024,
      10 * 1024 * 1024,
      50 * 1024 * 1024,
      200 * 1024 * 1024,
      1024 * 1024 * 1024,
      5 * 1024 * 1024 * 1024,
    ];
    const scaleMax = steps.find((s) => peak <= s) || peak * 1.2;
    const maxSlots = 32;
    const padCount = Math.max(0, maxSlots - arr.length);
    const cells = [];
    for (let i = 0; i < padCount; i++) {
      cells.push(div().flex_1().h(2).rounded(1).bg(withAlpha(t.border, "38")));
    }
    for (let i = 0; i < arr.length; i++) {
      const v = Math.max(0, arr[i] || 0);
      const h = Math.max(2, Math.min(height, Math.round((v / scaleMax) * height)));
      const isLast = i === arr.length - 1;
      cells.push(
        div()
          .flex_1()
          .h(h)
          .rounded(1)
          .bg(isLast ? color : withAlpha(color, "88"))
      );
    }
    return div()
      .relative()
      .w_full()
      .h(height + 6)
      .rounded(5)
      .bg(withAlpha(t.canvas || t.chrome, "aa"))
      .border_1()
      .border_color(withAlpha(t.border, "55"))
      .child(h_flex().size_full().px(4).py(3).gap(2).items_end().children(cells))
      .child(
        div()
          .absolute()
          .top(2)
          .right(5)
          .text_size(9.5)
          .text_color(withAlpha(t.dim, "bb"))
          .child(`0–${formatRate(scaleMax)}`)
      );
  }

  renderAllOverview(machineList, t, cx) {
    const keys = machineList.length ? machineList.map((m) => m.key) : ["__local__"];
    return v_flex()
      .w_full()
      .gap(8)
      .children(
        keys.map((key) => {
          const snap = this.samples.get(key);
          const err = this.errors.get(key);
          const useCg = Boolean(snap?.cgroup);
          const cpuPct = snap ? (useCg ? snap.cgroup.cpuPct : snap.host.cpuPct) : 0;
          const memPct = snap ? (useCg ? snap.cgroup.mem.workingPct : snap.host.mem.pct) : 0;
          const memTotalPct = snap ? (useCg ? snap.cgroup.mem.totalPct : snap.host.mem.pct) : 0;
          const cpuLabel = snap
            ? useCg
              ? `${snap.cgroup.usedCores.toFixed(1)} / ${snap.cgroup.cores.toFixed(0)}C`
              : `${snap.host.usedCores.toFixed(1)} / ${snap.host.cores}C`
            : "--";
          const memLabel = snap
            ? useCg
              ? `${formatBytes(snap.cgroup.mem.workingBytes)} / ${formatBytes(snap.cgroup.mem.totalBytes)}`
              : `${formatBytes(snap.host.mem.usedBytes)} / ${formatBytes(snap.host.mem.totalBytes)}`
            : "--";

          return v_flex()
            .id(`srv-card-${key}`)
            .p(12)
            .gap(8)
            .rounded(8)
            .bg(t.surface || t.chrome)
            .border_1()
            .border_color(t.border)
            .cursor_pointer()
            .hover((s) => s.border_color(t.accent))
            .on_click((_e, cx) => this.selectTarget(key, cx))
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .child(div().size(7).rounded(4).bg(err ? t.ansi1 : snap ? t.ansi2 : t.dim))
                    .child(div().text_size(13).font_semibold().text_color(t.foreground).child(key === "__local__" ? "本机" : key))
                    .when(Boolean(snap?.hostname && snap.hostname !== key), (el) =>
                      el.child(div().text_size(11).text_color(t.dim).child(snap.hostname))
                    )
                )
                .child(
                  h_flex()
                    .items_center()
                    .gap(6)
                    .when(Boolean(snap?.hasContainerQuota), (el) =>
                      el.child(
                        div()
                          .px(5)
                          .py(1)
                          .rounded(4)
                          .text_size(10)
                          .bg(withAlpha(t.ansi4, "24"))
                          .text_color(t.ansi4)
                          .child(`容器 ${snap.cgroup.cores.toFixed(0)}C · ${formatBytes(snap.cgroup.mem.totalBytes)}`)
                      )
                    )
                    .child(div().text_size(11).text_color(t.dim).child("详情 ›"))
                )
            )
            .when(Boolean(err), (el) => el.child(div().text_size(11.5).text_color(t.ansi1).child(err)))
            .when(!err && !snap, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("正在采集…")))
            .when(Boolean(snap), (el) =>
              el
                .child(
                  h_flex()
                    .w_full()
                    .gap(12)
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(4)
                        .child(
                          h_flex()
                            .justify_between()
                            .items_baseline()
                            .child(div().text_size(11).text_color(t.muted).child("CPU"))
                            .child(
                              h_flex()
                                .gap(5)
                                .items_baseline()
                                .child(div().text_size(14).font_bold().text_color(statusColor(cpuPct, t)).child(`${cpuPct.toFixed(1)}%`))
                                .child(div().text_size(10.5).text_color(t.dim).child(cpuLabel))
                            )
                        )
                        .child(this.renderBar(cpuPct, statusColor(cpuPct, t), t, 0, null, 6))
                        .child(this.renderSparkline(snap.history.cpu, t.ansi2, t, 22))
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(4)
                        .child(
                          h_flex()
                            .justify_between()
                            .items_baseline()
                            .child(div().text_size(11).text_color(t.muted).child("MEM"))
                            .child(
                              h_flex()
                                .gap(5)
                                .items_baseline()
                                .child(div().text_size(14).font_bold().text_color(statusColor(memPct, t)).child(`${memPct.toFixed(1)}%`))
                                .child(div().text_size(10.5).text_color(t.dim).child(memLabel))
                            )
                        )
                        .child(this.renderBar(memPct, t.ansi4, t, memTotalPct, withAlpha(t.ansi4, "48"), 6))
                        .child(this.renderSparkline(snap.history.mem, t.ansi4, t, 22))
                    )
                )
                .when(Boolean(snap.net || snap.load || snap.disk), (b) =>
                  b.child(
                    h_flex()
                      .justify_between()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .child(
                        snap.net
                          ? `↓ ${formatRate(snap.net.rxBps)}  ↑ ${formatRate(snap.net.txBps)}${snap.net.rttMs !== null ? ` · ${snap.net.rttMs}ms` : ""}`
                          : snap.load
                            ? `Load ${snap.load.m1.toFixed(2)} / ${snap.load.m5.toFixed(2)}`
                            : ""
                      )
                      .child(snap.disk ? `磁盘 ${snap.disk.mount} ${snap.disk.pct.toFixed(0)}%` : "")
                  )
                )
            );
        })
      );
  }

  renderDetail(snap, err, t, cx) {
    if (!snap) {
      return v_flex()
        .w_full()
        .p(20)
        .gap(10)
        .items_center()
        .justify_center()
        .child(div().text_size(12.5).text_color(err ? t.ansi1 : t.dim).child(err || "正在连接服务器采集 CPU / 内存指标…"))
        .when(Boolean(err), (el) => el.child(this.chipBtn("srv-retry", "重试", true, (_e, cx) => this.pollNow(cx, true), t)));
    }

    const useCg = Boolean(snap.cgroup) && this.scope === "container";
    const cpuPct = useCg ? snap.cgroup.cpuPct : snap.host.cpuPct;
    const cpuCoresUsed = useCg ? snap.cgroup.usedCores : snap.host.usedCores;
    const cpuCoresTotal = useCg ? snap.cgroup.cores : snap.host.cores;
    const cpuHist = useCg ? snap.history.cpu : snap.history.hostCpu;

    const memWorkingPct = useCg ? snap.cgroup.mem.workingPct : snap.host.mem.pct;
    const memTotalPct = useCg ? snap.cgroup.mem.totalPct : snap.host.mem.pct;
    const memUsedBytes = useCg ? snap.cgroup.mem.workingBytes : snap.host.mem.usedBytes;
    const memTotalBytes = useCg ? snap.cgroup.mem.totalBytes : snap.host.mem.totalBytes;
    const memAvailBytes = useCg ? snap.cgroup.mem.availBytes : snap.host.mem.availBytes;
    const memCacheBytes = useCg ? snap.cgroup.mem.cacheBytes : snap.host.mem.cacheBytes;
    const memHist = useCg ? snap.history.mem : snap.history.hostMem;

    const cpuCol = statusColor(cpuPct, t);
    const memCol = memWorkingPct >= 85 ? t.ansi1 : memWorkingPct >= 70 ? t.ansi3 : t.ansi4;

    return v_flex()
      .w_full()
      .gap(8)
      .when(Boolean(err), (el) =>
        el.child(
          div()
            .px(10)
            .py(6)
            .rounded(6)
            .bg(withAlpha(t.ansi1, "20"))
            .border_1()
            .border_color(withAlpha(t.ansi1, "66"))
            .text_size(11.5)
            .text_color(t.ansi1)
            .child(`最近一次刷新失败: ${err}`)
        )
      )
      // Scope bar (Container Quota vs Host) + Hostname / Uptime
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
              .when(Boolean(snap.hasContainerQuota), (el) =>
                el
                  .child(
                    this.chipBtn(
                      "scope-cg",
                      `容器配额 ${snap.cgroup.cores.toFixed(0)}C·${formatBytes(snap.cgroup.mem.totalBytes)}`,
                      useCg,
                      (_e, cx) => {
                        this.scope = "container";
                        try { localStorage.setItem("herdr.serverMonitor.scope", "container"); } catch {}
                        cx.notify();
                      },
                      t
                    )
                  )
                  .child(
                    this.chipBtn(
                      "scope-host",
                      `宿主机 ${snap.host.cores}C·${formatBytes(snap.host.mem.totalBytes)}`,
                      !useCg,
                      (_e, cx) => {
                        this.scope = "host";
                        try { localStorage.setItem("herdr.serverMonitor.scope", "host"); } catch {}
                        cx.notify();
                      },
                      t
                    )
                  )
              )
              .when(!snap.hasContainerQuota, (el) =>
                el.child(
                  div()
                    .px(6)
                    .py(2)
                    .rounded(5)
                    .bg(withAlpha(t.raised || t.hover, "cc"))
                    .text_size(11)
                    .text_color(t.muted)
                    .child(`${snap.hostname} · ${snap.host.cores} 核 · ${formatBytes(snap.host.mem.totalBytes)}`)
                )
              )
          )
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(`运行 ${formatUptime(snap.uptimeSec)}`)
          )
      )
      // CPU Card
      .child(
        v_flex()
          .w_full()
          .p(10)
          .gap(6)
          .rounded(8)
          .bg(t.surface || t.chrome)
          .border_1()
          .border_color(t.border)
          .child(
            h_flex()
              .items_baseline()
              .justify_between()
              .child(
                h_flex()
                  .items_baseline()
                  .gap(8)
                  .child(div().text_size(12).font_semibold().text_color(t.foreground).child("CPU 利用率"))
                  .child(div().text_size(21).font_bold().text_color(cpuCol).child(`${cpuPct.toFixed(1)}%`))
              )
              .child(
                v_flex()
                  .items_end()
                  .gap(1)
                  .child(
                    div()
                      .text_size(11.5)
                      .font_medium()
                      .text_color(t.foreground)
                      .child(`${cpuCoresUsed.toFixed(2)} / ${Number.isInteger(cpuCoresTotal) ? cpuCoresTotal : cpuCoresTotal.toFixed(1)} 核`)
                  )
                  .when(Boolean(snap.load), (el) =>
                    el.child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(`Load ${snap.load.m1.toFixed(2)} · ${snap.load.m5.toFixed(2)} · ${snap.load.m15.toFixed(2)}`)
                    )
                  )
              )
          )
          .child(this.renderBar(cpuPct, cpuCol, t, 0, null, 7))
          .child(this.renderSparkline(cpuHist, t.ansi2, t, 28))
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .text_size(10.5)
              .text_color(t.dim)
              .child(
                useCg
                  ? `用户态 ${snap.cgroup.userRatio.toFixed(0)}% · 内核态 ${snap.cgroup.sysRatio.toFixed(0)}%${snap.cgroup.nrThrottled > 0 ? ` · 限流 ${snap.cgroup.nrThrottled} 次` : ""}`
                  : snap.os === "linux"
                    ? `User ${snap.host.userPct.toFixed(1)}% · Sys ${snap.host.sysPct.toFixed(1)}%`
                    : `Windows 逻辑核心 ${snap.host.cores}`
              )
              .child(
                useCg
                  ? `宿主机 ${snap.host.cpuPct.toFixed(1)}% (${snap.host.usedCores.toFixed(1)}/${snap.host.cores}C)`
                  : snap.load?.tasks
                    ? `进程 ${snap.load.tasks}`
                    : ""
              )
          )
      )
      // Memory Card
      .child(
        v_flex()
          .w_full()
          .p(10)
          .gap(6)
          .rounded(8)
          .bg(t.surface || t.chrome)
          .border_1()
          .border_color(t.border)
          .child(
            h_flex()
              .items_baseline()
              .justify_between()
              .child(
                h_flex()
                  .items_baseline()
                  .gap(8)
                  .child(div().text_size(12).font_semibold().text_color(t.foreground).child("内存利用率"))
                  .child(div().text_size(21).font_bold().text_color(memCol).child(`${memWorkingPct.toFixed(1)}%`))
              )
              .child(
                v_flex()
                  .items_end()
                  .gap(1)
                  .child(
                    div()
                      .text_size(11.5)
                      .font_medium()
                      .text_color(t.foreground)
                      .child(`${formatBytes(memUsedBytes)} / ${formatBytes(memTotalBytes)}`)
                  )
                  .when(useCg && snap.cgroup.mem.currentBytes > snap.cgroup.mem.workingBytes + 1024 * 1024, (el) =>
                    el.child(
                      div()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(`含缓存 ${formatBytes(snap.cgroup.mem.currentBytes)} (${memTotalPct.toFixed(1)}%)`)
                    )
                  )
              )
          )
          .child(this.renderBar(memWorkingPct, memCol, t, memTotalPct, withAlpha(memCol, "44"), 7))
          .child(this.renderSparkline(memHist, t.ansi4, t, 28))
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .text_size(10.5)
              .text_color(t.dim)
              .child(
                useCg
                  ? `Anon ${formatBytes(snap.cgroup.mem.anonBytes)} · Cache ${formatBytes(memCacheBytes)}`
                  : memCacheBytes > 0
                    ? `Cache/Buf ${formatBytes(memCacheBytes)}${snap.host.mem.swapTotalBytes > 0 ? ` · Swap ${formatBytes(snap.host.mem.swapUsedBytes)}` : ""}`
                    : `已用 ${formatBytes(memUsedBytes)}`
              )
              .child(`可用 ${formatBytes(memAvailBytes)}`)
          )
      )
      // Network Throughput & RTT Card
      .when(Boolean(snap.net), (el) => {
        const rtt = snap.net.rttMs;
        const rCol = rtt !== null ? rttColor(rtt, t) : t.dim;
        return el.child(
          v_flex()
            .w_full()
            .p(10)
            .gap(6)
            .rounded(8)
            .bg(t.surface || t.chrome)
            .border_1()
            .border_color(t.border)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(8)
                .child(
                  h_flex()
                    .items_baseline()
                    .gap(10)
                    .child(div().text_size(12).font_semibold().text_color(t.foreground).child("网络速率"))
                    .child(div().text_size(12.5).font_semibold().text_color(t.ansi6 || t.ansi2).child(`↓ ${formatRate(snap.net.rxBps)}`))
                    .child(div().text_size(12.5).font_semibold().text_color(t.ansi5 || t.ansi4).child(`↑ ${formatRate(snap.net.txBps)}`))
                )
                .when(rtt !== null, (b) =>
                  b.child(
                    div()
                      .px(6)
                      .py(1)
                      .rounded(4)
                      .text_size(10.5)
                      .font_semibold()
                      .bg(withAlpha(rCol, "22"))
                      .text_color(rCol)
                      .child(`RTT ${rtt}ms`)
                  )
                )
            )
            .child(this.renderRateSparkline(snap.history?.netBps || [0], t.ansi6 || t.ansi4, t, 22))
        );
      })
      // GPU Card (auto-shown if server has NVIDIA GPUs)
      .when(snap.gpus && snap.gpus.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .p(11)
            .gap(7)
            .rounded(8)
            .bg(t.surface || t.chrome)
            .border_1()
            .border_color(t.border)
            .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`GPU (${snap.gpus.length})`))
            .children(
              snap.gpus.map((g) => {
                const vramPct = g.memTotalMiB > 0 ? clampPct((g.memUsedMiB / g.memTotalMiB) * 100) : 0;
                return v_flex()
                  .gap(4)
                  .child(
                    h_flex()
                      .justify_between()
                      .text_size(11)
                      .child(div().text_color(t.foreground).child(`#${g.index} ${g.name}`))
                      .child(
                        div()
                          .text_color(t.muted)
                          .child(`算力 ${g.utilPct.toFixed(0)}% · 显存 ${(g.memUsedMiB / 1024).toFixed(1)}/${(g.memTotalMiB / 1024).toFixed(1)}G · ${g.tempC}°C${g.powerW ? ` · ${g.powerW.toFixed(0)}W` : ""}`)
                      )
                  )
                  .child(this.renderBar(vramPct, statusColor(vramPct, t), t, 0, null, 5));
              })
            )
        )
      )
      // Disk Row
      .when(Boolean(snap.disk), (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(12)
            .py(8)
            .gap(10)
            .items_center()
            .rounded(8)
            .bg(t.surface || t.chrome)
            .border_1()
            .border_color(t.border)
            .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`磁盘 ${snap.disk.mount}`))
            .child(div().flex_1().child(this.renderBar(snap.disk.pct, statusColor(snap.disk.pct, t), t, 0, null, 6)))
            .child(
              div()
                .text_size(11)
                .text_color(t.muted)
                .child(`${formatBytes(snap.disk.usedBytes)} / ${formatBytes(snap.disk.totalBytes)} (${snap.disk.pct.toFixed(0)}%)`)
            )
        )
      )
      // Top Processes Table
      .when(snap.procs && snap.procs.length > 0, (el) =>
        el.child(
          v_flex()
            .w_full()
            .p(10)
            .gap(4)
            .rounded(8)
            .bg(t.surface || t.chrome)
            .border_1()
            .border_color(t.border)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .child(div().text_size(12).font_semibold().text_color(t.foreground).child("热点进程 Top 6"))
                .child(
                  h_flex()
                    .gap(4)
                    .child(
                      this.chipBtn(
                        "sort-cpu",
                        "按 CPU",
                        this.sortBy === "cpu",
                        (_e, cx) => {
                          this.sortBy = "cpu";
                          try { localStorage.setItem("herdr.serverMonitor.sort", "cpu"); } catch {}
                          this.pollNow(cx, true);
                        },
                        t
                      )
                    )
                    .child(
                      this.chipBtn(
                        "sort-mem",
                        "按内存",
                        this.sortBy === "mem",
                        (_e, cx) => {
                          this.sortBy = "mem";
                          try { localStorage.setItem("herdr.serverMonitor.sort", "mem"); } catch {}
                          this.pollNow(cx, true);
                        },
                        t
                      )
                    )
                )
            )
            .child(
              h_flex()
                .px(4)
                .text_size(10.5)
                .text_color(t.dim)
                .child(div().w(58).child("PID"))
                .child(div().flex_1().min_w(0).child("进程"))
                .child(div().w(56).text_right().child(snap.os === "windows" ? "CPU(s)" : "CPU%"))
                .child(div().w(76).text_right().child("内存 RSS"))
            )
            .children(
              snap.procs.slice(0, 6).map((p, idx) =>
                h_flex()
                  .px(4)
                  .py(2)
                  .rounded(4)
                  .when(idx % 2 === 0, (r) => r.bg(withAlpha(t.raised || t.hover, "55")))
                  .text_size(11.5)
                  .child(div().w(58).text_color(t.dim).child(String(p.pid)))
                  .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.name))
                  .child(
                    div()
                      .w(56)
                      .text_right()
                      .text_color(p.cpuPct !== null && p.cpuPct >= 80 ? t.ansi3 : t.muted)
                      .child(p.cpuPct !== null ? `${p.cpuPct.toFixed(1)}%` : `${(p.cpuSec || 0).toFixed(0)}s`)
                  )
                  .child(div().w(76).text_right().text_color(t.muted).child(formatBytes(p.rssBytes)))
              )
            )
        )
      );
  }

  renderHoverPopover(machineList, snap, err, t, cx) {
    const stop = (_e, cx) => cx.stop_propagation();
    const lite = !snap && this.selected !== "__all__" && this.selected !== "__local__" ? badgeCache().get(this.selected) : null;
    const pulseColor = err ? t.ansi1 : this.polling ? t.ansi4 : t.ansi2;
    const ts = snap?.updatedAt || lite?.updatedAt || 0;
    const updatedTxt = ts
      ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : this.polling
        ? "采样中…"
        : "";

    const useCg = Boolean(snap?.cgroup && this.scope === "container");
    const cpuPct = snap ? (useCg ? snap.cgroup.cpuPct : snap.host.cpuPct) : (lite?.cpuPct ?? null);
    const cpuUsed = snap ? (useCg ? snap.cgroup.usedCores : snap.host.usedCores) : (lite?.coresUsed ?? null);
    const cpuTotal = snap ? (useCg ? snap.cgroup.cores : snap.host.cores) : (lite?.coresTotal ?? null);
    const memPct = snap ? (useCg ? snap.cgroup.mem.workingPct : snap.host.mem.pct) : (lite?.memPct ?? null);
    const memTotalPct = snap ? (useCg ? snap.cgroup.mem.totalPct : snap.host.mem.pct) : (lite?.memPct ?? 0);
    const memUsed = snap ? (useCg ? snap.cgroup.mem.workingBytes : snap.host.mem.usedBytes) : (lite?.memUsed ?? null);
    const memTotal = snap ? (useCg ? snap.cgroup.mem.totalBytes : snap.host.mem.totalBytes) : (lite?.memTotal ?? null);
    const rxBps = snap?.net ? snap.net.rxBps : (lite?.rxBps ?? null);
    const txBps = snap?.net ? snap.net.txBps : (lite?.txBps ?? null);
    const rttMs = snap?.net ? snap.net.rttMs : (lite?.rttMs ?? null);

    const cpuCol = cpuPct !== null ? statusColor(cpuPct, t) : t.dim;
    const memCol = memPct !== null ? (memPct >= 85 ? t.ansi1 : memPct >= 70 ? t.ansi3 : t.ansi4) : t.dim;
    const rCol = rttMs !== null ? rttColor(rttMs, t) : t.dim;

    const tinyTab = (id, label, active, onClick) =>
      div()
        .id(id)
        .h(20)
        .px(7)
        .flex()
        .items_center()
        .justify_center()
        .rounded(5)
        .text_size(10.5)
        .cursor_pointer()
        .on_mouse_down("left", stop)
        .when(active, (el) => el.bg(withAlpha(t.accent, "2c")).text_color(t.accent).font_semibold())
        .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(label);

    const metricLine = (label, detail, pct, color, secondaryPct = 0) =>
      v_flex()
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
                .child(div().size(5.5).rounded_full().bg(color).flex_none())
                .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(label))
            )
            .child(
              h_flex()
                .items_center()
                .gap(7)
                .when(Boolean(detail), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(detail)))
                .child(
                  div()
                    .min_w(40)
                    .text_right()
                    .text_size(12)
                    .font_semibold()
                    .text_color(color)
                    .child(pct !== null ? `${pct.toFixed(1)}%` : "--")
                )
            )
        )
        .child(this.renderBar(pct ?? 0, color, t, secondaryPct, secondaryPct > (pct ?? 0) ? withAlpha(color, "44") : null, 6));

    return v_flex()
      .id("server-monitor-hover-root")
      .track_focus(this.handle)
      .w_full()
      .rounded(12)
      .overflow_hidden()
      .border_1()
      .border_color(withAlpha(t.accent, "44"))
      .shadow_lg()
      .bg(t.popover || t.chrome)
      .text_color(t.foreground)
      .on_hover((over, cx) => onMonitorCardHover(over, cx))
      .on_mouse_down("left", stop)
      .on_mouse_down_out(() => closeMonitorHoverImmediate())
      .on_key_down((e, cx) => {
        const k = (e?.key || "").toLowerCase();
        if (k === "escape") {
          closeMonitorHoverImmediate();
          cx.stop_propagation();
        } else if (k === "r") {
          this.pollNow(cx, true);
          cx.stop_propagation();
        }
      })
      // Compact Header (matches ai-quota style)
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
              .child(div().size(7).rounded_full().bg(pulseColor).flex_none())
              .child(div().text_size(12.5).font_semibold().child("服务器监控"))
              .when(Boolean(updatedTxt), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(updatedTxt)))
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .child(
                h_flex()
                  .id("srv-hover-ref")
                  .h(22)
                  .px(7)
                  .rounded(5)
                  .items_center()
                  .bg(t.raised || t.hover)
                  .text_size(10.5)
                  .text_color(this.polling ? t.dim : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", stop)
                  .on_click((_e, cx) => this.pollNow(cx, true))
                  .child(this.polling ? "刷新中" : "刷新")
              )
              .child(
                h_flex()
                  .id("srv-hover-tab")
                  .h(22)
                  .px(7)
                  .rounded(5)
                  .items_center()
                  .bg(t.raised || t.hover)
                  .text_size(10.5)
                  .text_color(t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click(() => this.openInTab())
                  .child("详情")
              )
          )
      )
      // Compact Machine Switcher Strip
      .when(machineList.length > 0, (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(6)
            .gap(4)
            .flex_none()
            .items_center()
            .border_b(1)
            .border_color(withAlpha(t.border, "99"))
            .overflow_x_scroll()
            .children(
              machineList.map((m) =>
                tinyTab(`srv-hm-${m.key}`, m.label, this.selected === m.key, (_e, cx) => this.selectTarget(m.key, cx))
              )
            )
            .child(tinyTab("srv-hm-local", "本机", this.selected === "__local__", (_e, cx) => this.selectTarget("__local__", cx)))
        )
      )
      // Body Cards
      .child(
        v_flex()
          .w_full()
          .p(10)
          .gap(8)
          // Main Resource Card (CPU + Memory + Net + Disk)
          .child(
            v_flex()
              .w_full()
              .p(10)
              .gap(8)
              .rounded(10)
              .bg(t.surface || t.background)
              .border_1()
              .border_color(withAlpha(t.border, "cc"))
              // Scope & Uptime row
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .gap(6)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(4)
                      .when(Boolean(snap?.hasContainerQuota), (s) =>
                        s
                          .child(
                            tinyTab("srv-hscope-cg", `容器 ${snap.cgroup.cores.toFixed(0)}C`, useCg, (_e, cx) => {
                              this.scope = "container";
                              try { localStorage.setItem("herdr.serverMonitor.scope", "container"); } catch {}
                              cx.notify();
                            })
                          )
                          .child(
                            tinyTab("srv-hscope-host", `宿主机 ${snap.host.cores}C`, !useCg, (_e, cx) => {
                              this.scope = "host";
                              try { localStorage.setItem("herdr.serverMonitor.scope", "host"); } catch {}
                              cx.notify();
                            })
                          )
                      )
                      .when(!snap?.hasContainerQuota, (s) =>
                        s.child(
                          div()
                            .text_size(11)
                            .font_semibold()
                            .text_color(t.muted)
                            .child(
                              snap
                                ? `${snap.hostname} · ${snap.host.cores}C · ${formatBytes(snap.host.mem.totalBytes)}`
                                : this.selected === "__local__"
                                  ? "本机"
                                  : this.selected
                            )
                        )
                      )
                  )
                  .when(Boolean(snap?.uptimeSec), (s) =>
                    s.child(div().text_size(10.5).text_color(t.dim).child(`运行 ${formatUptime(snap.uptimeSec)}`))
                  )
              )
              .when(cpuPct === null && !err, (el) =>
                el.child(div().py(4).text_size(11.5).text_color(t.dim).child("正在采样…"))
              )
              .when(cpuPct !== null, (el) =>
                el
                  .child(
                    metricLine(
                      "CPU",
                      cpuUsed !== null && cpuTotal !== null
                        ? `${cpuUsed.toFixed(1)} / ${Number.isInteger(cpuTotal) ? cpuTotal : cpuTotal.toFixed(1)} 核${snap?.load ? ` · Load ${snap.load.m1.toFixed(1)}` : ""}`
                        : "",
                      cpuPct,
                      cpuCol
                    )
                  )
                  .child(
                    metricLine(
                      "内存",
                      memUsed !== null && memTotal !== null ? `${formatBytes(memUsed)} / ${formatBytes(memTotal)}` : "",
                      memPct,
                      memCol,
                      memTotalPct
                    )
                  )
                  .when(rxBps !== null && txBps !== null, (n) =>
                    n.child(
                      h_flex()
                        .pt(6)
                        .border_t(1)
                        .border_color(withAlpha(t.border, "88"))
                        .items_center()
                        .justify_between()
                        .gap(8)
                        .child(
                          h_flex()
                            .items_center()
                            .gap(10)
                            .child(div().text_size(11).font_medium().text_color(t.ansi6 || t.ansi2).child(`↓ ${formatRate(rxBps)}`))
                            .child(div().text_size(11).font_medium().text_color(t.ansi5 || t.ansi4).child(`↑ ${formatRate(txBps)}`))
                        )
                        .when(rttMs !== null, (r) =>
                          r.child(
                            div()
                              .px(6)
                              .py(1)
                              .rounded(999)
                              .bg(withAlpha(rCol, "24"))
                              .text_size(10)
                              .font_semibold()
                              .text_color(rCol)
                              .child(`RTT ${rttMs}ms`)
                          )
                        )
                    )
                  )
                  .when(Boolean(snap?.disk), (d) =>
                    d.child(
                      h_flex()
                        .pt(6)
                        .border_t(1)
                        .border_color(withAlpha(t.border, "88"))
                        .items_center()
                        .gap(8)
                        .child(div().text_size(11).text_color(t.muted).child(`磁盘 ${snap.disk.mount}`))
                        .child(div().flex_1().child(this.renderBar(snap.disk.pct, statusColor(snap.disk.pct, t), t, 0, null, 5)))
                        .child(
                          div()
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(`${formatBytes(snap.disk.usedBytes)} / ${formatBytes(snap.disk.totalBytes)}`)
                        )
                    )
                  )
              )
              .when(Boolean(err), (el) =>
                el.child(
                  div()
                    .px(8)
                    .py(5)
                    .rounded(6)
                    .bg(withAlpha(t.ansi1, "1c"))
                    .border_1()
                    .border_color(withAlpha(t.ansi1, "44"))
                    .text_size(11)
                    .text_color(t.ansi1)
                    .child(err)
                )
              )
          )
          // Compact GPU Card (auto-shown if server has GPUs)
          .when(Boolean(snap?.gpus?.length), (el) =>
            el.child(
              v_flex()
                .w_full()
                .p(10)
                .gap(6)
                .rounded(10)
                .bg(t.surface || t.background)
                .border_1()
                .border_color(withAlpha(t.border, "cc"))
                .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(`GPU (${snap.gpus.length})`))
                .children(
                  snap.gpus.slice(0, 4).map((g) => {
                    const vramPct = g.memTotalMiB > 0 ? clampPct((g.memUsedMiB / g.memTotalMiB) * 100) : 0;
                    return v_flex()
                      .gap(3)
                      .child(
                        h_flex()
                          .justify_between()
                          .text_size(10.5)
                          .child(div().text_color(t.foreground).child(`#${g.index} ${g.name}`))
                          .child(div().text_color(t.muted).child(`${g.utilPct.toFixed(0)}% · ${(g.memUsedMiB / 1024).toFixed(1)}/${(g.memTotalMiB / 1024).toFixed(0)}G · ${g.tempC}°C`))
                      )
                      .child(this.renderBar(vramPct, statusColor(vramPct, t), t, 0, null, 4));
                  })
                )
            )
          )
          // Compact Top 4 Processes Card
          .when(Boolean(snap?.procs?.length), (el) =>
            el.child(
              v_flex()
                .w_full()
                .p(10)
                .gap(4)
                .rounded(10)
                .bg(t.surface || t.background)
                .border_1()
                .border_color(withAlpha(t.border, "cc"))
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("热点进程"))
                    .child(
                      h_flex()
                        .gap(3)
                        .child(
                          tinyTab("srv-hsort-cpu", "CPU", this.sortBy === "cpu", (_e, cx) => {
                            this.sortBy = "cpu";
                            try { localStorage.setItem("herdr.serverMonitor.sort", "cpu"); } catch {}
                            this.pollNow(cx, true);
                          })
                        )
                        .child(
                          tinyTab("srv-hsort-mem", "内存", this.sortBy === "mem", (_e, cx) => {
                            this.sortBy = "mem";
                            try { localStorage.setItem("herdr.serverMonitor.sort", "mem"); } catch {}
                            this.pollNow(cx, true);
                          })
                        )
                    )
                )
                .children(
                  snap.procs.slice(0, 4).map((p, idx) =>
                    h_flex()
                      .px(4)
                      .py(2)
                      .rounded(4)
                      .when(idx % 2 === 0, (r) => r.bg(withAlpha(t.raised || t.hover, "55")))
                      .text_size(11)
                      .gap(6)
                      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(p.name))
                      .child(
                        div()
                          .w(44)
                          .text_right()
                          .text_color(p.cpuPct !== null && p.cpuPct >= 80 ? t.ansi3 : t.muted)
                          .child(p.cpuPct !== null ? `${p.cpuPct.toFixed(1)}%` : `${(p.cpuSec || 0).toFixed(0)}s`)
                      )
                      .child(div().w(62).text_right().text_color(t.dim).child(formatBytes(p.rssBytes)))
                  )
                )
            )
          )
      );
  }

  render(cx) {
    const t = theme();
    const machineList = discoverMachines();
    const snap = this.selected !== "__all__" ? this.samples.get(this.selected) : null;
    const err = this.selected !== "__all__" ? this.errors.get(this.selected) : null;
    if (this.isHoverPopover) {
      return this.renderHoverPopover(machineList, snap, err, t, cx);
    }
    const pulseColor = this.paused ? t.ansi3 : err ? t.ansi1 : this.polling ? t.ansi4 : t.ansi2;
    const updatedTxt = snap?.updatedAt
      ? new Date(snap.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "";

    return v_flex()
      .id("server-monitor-root")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .overflow_hidden()
      .on_key_down((e, cx) => {
        const k = (e?.key || "").toLowerCase();
        if (k === "r") this.pollNow(cx, true);
        else if (k === " ") {
          this.paused = !this.paused;
          cx.notify();
        }
      })
      // Header
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(8)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .gap(7)
              .child(div().size(8).rounded(4).bg(pulseColor))
              .child(div().text_size(13).font_semibold().text_color(t.foreground).child("服务器监控"))
              .when(Boolean(updatedTxt), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(updatedTxt)))
          )
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .child(this.chipBtn("srv-int", `${this.intervalMs / 1000}s`, false, (_e, cx) => this.cycleInterval(cx), t))
              .child(
                this.chipBtn(
                  "srv-pause",
                  this.paused ? "继续" : "暂停",
                  this.paused,
                  (_e, cx) => {
                    this.paused = !this.paused;
                    if (!this.paused) this.pollNow(cx, true);
                    else cx.notify();
                  },
                  t
                )
              )
              .child(this.chipBtn("srv-ref", "刷新", false, (_e, cx) => this.pollNow(cx, true), t))
              .when(this.isOverlay, (el) => el.child(this.chipBtn("srv-tab", "标签", false, () => this.openInTab(), t)))
              .when(!this.isOverlay, (el) => el.child(this.chipBtn("srv-flt", "浮窗", false, () => this.openFloating(), t)))
          )
      )
      // Machine Tabs Strip
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(7)
          .gap(5)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .overflow_x_scroll()
          .when(machineList.length > 1, (el) =>
            el.child(this.chipBtn("srv-m-all", `全部 (${machineList.length})`, this.selected === "__all__", (_e, cx) => this.selectTarget("__all__", cx), t))
          )
          .children(
            machineList.map((m) =>
              this.chipBtn(`srv-m-${m.key}`, m.label, this.selected === m.key, (_e, cx) => this.selectTarget(m.key, cx), t)
            )
          )
          .child(this.chipBtn("srv-m-local", "本机", this.selected === "__local__", (_e, cx) => this.selectTarget("__local__", cx), t))
      )
      // Scrollable Body
      .child(
        v_flex()
          .id("srv-body-scroll")
          .flex_1()
          .min_h(0)
          .w_full()
          .overflow_scroll()
          .p(12)
          .child(this.selected === "__all__" ? this.renderAllOverview(machineList, t, cx) : this.renderDetail(snap, err, t, cx))
      );
  }
}
