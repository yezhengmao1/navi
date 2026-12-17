// Herdr Share: share a Space or selected Agent Sessions (zero SSH keys, zero TTY conflicts)
// via Relay Web Workbench (/ui) or native official herdr-app Mux.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, home, spaces, panes, agents, theme, props, closeOverlay, checking, window as appWindow } from "herdr";

function candidateBins() {
  const isWin = appWindow?.()?.platform === "windows" || /^[a-z]:/i.test(home());
  const h = home().replace(/\\/g, "/");
  if (isWin) {
    return [
      `${h}/.config/herdr-share/bin/hc.exe`,
      `${h}/.config/herdr-share/bin/herdr-share.exe`,
      "herdr-share.exe",
      "herdr-share",
    ];
  }
  return [
    `${h}/.config/herdr-share/bin/hc`,
    `${h}/.config/herdr-share/bin/herdr-share`,
    "herdr-share",
  ];
}

export default class HerdrShare extends View {
  init(_props, cx) {
    this.tab = "share"; // "share" | "join"
    this.bin = null;
    this.status = null;
    this.busy = false;
    this.notice = null; // { kind: "ok" | "err", text: string }
    this.copied = "";

    const allSpaces = spaces() ?? [];
    const active = allSpaces.find((s) => s.active) ?? allSpaces[0] ?? null;
    this.selectedSpaceId = active?.id ?? "";
    this.selectedTerminals = null; // null => whole Space; Set<string> => explicit session subset
    this.mode = "control"; // "control" | "view" | "full"

    // Share tab inputs
    this.relayInput = InputState.new({ placeholder: "http://10.x.x.x:17890 或 https://relay.company.internal" });
    this.relayURL = "http://127.0.0.1:17890";
    this.relayInput.set_value(this.relayURL);
    this.relayInput.on("change", (_e, cx) => {
      this.relayURL = this.relayInput.value();
      cx.notify();
    });

    // Join tab inputs
    this.joinManual = false;
    this.inviteInput = InputState.new({ placeholder: "粘贴邀请码 herdr-share://..." });
    this.inviteText = "";
    this.inviteInput.on("change", (_e, cx) => {
      this.inviteText = this.inviteInput.value();
      cx.notify();
    });
    this.inviteInput.on("submit", (_e, cx) => this.doJoin(cx));

    this.joinRelayInput = InputState.new({ placeholder: "Relay 服务器地址，如 http://10.x.x.x:17890" });
    this.joinRelay = "";
    this.joinRelayInput.on("change", (_e, cx) => {
      this.joinRelay = this.joinRelayInput.value();
      cx.notify();
    });

    this.joinShareIdInput = InputState.new({ placeholder: "Share ID，如 s_a1b2c3..." });
    this.joinShareId = "";
    this.joinShareIdInput.on("change", (_e, cx) => {
      this.joinShareId = this.joinShareIdInput.value();
      cx.notify();
    });

    this.joinTokenInput = InputState.new({ placeholder: "Guest Token，如 gt_..." });
    this.joinToken = "";
    this.joinTokenInput.on("change", (_e, cx) => {
      this.joinToken = this.joinTokenInput.value();
      cx.notify();
    });

    this.aliasInput = InputState.new({ placeholder: "侧边栏显示名（可选，默认 share-空间名）" });
    this.aliasText = "";
    this.aliasInput.on("change", (_e, cx) => {
      this.aliasText = this.aliasInput.value();
      cx.notify();
    });

    this.handle = cx.focus_handle();

    if (!checking()) {
      cx.spawn(async (cx) => {
        await this.refreshStatus();
        cx.notify();
      });
      cx.timer.every(4000, (cx) => {
        if (this.busy) return;
        cx.spawn(async (cx) => {
          await this.refreshStatus(true);
          cx.notify();
        });
      });
    }
  }

  async runShareBin(args) {
    const candidates = this.bin ? [this.bin] : candidateBins();
    let lastErr = "未找到 herdr-share 可执行文件";
    for (const cmd of candidates) {
      try {
        const r = await exec(cmd, args, { timeout: 20000 });
        this.bin = cmd;
        if (r.code !== 0) {
          const msg = (r.stderr || r.stdout || `exit ${r.code}`).trim();
          throw new Error(msg);
        }
        return JSON.parse((r.stdout || "{}").trim() || "{}");
      } catch (e) {
        lastErr = String(e?.message || e);
        if (this.bin === cmd) {
          throw new Error(lastErr);
        }
      }
    }
    throw new Error(lastErr);
  }

  async refreshStatus(silent = false) {
    try {
      const st = await this.runShareBin(["status", "--json"]);
      this.status = st;
      if (!silent && st?.config?.default_relay && this.relayURL === "http://127.0.0.1:17890") {
        this.relayURL = st.config.default_relay;
        this.relayInput.set_value(this.relayURL);
      }
      if (!silent && st?.config?.default_relay && !this.joinRelay) {
        this.joinRelay = st.config.default_relay;
        this.joinRelayInput.set_value(this.joinRelay);
      }
    } catch (e) {
      if (!silent) this.notice = { kind: "err", text: String(e?.message || e) };
    }
  }

  setRelayURL(url, cx) {
    this.relayURL = url;
    this.relayInput.set_value(url);
    cx.notify();
  }

  toggleLocalRelay(cx) {
    if (this.busy) return;
    const alive = Boolean(this.status?.local_relay?.alive);
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (alive) {
          await this.runShareBin(["relay-stop"]);
          this.notice = { kind: "ok", text: "本机 Relay 已停止" };
        } else {
          const res = await this.runShareBin(["relay-bg", "--listen", "0.0.0.0:17890"]);
          const preferred = (res.lan_urls && res.lan_urls[0]) || res.url || "http://127.0.0.1:17890";
          this.relayURL = preferred;
          this.relayInput.set_value(preferred);
          this.notice = { kind: "ok", text: `本机 Relay 已启动: ${preferred}` };
        }
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  sessionsForSpace(sp) {
    if (!sp) return [];
    const tabIds = new Set((sp.tabs ?? []).map((tb) => tb.id));
    const agentByAddr = new Map((agents() ?? []).map((a) => [a.address, a]));
    const out = [];
    const seen = new Set();
    for (const p of panes() ?? []) {
      if (!p.terminal || !tabIds.has(p.tab) || seen.has(p.terminal)) continue;
      seen.add(p.terminal);
      const ag = agentByAddr.get(p.terminal);
      const shortId = p.terminal.includes("/") ? p.terminal.split("/").pop() : p.terminal;
      const rawTitle = ag?.pane_name || p.name || ag?.title || p.title || shortId;
      const cleanLabel = String(rawTitle).replace(/^π\s*-\s*/, "").trim() || shortId;
      out.push({
        terminal: p.terminal,
        shortId,
        label: cleanLabel,
        status: ag?.status || p.status || "idle",
        app: ag?.app || p.app || "",
      });
    }
    return out;
  }

  toggleSession(terminal, allSessions, cx) {
    if (this.selectedTerminals === null) {
      // Transition from "all" -> explicit Set without the clicked item
      const next = new Set(allSessions.map((s) => s.terminal));
      next.delete(terminal);
      this.selectedTerminals = next;
    } else {
      const next = new Set(this.selectedTerminals);
      if (next.has(terminal)) next.delete(terminal);
      else next.add(terminal);
      this.selectedTerminals = next.size === allSessions.length ? null : next;
    }
    cx.notify();
  }

  startShare(cx) {
    if (this.busy) return;
    const sp = (spaces() ?? []).find((s) => s.id === this.selectedSpaceId);
    if (!sp) {
      this.notice = { kind: "err", text: "请先选择一个 Space" };
      cx.notify();
      return;
    }
    const relay = this.relayURL.trim();
    if (!relay) {
      this.notice = { kind: "err", text: "请填写 Relay 服务器地址（或先点右侧启动本机 Relay）" };
      cx.notify();
      return;
    }
    const allSessions = this.sessionsForSpace(sp);
    let chosenTerms = [];
    if (this.selectedTerminals !== null) {
      chosenTerms = allSessions.filter((s) => this.selectedTerminals.has(s.terminal)).map((s) => s.terminal);
      if (chosenTerms.length === 0) {
        this.notice = { kind: "err", text: "请至少勾选一个要分享的会话（或点击「全选」）" };
        cx.notify();
        return;
      }
      if (chosenTerms.length === allSessions.length) {
        chosenTerms = []; // whole space
      }
    }
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["host-start", "--relay", relay, "--space", sp.id, "--mode", this.mode];
        if (sp.machine) args.push("--machine", sp.machine);
        if (sp.name) args.push("--label", sp.name);
        if (chosenTerms.length > 0) args.push("--terminals", chosenTerms.join(","));
        const res = await this.runShareBin(args);
        const primaryLink = res.web_url || res.invite || "";
        if (primaryLink) {
          cx.write_to_clipboard(primaryLink);
          this.copied = primaryLink;
        }
        const scopeDesc = chosenTerms.length > 0 ? `（已选 ${chosenTerms.length} 个会话）` : "（整个 Space）";
        this.notice = {
          kind: "ok",
          text: `已开始分享「${res.space_name || sp.name}」${scopeDesc}，网页操作链接已复制！同事浏览器直接打开即可`,
        };
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  stopShare(shareId, guestId, cx) {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["host-stop", "--share-id", shareId];
        if (guestId) args.push("--guest-id", guestId);
        await this.runShareBin(args);
        this.notice = { kind: "ok", text: guestId ? `已踢出访客 ${guestId}` : "已停止分享" };
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  doJoin(cx) {
    if (this.busy) return;
    const args = ["join"];
    if (!this.joinManual) {
      const inv = this.inviteText.trim();
      if (!inv) {
        this.notice = { kind: "err", text: "请粘贴邀请码 herdr-share://..." };
        cx.notify();
        return;
      }
      args.push("--invite", inv);
    } else {
      const r = this.joinRelay.trim();
      const s = this.joinShareId.trim();
      const tok = this.joinToken.trim();
      if (!r || !s || !tok) {
        this.notice = { kind: "err", text: "请填写完整的 Relay 地址、Share ID 和 Token" };
        cx.notify();
        return;
      }
      args.push("--relay", r, "--share-id", s, "--token", tok);
    }
    if (this.aliasText.trim()) args.push("--alias", this.aliasText.trim());

    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await this.runShareBin(args);
        this.inviteText = "";
        this.inviteInput.set_value("");
        this.aliasText = "";
        this.aliasInput.set_value("");
        const hint = res.mux_installed
          ? `已加入「${res.alias}」，1 秒内将出现在左侧边栏`
          : `已保存「${res.alias}」，请先点上方「启用 Mux 接入」并重启一次 herdr-app`;
        this.notice = { kind: "ok", text: hint };
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  doLeave(alias, cx) {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.runShareBin(["leave", "--alias", alias]);
        this.notice = { kind: "ok", text: `已断开「${alias}」` };
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  installMux(cx) {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.runShareBin(["install-mux"]);
        this.notice = { kind: "ok", text: "Mux 已配置完成！请关闭并重新打开 herdr-app 一次生效。" };
        await this.refreshStatus(true);
      } catch (e) {
        this.notice = { kind: "err", text: String(e?.message || e) };
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  key(e, cx) {
    if (e.key === "escape") {
      this.close();
      cx.stop_propagation();
    }
  }

  inputBox(t, state) {
    return Input.new(state)
      .w_full()
      .h(32)
      .px(10)
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.input)
      .bg(t.background)
      .text_size(12.5)
      .text_color(t.foreground);
  }

  pill(t, id, label, active, onClick) {
    return div()
      .id(id)
      .px(10)
      .h(26)
      .flex()
      .items_center()
      .rounded(6)
      .text_size(12)
      .cursor_pointer()
      .bg(active ? t.solid : t.raised)
      .text_color(active ? t.solid_foreground : t.muted)
      .hover((s) => s.opacity(0.9))
      .on_click(onClick)
      .child(label);
  }

  renderShareTab(t) {
    const spList = (spaces() ?? []).filter((s) => !String(s.machine ?? "").startsWith("share-"));
    const selectedSp = spList.find((s) => s.id === this.selectedSpaceId) ?? spList[0] ?? null;
    const spSessions = this.sessionsForSpace(selectedSp);
    const localRelay = this.status?.local_relay;
    const hosts = this.status?.hosts ?? [];
    const lanUrls = localRelay?.lan_urls ?? [];
    const statusColor = (st) => ({ working: t.working, blocked: t.blocked, done: t.done, idle: t.idle }[st] || t.dim);

    return v_flex()
      .gap(12)
      // Relay server URL + local relay toggle
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(11.5).font_medium().text_color(t.dim).child("1. Relay 服务器地址（自带网页操作工作台 /ui，同事浏览器零安装打开）"))
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .child(div().flex_1().min_w(0).child(this.inputBox(t, this.relayInput)))
              .child(
                div()
                  .id("hs-toggle-relay")
                  .h(32)
                  .px(10)
                  .flex()
                  .items_center()
                  .rounded(7)
                  .border_1()
                  .border_color(localRelay?.alive ? t.ansi2 : t.border)
                  .bg(t.raised)
                  .text_size(12)
                  .text_color(localRelay?.alive ? t.ansi2 : t.foreground)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => this.toggleLocalRelay(cx))
                  .child(localRelay?.alive ? "● 停止本机 Relay" : "启动本机 Relay"),
              ),
          )
          .when(Boolean(localRelay?.alive && lanUrls.length > 0), (el) =>
            el.child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().text_size(11).text_color(t.dim).child("本机内网地址:"))
                .children(
                  lanUrls.slice(0, 3).map((u, idx) =>
                    div()
                      .id(`hs-lan-${idx}`)
                      .px(7)
                      .py(2)
                      .rounded(5)
                      .bg(t.raised)
                      .text_size(11)
                      .text_color(t.accent)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.setRelayURL(u, cx))
                      .child(u),
                  ),
                ),
            ),
          ),
      )
      // Space selector + per-session picker
      .child(
        v_flex()
          .gap(6)
          .child(div().text_size(11.5).font_medium().text_color(t.dim).child("2. 选择要分享的 Space 与具体会话（未勾选的会话与 SSH key 完全隔离）"))
          .child(
            v_flex()
              .id("hs-spaces")
              .max_h(112)
              .overflow_y_scroll()
              .gap(4)
              .children(
                spList.map((sp) => {
                  const selected = sp.id === this.selectedSpaceId;
                  return h_flex()
                    .id(`hs-sp-${sp.id}`)
                    .h(30)
                    .px(10)
                    .gap(8)
                    .items_center()
                    .rounded(7)
                    .border_1()
                    .border_color(selected ? t.accent : t.border)
                    .bg(selected ? t.raised : t.background)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      if (this.selectedSpaceId !== sp.id) {
                        this.selectedSpaceId = sp.id;
                        this.selectedTerminals = null;
                      }
                      cx.notify();
                    })
                    .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(sp.name || sp.id))
                    .child(div().text_size(11.5).text_color(t.dim).child(sp.machine ? `@ ${sp.machine}` : "@ This computer"))
                    .child(div().flex_1())
                    .child(div().text_size(11).text_color(selected ? t.accent : t.dim).child(selected ? "✓ 已选" : `${sp.tabs?.length ?? 0} tabs`));
                }),
              ),
          )
          .when(spSessions.length > 0, (el) =>
            el.child(
              v_flex()
                .p(8)
                .gap(6)
                .rounded(7)
                .bg(t.background)
                .border_1()
                .border_color(t.border)
                .child(
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(
                      div()
                        .text_size(11)
                        .text_color(t.dim)
                        .child(
                          this.selectedTerminals === null
                            ? `暴露会话: 全部 (${spSessions.length})`
                            : `暴露会话: 已勾 ${spSessions.filter((s) => this.selectedTerminals.has(s.terminal)).length} / ${spSessions.length}`,
                        ),
                    )
                    .child(div().flex_1())
                    .child(
                      div()
                        .id("hs-sess-all")
                        .px(7)
                        .py(1)
                        .rounded(4)
                        .bg(this.selectedTerminals === null ? t.solid : t.raised)
                        .text_size(10.5)
                        .text_color(this.selectedTerminals === null ? t.solid_foreground : t.muted)
                        .cursor_pointer()
                        .on_click((_e, cx) => {
                          this.selectedTerminals = null;
                          cx.notify();
                        })
                        .child("全选"),
                    ),
                )
                .child(
                  v_flex()
                    .id("hs-sessions")
                    .max_h(190)
                    .overflow_y_scroll()
                    .gap(4)
                    .children(
                      (() => {
                        const rows = [];
                        for (let i = 0; i < spSessions.length; i += 2) {
                          const pair = spSessions.slice(i, i + 2);
                          rows.push(
                            h_flex()
                              .gap(5)
                              .children(
                                pair.map((s) => {
                                  const checked = this.selectedTerminals === null || this.selectedTerminals.has(s.terminal);
                                  return h_flex()
                                    .id(`hs-term-${s.shortId}`)
                                    .flex_1()
                                    .min_w(0)
                                    .h(28)
                                    .px(8)
                                    .gap(6)
                                    .items_center()
                                    .rounded(5)
                                    .bg(checked ? t.raised : t.background)
                                    .border_1()
                                    .border_color(checked ? t.accent + "66" : t.border)
                                    .cursor_pointer()
                                    .hover((st) => st.bg(t.hover))
                                    .on_click((_e, cx) => this.toggleSession(s.terminal, spSessions, cx))
                                    .child(div().text_size(11.5).text_color(checked ? t.accent : t.dim).child(checked ? "☑" : "☐"))
                                    .child(div().w(7).h(7).rounded(4).bg(statusColor(s.status)))
                                    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(checked ? t.foreground : t.muted).child(s.label))
                                    .child(div().text_size(10.5).text_color(t.dim).child(s.shortId));
                                }),
                              ),
                          );
                        }
                        return rows;
                      })(),
                    ),
                ),
            ),
          ),
      )
      // Permission mode + Start button
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().text_size(11.5).text_color(t.dim).child("3. 权限:"))
          .child(this.pill(t, "hs-mode-ctrl", "操控 (推荐)", this.mode === "control", (_e, cx) => { this.mode = "control"; cx.notify(); }))
          .child(this.pill(t, "hs-mode-view", "只读观摩", this.mode === "view", (_e, cx) => { this.mode = "view"; cx.notify(); }))
          .child(this.pill(t, "hs-mode-full", "完全操控", this.mode === "full", (_e, cx) => { this.mode = "full"; cx.notify(); }))
          .child(div().flex_1())
          .child(
            div()
              .id("hs-start")
              .h(30)
              .px(14)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12.5)
              .font_medium()
              .cursor_pointer()
              .when(this.busy, (el) => el.opacity(0.5))
              .on_click((_e, cx) => this.startShare(cx))
              .child(this.busy ? "处理中..." : "开始分享"),
          ),
      )
      // Active shares list
      .when(hosts.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(6)
            .pt(4)
            .border_t(1)
            .border_color(t.border)
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child(`正在分享 (${hosts.length})`))
            .children(
              hosts.map((h) => {
                const scopeTag = Array.isArray(h.terminals) && h.terminals.length > 0 ? `${h.terminals.length} 个会话` : "整个 Space";
                return v_flex()
                  .id(`hs-host-${h.share_id}`)
                  .p(10)
                  .gap(6)
                  .rounded(8)
                  .bg(t.background)
                  .border_1()
                  .border_color(t.border)
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(div().text_size(13).font_semibold().text_color(t.foreground).child(h.space_name || h.space_id))
                      .child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.accent).child(h.mode))
                      .child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(scopeTag))
                      .child(div().text_size(11).text_color(t.dim).child(`${h.guests?.length ?? 0} 人在线`))
                      .child(div().flex_1())
                      .when(Boolean(h.web_url), (row) =>
                        row.child(
                          div()
                            .id(`hs-web-${h.share_id}`)
                            .px(8)
                            .py(3)
                            .rounded(6)
                            .bg(t.solid)
                            .text_size(11.5)
                            .text_color(t.solid_foreground)
                            .cursor_pointer()
                            .hover((s) => s.opacity(0.9))
                            .on_click((_e, cx) => {
                              cx.write_to_clipboard(h.web_url);
                              this.copied = h.web_url;
                              this.notice = { kind: "ok", text: "网页操作链接已复制，发给同事浏览器打开即可" };
                              cx.notify();
                            })
                            .child(this.copied === h.web_url ? "已复制网页" : "复制网页链接"),
                        ),
                      )
                      .child(
                        div()
                          .id(`hs-copy-${h.share_id}`)
                          .px(8)
                          .py(3)
                          .rounded(6)
                          .bg(t.raised)
                          .text_size(11.5)
                          .text_color(t.foreground)
                          .cursor_pointer()
                          .hover((s) => s.bg(t.hover))
                          .on_click((_e, cx) => {
                            cx.write_to_clipboard(h.invite);
                            this.copied = h.invite;
                            this.notice = { kind: "ok", text: "Herdr 客户端邀请码已复制" };
                            cx.notify();
                          })
                          .child(this.copied === h.invite ? "已复制码" : "Herdr 码"),
                      )
                      .child(
                        div()
                          .id(`hs-stop-${h.share_id}`)
                          .px(8)
                          .py(3)
                          .rounded(6)
                          .bg(t.blocked + "22")
                          .text_size(11.5)
                          .text_color(t.blocked)
                          .cursor_pointer()
                          .hover((s) => s.opacity(0.85))
                          .on_click((_e, cx) => this.stopShare(h.share_id, "", cx))
                          .child("停止"),
                      ),
                  )
                  .child(div().text_size(11).text_color(t.dim).truncate().child(h.web_url || `Relay: ${h.relay_url}  ·  ID: ${h.share_id}`))
                  .when(Boolean(h.guests && h.guests.length > 0), (box) =>
                    box.child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .children(
                          h.guests.map((g) =>
                            h_flex()
                              .id(`hs-guest-${g.guest_id}`)
                              .px(7)
                              .py(2)
                              .gap(6)
                              .rounded(5)
                              .bg(t.raised)
                              .text_size(11)
                              .child(div().text_color(t.foreground).child(g.name || g.guest_id))
                              .child(
                                div()
                                  .id(`hs-kick-${g.guest_id}`)
                                  .text_color(t.blocked)
                                  .cursor_pointer()
                                  .on_click((_e, cx) => this.stopShare(h.share_id, g.guest_id, cx))
                                  .child("×"),
                              ),
                          ),
                        ),
                    ),
                  );
              }),
            ),
        ),
      );
  }

  renderJoinTab(t) {
    const joins = this.status?.joins ?? [];
    const muxOK = Boolean(this.status?.mux_installed);

    return v_flex()
      .gap(12)
      .when(Boolean(this.status && !muxOK), (el) =>
        el.child(
          h_flex()
            .p(10)
            .gap(10)
            .items_center()
            .rounded(8)
            .bg(t.blocked + "16")
            .border_1()
            .border_color(t.blocked + "44")
            .child(
              v_flex()
                .flex_1()
                .gap(2)
                .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("首次加入共享空间需启用 Mux 核心"))
                .child(div().text_size(11.5).text_color(t.muted).child("自动保留你原有的本地与 SSH 机器，启用后重开一次 herdr-app 生效。")),
            )
            .child(
              div()
                .id("hs-install-mux")
                .px(10)
                .h(28)
                .flex()
                .items_center()
                .rounded(6)
                .bg(t.solid)
                .text_color(t.solid_foreground)
                .text_size(12)
                .cursor_pointer()
                .on_click((_e, cx) => this.installMux(cx))
                .child("一键启用 Mux"),
            ),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(this.pill(t, "hs-jm-inv", "粘贴邀请码", !this.joinManual, (_e, cx) => { this.joinManual = false; cx.notify(); }))
          .child(this.pill(t, "hs-jm-man", "手动填 Relay + Token", this.joinManual, (_e, cx) => { this.joinManual = true; cx.notify(); })),
      )
      .when(!this.joinManual, (el) =>
        el.child(
          v_flex()
            .gap(6)
            .child(div().text_size(11.5).text_color(t.dim).child("邀请码（内置 Relay 服务器地址 + Share ID + Token）"))
            .child(this.inputBox(t, this.inviteInput)),
        ),
      )
      .when(this.joinManual, (el) =>
        el.child(
          v_flex()
            .gap(6)
            .child(this.inputBox(t, this.joinRelayInput))
            .child(h_flex().gap(8).child(div().flex_1().child(this.inputBox(t, this.joinShareIdInput))).child(div().flex_1().child(this.inputBox(t, this.joinTokenInput)))),
        ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().flex_1().child(this.inputBox(t, this.aliasInput)))
          .child(
            div()
              .id("hs-do-join")
              .h(32)
              .px(16)
              .flex()
              .items_center()
              .rounded(7)
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .text_size(12.5)
              .font_medium()
              .cursor_pointer()
              .when(this.busy, (el) => el.opacity(0.5))
              .on_click((_e, cx) => this.doJoin(cx))
              .child(this.busy ? "连接中..." : "加入空间"),
          ),
      )
      .when(joins.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(6)
            .pt(4)
            .border_t(1)
            .border_color(t.border)
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child(`已加入的共享空间 (${joins.length})`))
            .children(
              joins.map((j) =>
                h_flex()
                  .id(`hs-join-${j.alias}`)
                  .px(10)
                  .py(8)
                  .gap(8)
                  .items_center()
                  .rounded(8)
                  .bg(t.background)
                  .border_1()
                  .border_color(t.border)
                  .child(div().text_size(13).font_medium().text_color(t.foreground).child(j.alias))
                  .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(`${j.relay_url} · ${j.share_id}`))
                  .child(
                    div()
                      .id(`hs-leave-${j.alias}`)
                      .px(8)
                      .py(3)
                      .rounded(6)
                      .bg(t.raised)
                      .text_size(11.5)
                      .text_color(t.blocked)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover))
                      .on_click((_e, cx) => this.doLeave(j.alias, cx))
                      .child("断开"),
                  ),
              ),
            ),
        ),
      );
  }

  render() {
    const t = theme();
    return v_flex()
      .id("herdr-share")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .w_full()
      .p(18)
      .gap(14)
      .bg(t.popover)
      .text_color(t.foreground)
      // Header
      .child(
        h_flex()
          .items_center()
          .gap(10)
          .child(div().flex_1().text_size(15).font_semibold().child("Herdr Share · 空间共享"))
          .child(this.pill(t, "hs-tab-share", "分享我的 Space", this.tab === "share", (_e, cx) => { this.tab = "share"; cx.notify(); }))
          .child(this.pill(t, "hs-tab-join", "加入他人分享", this.tab === "join", (_e, cx) => { this.tab = "join"; cx.notify(); }))
          .child(
            div()
              .id("hs-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      // Notice banner
      .when(Boolean(this.notice), (el) =>
        el.child(
          div()
            .px(10)
            .py(7)
            .rounded(7)
            .bg(this.notice.kind === "err" ? t.blocked + "1a" : t.ansi2 + "1a")
            .border_1()
            .border_color(this.notice.kind === "err" ? t.blocked + "55" : t.ansi2 + "55")
            .text_size(12)
            .text_color(this.notice.kind === "err" ? t.blocked : t.ansi2)
            .child(this.notice.text),
        ),
      )
      .child(this.tab === "share" ? this.renderShareTab(t) : this.renderJoinTab(t));
  }
}
