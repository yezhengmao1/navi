// Pi Swarm Board: manage & inspect remote Pi agent swarms in Herdr.
// Left: members + start-in-focused-pi launcher | Middle: live JSONL session | Right: shared @mention board.

import { View, div, list } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  terminals,
  exec,
  hc,
  theme,
  settings,
  props,
  run,
  openOverlay,
  closeOverlay,
  checking,
  window as appWindow,
} from "herdr";
import { withAlpha } from "./highlight.js";
import { parseBoardLines, parseSessionChunk } from "./session.js";
import { icon, iconButton, keyFooter, pill, spinner } from "./chrome.js";

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const on =
    f?.pane === null && f.terminal
      ? f.terminal.includes("/")
        ? f.terminal.split("/")[0]
        : null
      : space?.machine ?? null;
  return {
    on,
    spaceId: space?.id ?? "",
    spaceName: space?.name ?? "",
  };
}

function fullAddr(addr, on) {
  if (!addr) return "";
  if (on && !addr.includes("/")) return `${on}/${addr}`;
  return addr;
}

function formatTime(ts) {
  if (!ts || typeof ts !== "string") return "";
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(ts);
  return m ? m[1] : ts.slice(0, 8);
}

function statusMeta(liveTerm, member, t) {
  if (member?.status === "killed") {
    return { label: "killed", color: t.dim };
  }
  if (!liveTerm || liveTerm.state !== "live") {
    return { label: liveTerm?.state || "offline", color: t.dim };
  }
  const st = liveTerm.status || "idle";
  if (st === "working") return { label: "working", color: t.working };
  if (st === "blocked") return { label: "blocked", color: t.blocked };
  if (st === "done") return { label: "done", color: t.done };
  return { label: "idle", color: t.idle ?? t.ansi2 };
}

function parseMentions(text) {
  const matches = [...text.matchAll(/@([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
  const uniq = Array.from(new Set(matches));
  return uniq.length > 0 ? uniq : ["coordinator"];
}

export default class SwarmBoard extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    if (!checking() && this.given.overlay) {
      this.redirected = true;
      const space = spaces().find((s) => s.active);
      const tabIds = new Set((space?.tabs ?? []).map((t) => t.id));
      const existing = panes().find((p) => p.mod === "swarm-board" && tabIds.has(p.tab));
      if (existing) run("tab.select", { id: existing.tab });
      else run("tab.new", { name: "Swarm", mod: "swarm-board" });
      closeOverlay(this.given.overlay);
      return;
    }
    this.handle = cx.focus_handle();
    this.on = location().on;

    this.swarms = [];
    this.selectedSwarmId = null;
    this.selectedMemberName = "coordinator";
    this.showPicker = false;

    this.board = [];
    this.messages = [];
    this.sessionFilePath = "";

    this.fetchingList = false;
    this.fetchingDetail = false;
    this.busySend = false;
    this.busyLaunch = false;
    this.confirmKillAddr = null;
    this.confirmKillUntil = 0;

    this.notice = null; // { kind: "ok" | "err" | "info", text: string }
    this.error = null;
    this.typing = false;

    this.goalInput = InputState.new({ placeholder: "输入任务目标，在当前聚焦 Pi 启动 /swarm…" });
    this.goalText = "";
    this.goalInput.on("change", (_e, cx) => {
      this.goalText = this.goalInput.value();
      cx.notify();
    });
    this.goalInput.on("submit", (_e, cx) => this.launchFromGoal(cx));
    this.goalInput.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.goalInput.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });

    this.boardInput = TextareaState.new({ placeholder: "@coordinator … (Enter 发送 · Shift+Enter 换行)", rows: 2 });
    this.boardText = "";
    this.boardInput.on("change", (_e, cx) => {
      this.boardText = this.boardInput.value();
      cx.notify();
    });
    this.boardInput.on("submit", (_e, cx) => this.postToBoard(cx));
    this.boardInput.on("focus", (_e, cx) => {
      this.typing = true;
      cx.notify();
    });
    this.boardInput.on("blur", (_e, cx) => {
      this.typing = false;
      cx.notify();
    });

    this.handle.focus();
    if (!checking()) {
      this.fetchSwarms(cx, true);
      this.pollCount = 0;
      this.lastBoardSig = "";
      this.lastSessSig = "";
      this.wasPaused = false;
      cx.timer.every(2000, (cx) => {
        if (windowHidden() || !this.isOwnTabActive()) {
          this.wasPaused = true;
          return;
        }
        const resumed = this.wasPaused;
        this.wasPaused = false;
        const curOn = location().on;
        if (curOn !== this.on) {
          this.on = curOn;
          this.swarms = [];
          this.selectedSwarmId = null;
          this.board = [];
          this.messages = [];
          this.lastBoardSig = "";
          this.lastSessSig = "";
          this.lastSwarmsRaw = "";
          this.fetchSwarms(cx, true);
          return;
        }
        if (!this.on) return;
        this.pollCount = (this.pollCount + 1) % 5;
        if (resumed || this.pollCount === 0) {
          this.fetchSwarms(cx, resumed);
        }
        const curSwarm = this.currentSwarm();
        if (!resumed && (!curSwarm || curSwarm.status === "active" || this.pollCount === 0)) {
          this.fetchDetails(cx);
        }
      });
    }
  }

  isOwnTabActive() {
    if (this.given?.overlay) return true;
    const sp = spaces().find((s) => s.active);
    const activeTab = sp?.tabs?.find((t) => t.active)?.id;
    if (!activeTab) return false;
    return panes().some((p) => p.tab === activeTab && p.mod === "swarm-board");
  }

  currentSwarm() {
    if (!this.swarms.length) return null;
    if (this.selectedSwarmId) {
      const found = this.swarms.find((s) => s.id === this.selectedSwarmId);
      if (found) return found;
    }
    const active = this.swarms.find((s) => s.status === "active");
    const chosen = active || this.swarms[0];
    this.selectedSwarmId = chosen?.id ?? null;
    return chosen ?? null;
  }

  memberEntries(swarm, liveTerms) {
    if (!swarm) return [];
    const on = this.on;
    const findTerm = (shortAddr, memberName) => {
      const target = fullAddr(shortAddr, on);
      return (
        liveTerms.find((x) => target && x.address === target) ||
        liveTerms.find(
          (x) =>
            x.labels?.["herdr.swarm"] === swarm.id &&
            x.labels?.["herdr.swarm.member"] === memberName,
        ) ||
        null
      );
    };

    const coord = swarm.coordinator || { name: "coordinator", terminal: "", cwd: "" };
    const coordTerm = findTerm(coord.terminal, "coordinator");
    const entries = [
      {
        name: "coordinator",
        role: "coordinator",
        terminal: coord.terminal || "",
        fullAddr: fullAddr(coord.terminal, on),
        cwd: coord.cwd || "",
        branch: swarm.baseBranch || "",
        sessionFile: coord.sessionFile || "",
        sessionDir: "",
        status: swarm.status === "ended" ? "ended" : "active",
        liveTerm: coordTerm,
      },
    ];
    for (const m of swarm.members ?? []) {
      const liveTerm = findTerm(m.terminal, m.name);
      entries.push({
        name: m.name,
        role: m.role || "writer",
        terminal: m.terminal || "",
        fullAddr: fullAddr(m.terminal, on),
        cwd: m.cwd || "",
        branch: m.branch || "",
        sessionFile: "",
        sessionDir: m.sessionDir || "",
        status: m.status || "active",
        liveTerm,
      });
    }
    return entries;
  }

  selectedMember(entries) {
    if (!entries.length) return null;
    return entries.find((m) => m.name === this.selectedMemberName) || entries[0];
  }

  // ---- Remote Data Fetching ----

  fetchSwarms(cx, fetchDetailAfter = true) {
    const curOn = location().on;
    this.on = curOn;
    if (!curOn) {
      this.error = null;
      cx.notify();
      return;
    }
    if (this.fetchingList) return;
    this.fetchingList = true;
    const reqOn = curOn;

    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const script =
          'for d in "$HOME/.pi/swarm"/*/; do [ -f "$d/swarm.json" ] && cat "$d/swarm.json" && printf "\\n\\036\\n"; done';
        const r = await exec("sh", ["-c", script], { on: reqOn, timeout: 10_000 });
        if (this.on !== reqOn) return;
        if (r.code !== 0 && !r.stdout.trim()) {
          this.error = r.stderr?.trim() || `读取 swarm 列表失败 (exit ${r.code})`;
          changed = true;
          return;
        }
        const swarmRawKey = `${reqOn}|${r.stdout}`;
        if (!fetchDetailAfter && this.lastSwarmsRaw === swarmRawKey && !this.error) {
          return;
        }
        this.lastSwarmsRaw = swarmRawKey;
        const docs = [];
        for (const chunk of r.stdout.split("\x1e")) {
          const s = chunk.trim();
          if (!s) continue;
          try {
            const doc = JSON.parse(s);
            if (doc && doc.id) {
              doc.dir = `${String(doc.machineHome || "/root").replace(/\/+$/, "")}/.pi/swarm/${doc.id}`;
              docs.push(doc);
            }
          } catch {}
        }
        docs.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        this.swarms = docs;
        this.error = null;
        if (!this.selectedSwarmId || !docs.some((d) => d.id === this.selectedSwarmId)) {
          this.selectedSwarmId = (docs.find((d) => d.status === "active") || docs[0])?.id ?? null;
        }
        changed = true;
      } catch (e) {
        if (this.on === reqOn) {
          this.error = String(e?.message || e);
          changed = true;
        }
      } finally {
        this.fetchingList = false;
        if (changed) cx.notify();
        if (fetchDetailAfter && this.on === reqOn) {
          this.fetchDetails(cx);
        }
      }
    });
  }

  fetchDetails(cx) {
    const swarm = this.currentSwarm();
    const reqOn = this.on;
    if (!swarm || !reqOn || this.fetchingDetail) return;

    const entries = this.memberEntries(swarm, terminals() ?? []);
    const member = this.selectedMember(entries);
    const swarmDir = swarm.dir || `$HOME/.pi/swarm/${swarm.id}`;
    const memberName = member?.name || "coordinator";
    const sessionFile = member?.role === "coordinator" ? member.sessionFile || "" : "";
    const sessionDir = member?.role !== "coordinator" ? member?.sessionDir || "" : "";
    const swarmId = swarm.id;

    const prevBoardSig = this.lastDetailSwarm === swarmId ? (this.lastBoardSig || "") : "";
    const prevSessSig = this.lastDetailSwarm === swarmId && this.lastDetailMember === memberName ? (this.lastSessSig || "") : "";

    this.fetchingDetail = true;
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        const script = [
          'DIR="$1"; SFILE="$2"; SDIR="$3"; PREV_B="$4"; PREV_S="$5"',
          'BSIG="none"',
          'if [ -f "$DIR/board.jsonl" ]; then BSIG=$(stat -c "%Y:%s" "$DIR/board.jsonl" 2>/dev/null || stat -f "%m:%z" "$DIR/board.jsonl" 2>/dev/null || echo "0"); fi',
          'printf "%s\\n" "$BSIG"',
          'if [ "$BSIG" = "$PREV_B" ]; then printf "__UNCHANGED__"; elif [ -f "$DIR/board.jsonl" ]; then tail -n 300 "$DIR/board.jsonl"; fi',
          'printf "\\n\\035SWARM_SEP\\035\\n"',
          'F="$SFILE"',
          'if [ -z "$F" ] && [ -n "$SDIR" ] && [ -d "$SDIR" ]; then F=$(ls -t "$SDIR"/*.jsonl 2>/dev/null | head -n 1); fi',
          'SSIG="none"',
          'if [ -n "$F" ] && [ -f "$F" ]; then SSIG="$F:"$(stat -c "%Y:%s" "$F" 2>/dev/null || stat -f "%m:%z" "$F" 2>/dev/null || echo "0"); fi',
          'printf "%s\\n%s\\n" "$F" "$SSIG"',
          'if [ "$SSIG" = "$PREV_S" ]; then printf "__UNCHANGED__"; elif [ -n "$F" ] && [ -f "$F" ]; then tail -c 600000 "$F"; fi',
        ].join("\n");
        const r = await exec("sh", ["-c", script, "_", swarmDir, sessionFile, sessionDir, prevBoardSig, prevSessSig], {
          on: reqOn,
          timeout: 12_000,
        });
        if (this.on !== reqOn || this.selectedSwarmId !== swarmId) return;
        if (r.code !== 0) return;
        const sep = "\x1dSWARM_SEP\x1d";
        const idx = r.stdout.indexOf(sep);
        const boardPart = idx >= 0 ? r.stdout.slice(0, idx) : r.stdout;
        const sessSection = idx >= 0 ? r.stdout.slice(idx + sep.length).replace(/^\r?\n/, "") : "";

        const bNl = boardPart.indexOf("\n");
        const bSig = (bNl >= 0 ? boardPart.slice(0, bNl) : "").trim();
        const boardRaw = bNl >= 0 ? boardPart.slice(bNl + 1) : "";

        const sNl1 = sessSection.indexOf("\n");
        const resolvedPath = (sNl1 >= 0 ? sessSection.slice(0, sNl1) : sessSection).trim();
        const restSess = sNl1 >= 0 ? sessSection.slice(sNl1 + 1) : "";
        const sNl2 = restSess.indexOf("\n");
        const sSig = (sNl2 >= 0 ? restSess.slice(0, sNl2) : "").trim();
        const sessRaw = sNl2 >= 0 ? restSess.slice(sNl2 + 1) : "";

        this.lastDetailSwarm = swarmId;
        this.lastDetailMember = memberName;

        if (boardRaw.trim() !== "__UNCHANGED__") {
          this.lastBoardSig = bSig;
          this.board = parseBoardLines(boardRaw);
          changed = true;
        }
        if (sessRaw.trim() !== "__UNCHANGED__" && (this.selectedMemberName === memberName || entries.length <= 1)) {
          this.lastSessSig = sSig;
          this.sessionFilePath = resolvedPath;
          this.messages = parseSessionChunk(sessRaw, 120);
          changed = true;
        }
      } catch {
        // transient poll error ignored; next poll retries
      } finally {
        this.fetchingDetail = false;
        if (changed) cx.notify();
      }
    });
  }

  // ---- Actions ----

  launchFromGoal(cx) {
    const goal = (this.goalInput.value() ?? this.goalText ?? "").trim();
    const curOn = location().on;
    const focTerm = focused()?.terminal || "";
    if (!goal || !curOn || !focTerm || !focTerm.startsWith(`${curOn}/`) || this.busyLaunch) return;

    this.busyLaunch = true;
    this.notice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", focTerm, `/swarm ${goal}`]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `hc send exit ${r.code}`).trim());
        this.goalText = "";
        this.goalInput.set_value("");
        this.notice = { kind: "ok", text: `已在 ${focTerm} 启动 /swarm，正在刷新列表…` };
        cx.timer.after(1500, (cx) => this.fetchSwarms(cx, true));
      } catch (e) {
        this.notice = { kind: "err", text: `启动失败: ${e?.message || e}` };
      } finally {
        this.busyLaunch = false;
        cx.notify();
      }
    });
  }

  postToBoard(cx) {
    const text = (this.boardInput.value() ?? this.boardText ?? "").trim();
    const swarm = this.currentSwarm();
    const reqOn = this.on;
    if (!text || !swarm || !reqOn || this.busySend) return;

    const to = parseMentions(text);
    const entries = this.memberEntries(swarm, terminals() ?? []);
    const swarmDir = swarm.dir || `$HOME/.pi/swarm/${swarm.id}`;
    const lineObj = {
      ts: new Date().toISOString(),
      from: "user",
      to,
      text,
      kind: "post",
    };
    const jsonLine = JSON.stringify(lineObj);

    const recipientTargets = [];
    const seen = new Set();
    const addTarget = (name, addr, err = null) => {
      if (seen.has(name)) return;
      seen.add(name);
      recipientTargets.push({ name, addr, err });
    };

    for (const target of to) {
      if (target === "all") {
        for (const m of entries) {
          if (m.status !== "killed" && m.fullAddr) addTarget(m.name, m.fullAddr);
        }
      } else if (target === "user") {
        addTarget("user", null);
      } else {
        const m = entries.find((x) => x.name === target);
        if (!m) addTarget(target, null, `未知成员 @${target}`);
        else if (m.status === "killed") addTarget(target, null, `@${target} 已结束`);
        else if (!m.fullAddr) addTarget(target, null, `@${target} 无终端地址`);
        else addTarget(target, m.fullAddr);
      }
    }

    this.busySend = true;
    this.notice = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const appendRes = await exec(
          "sh",
          ["-c", 'printf "%s\\n" "$1" >> "$2"', "_", jsonLine, `${swarmDir}/board.jsonl`],
          { on: reqOn, timeout: 10_000 },
        );
        if (appendRes.code !== 0) {
          throw new Error((appendRes.stderr || appendRes.stdout || `写入消息板失败 (exit ${appendRes.code})`).trim());
        }

        const wire = `[swarm @user → ${to.map((x) => `@${x}`).join(" ")}] ${text}`;
        const failures = [];
        for (const rec of recipientTargets) {
          if (rec.err) {
            failures.push(rec.err);
            continue;
          }
          if (!rec.addr) continue;
          try {
            const sr = await hc(["send", rec.addr, wire]);
            if (sr.code !== 0) failures.push(`@${rec.name}: ${(sr.stderr || sr.stdout || `exit ${sr.code}`).trim()}`);
          } catch (err) {
            failures.push(`@${rec.name}: ${err?.message || err}`);
          }
        }

        this.boardText = "";
        this.boardInput.set_value("");
        this.board = [...this.board, { ...lineObj, key: `u-${Date.now()}` }];
        if (failures.length > 0) {
          this.notice = { kind: "err", text: `已写入消息板，但部分投递失败：${failures.join("；")}` };
        } else {
          this.notice = { kind: "ok", text: `已发送给 ${to.map((x) => `@${x}`).join(" ")}` };
        }
      } catch (e) {
        this.notice = { kind: "err", text: `发送失败: ${e?.message || e}` };
      } finally {
        this.busySend = false;
        cx.notify();
        this.fetchDetails(cx);
      }
    });
  }

  killMemberTerminal(member, cx) {
    if (!member?.fullAddr) return;
    const now = Date.now();
    if (this.confirmKillAddr !== member.fullAddr || now > this.confirmKillUntil) {
      this.confirmKillAddr = member.fullAddr;
      this.confirmKillUntil = now + 3000;
      this.notice = { kind: "info", text: `再次点击「结束」以确认终止 @${member.name} (${member.fullAddr})` };
      cx.notify();
      return;
    }
    this.confirmKillAddr = null;
    this.confirmKillUntil = 0;
    const targetAddr = member.fullAddr;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["kill", targetAddr]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim());
        this.notice = { kind: "ok", text: `已终止 @${member.name} (${targetAddr})` };
        this.fetchSwarms(cx, true);
      } catch (e) {
        this.notice = { kind: "err", text: `终止失败: ${e?.message || e}` };
      } finally {
        cx.notify();
      }
    });
  }

  interruptMember(member, cx) {
    if (!member?.fullAddr) return;
    const targetAddr = member.fullAddr;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["interrupt", targetAddr]);
        if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim());
        this.notice = { kind: "info", text: `已向 @${member.name} 发送中断信号` };
      } catch (e) {
        this.notice = { kind: "err", text: `中断失败: ${e?.message || e}` };
      } finally {
        cx.notify();
      }
    });
  }

  dockAsTab() {
    run("tab.new", { mod: "swarm-board", name: "Swarm" });
    if (this.given.overlay) closeOverlay(this.given.overlay);
  }

  dismissOverlay() {
    if (this.given?.overlay) closeOverlay(this.given.overlay);
  }

  close() {
    this.goalInput?.release();
    this.boardInput?.release();
    this.goalInput = null;
    this.boardInput = null;
  }

  onKeyDown(e, cx) {
    if (e.key === "escape") {
      if (this.showPicker) {
        this.showPicker = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.typing) {
        this.typing = false;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.given.overlay) {
        this.dismissOverlay();
        cx.stop_propagation();
      }
    }
  }

  // ---- Renderers ----

  renderMessageCard(msg, t) {
    const roleMeta =
      msg.role === "user"
        ? { label: "USER", bar: t.accent, bg: withAlpha(t.accent, "12") }
        : msg.role === "assistant"
          ? { label: "ASSISTANT", bar: t.ansi2, bg: t.surface }
          : msg.role === "tool"
            ? { label: `TOOL · ${msg.toolName}`, bar: msg.isError ? t.ansi1 : t.dim, bg: t.chrome }
            : { label: "COMPACTION", bar: t.working, bg: t.chrome };

    return v_flex()
      .w_full()
      .pb(8)
      .px(12)
      .child(
        h_flex()
          .w_full()
          .items_stretch()
          .rounded(7)
          .overflow_hidden()
          .border_1()
          .border_color(t.border)
          .bg(roleMeta.bg)
          .child(div().w(3).flex_none().bg(roleMeta.bar))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .px(10)
              .py(7)
              .gap(4)
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(div().text_size(10.5).font_semibold().text_color(roleMeta.bar).child(roleMeta.label))
                  .when(Boolean(msg.model), (e) => e.child(div().text_size(10).text_color(t.dim).child(msg.model)))
                  .child(div().flex_1())
                  .child(div().text_size(10).text_color(t.dim).child(formatTime(msg.ts))),
              )
              .when(Boolean(msg.text), (e) =>
                e.child(
                  div()
                    .w_full()
                    .min_w(0)
                    .whitespace_normal()
                    .when(msg.role === "tool", (el) => el.font_family(settings().font_family ?? "JetBrains Mono").text_size(11))
                    .when(msg.role !== "tool", (el) => el.text_size(12))
                    .text_color(msg.role === "tool" ? (msg.isError ? t.ansi1 : t.muted) : t.foreground)
                    .child(msg.text),
                ),
              )
              .when(msg.toolLines?.length > 0, (e) =>
                e.child(
                  v_flex()
                    .gap(2)
                    .pt(msg.text ? 3 : 0)
                    .children(
                      msg.toolLines.map((tl) =>
                        div()
                          .w_full()
                          .min_w(0)
                          .truncate()
                          .font_family(settings().font_family ?? "JetBrains Mono")
                          .text_size(11)
                          .text_color(t.dim)
                          .child(tl),
                      ),
                    ),
                ),
              ),
          ),
      );
  }

  renderBoardCard(entry, t) {
    const kindColor =
      entry.kind === "system"
        ? t.dim
        : entry.kind === "brief"
          ? t.working
          : entry.from === "user"
            ? t.accent
            : t.ansi2;
    const toText = entry.to.map((x) => `@${x}`).join(" ");

    return v_flex()
      .w_full()
      .pb(7)
      .px(10)
      .child(
        v_flex()
          .w_full()
          .p(8)
          .gap(4)
          .rounded(7)
          .border_1()
          .border_color(entry.kind === "brief" ? withAlpha(t.working, "55") : t.border)
          .bg(entry.kind === "system" ? t.background : t.surface)
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .child(div().size(6).rounded(3).flex_none().bg(kindColor))
              .child(div().flex_none().text_size(11).font_semibold().text_color(kindColor).child(`@${entry.from}`))
              .when(Boolean(toText), (e) =>
                e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(`→ ${toText}`)),
              )
              .when(!toText, (e) => e.child(div().flex_1()))
              .child(div().flex_none().text_size(10).text_color(t.dim).child(formatTime(entry.ts))),
          )
          .child(
            div()
              .w_full()
              .min_w(0)
              .whitespace_normal()
              .text_size(11.5)
              .text_color(entry.kind === "system" ? t.muted : t.foreground)
              .child(entry.text),
          ),
      );
  }

  render() {
    if (this.redirected) return div();
    const t = theme();
    const isOverlay = Boolean(this.given.overlay);
    const curOn = this.on;
    const swarm = this.currentSwarm();
    const liveTerms = terminals() ?? [];
    const members = this.memberEntries(swarm, liveTerms);
    const selMember = this.selectedMember(members);
    const selMeta = selMember ? statusMeta(selMember.liveTerm, selMember, t) : null;

    let workingCount = 0;
    let idleCount = 0;
    let killedCount = 0;
    for (const m of members) {
      const sm = statusMeta(m.liveTerm, m, t);
      if (m.status === "killed" || m.status === "ended") killedCount++;
      else if (sm.label === "working") workingCount++;
      else idleCount++;
    }

    const focTerm = focused()?.terminal || "";
    const canLaunch = Boolean(curOn && focTerm && focTerm.startsWith(`${curOn}/`) && this.goalText.trim() && !this.busyLaunch);
    const canPost = Boolean(curOn && swarm && this.boardText.trim() && !this.busySend);
    const confirmArmed = Boolean(selMember && this.confirmKillAddr === selMember.fullAddr && Date.now() <= this.confirmKillUntil);

    return v_flex()
      .id("swarm-board")
      .size_full()
      .min_h(0)
      .rounded(isOverlay ? 10 : 0)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .text_color(t.foreground)
      .text_size(12.5)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      // ================= HEADER (42px) =================
      .child(
        h_flex()
          .h(42)
          .flex_none()
          .pl(14)
          .pr(10)
          .gap(8)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(icon("users", 15, t.accent))
          .child(div().flex_none().font_semibold().text_size(13.5).child("Swarm"))
          .when(Boolean(curOn), (e) => e.child(pill(t, curOn)))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .text_color(swarm ? t.foreground : t.dim)
              .child(swarm ? swarm.goal : curOn ? "暂无 Swarm" : "当前 Space 不在远端机器"),
          )
          .when(Boolean(swarm), (e) =>
            e.child(
              pill(t, `${swarm.id}${this.swarms.length > 1 ? ` ▾ (${this.swarms.length})` : ""}`, {
                id: "sb-swarm-pick",
                accent: this.showPicker,
                tip: "切换 Swarm",
                onPress: (cx) => {
                  this.showPicker = !this.showPicker;
                  cx.notify();
                },
              }),
            ),
          )
          .when(Boolean(swarm), (e) =>
            e
              .child(pill(t, `${workingCount} working`, { accent: workingCount > 0 }))
              .child(pill(t, `${idleCount} idle`))
              .when(killedCount > 0, (el) => el.child(pill(t, `${killedCount} killed`))),
          )
          .child(spinner(t, this.fetchingList || this.fetchingDetail))
          .child(
            iconButton(t, "sb-refresh", "refresh", "刷新 Swarm 状态", (cx) => {
              this.fetchSwarms(cx, true);
            }),
          )
          .when(isOverlay, (e) =>
            e
              .child(iconButton(t, "sb-pin", "pin", "固定为 Tab", () => this.dockAsTab()))
              .child(iconButton(t, "sb-close", "x", "关闭 (Esc)", () => this.dismissOverlay())),
          ),
      )
      // Optional Notice / Error Banner
      .when(Boolean(this.notice || this.error), (el) => {
        const isErr = Boolean(this.error) || this.notice?.kind === "err";
        const col = isErr ? t.blocked : this.notice?.kind === "info" ? t.accent : t.ansi2;
        const msg = this.error || this.notice?.text || "";
        return el.child(
          h_flex()
            .h(26)
            .flex_none()
            .px(14)
            .gap(8)
            .items_center()
            .bg(withAlpha(col, "18"))
            .border_b(1)
            .border_color(withAlpha(col, "40"))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(col).child(msg))
            .when(Boolean(this.notice), (e) =>
              e.child(
                iconButton(t, "sb-notice-x", "x", "关闭提示", (cx) => {
                  this.notice = null;
                  cx.notify();
                }, { size: 18, color: col }),
              ),
            ),
        );
      })
      // ================= MAIN 3-COLUMN BODY =================
      .child(
        !curOn
          ? v_flex()
              .flex_1()
              .size_full()
              .items_center()
              .justify_center()
              .gap(8)
              .child(div().text_size(14).font_semibold().text_color(t.muted).child("当前 Space 不在远端机器"))
              .child(div().text_size(12).text_color(t.dim).child("请切换到远端 Space（如 cpu_dev_env）后再打开 Swarm 面板。"))
          : h_flex()
              .flex_1()
              .w_full()
              .min_h(0)
              .min_w(0)
              .items_stretch()
              // -------- LEFT COLUMN (280px): MEMBERS + LAUNCHER --------
              .child(
                v_flex()
                  .w(280)
                  .flex_none()
                  .h_full()
                  .min_h(0)
                  .bg(t.chrome)
                  .border_r(1)
                  .border_color(t.border)
                  // Optional Swarm Picker Drawer
                  .when(this.showPicker && this.swarms.length > 0, (el) =>
                    el.child(
                      v_flex()
                        .flex_none()
                        .max_h(190)
                        .overflow_y_scroll()
                        .p(6)
                        .gap(3)
                        .bg(t.surface)
                        .border_b(1)
                        .border_color(t.border)
                        .children(
                          this.swarms.map((sw) => {
                            const on = sw.id === swarm?.id;
                            return h_flex()
                              .id(`sb-pick-${sw.id}`)
                              .px(8)
                              .py(5)
                              .gap(6)
                              .items_center()
                              .rounded(6)
                              .cursor_pointer()
                              .bg(on ? t.selected : t.raised)
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => {
                                this.selectedSwarmId = sw.id;
                                this.selectedMemberName = "coordinator";
                                this.showPicker = false;
                                this.board = [];
                                this.messages = [];
                                this.fetchDetails(cx);
                                cx.notify();
                              })
                              .child(div().size(6).rounded(3).flex_none().bg(sw.status === "active" ? t.ansi2 : t.dim))
                              .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(sw.goal || sw.id))
                              .child(div().flex_none().text_size(10).text_color(t.dim).child(sw.id.slice(-4)));
                          }),
                        ),
                    ),
                  )
                  // Members Header
                  .child(
                    h_flex()
                      .h(34)
                      .flex_none()
                      .px(12)
                      .items_center()
                      .border_b(1)
                      .border_color(t.border)
                      .child(div().text_size(11.5).font_semibold().text_color(t.muted).child(`成员 (${members.length})`))
                      .child(div().flex_1())
                      .when(Boolean(swarm), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(swarm.status))),
                  )
                  // Members List + Empty Hint
                  .child(
                    v_flex()
                      .flex_1()
                      .min_h(0)
                      .overflow_y_scroll()
                      .p(6)
                      .gap(3)
                      .children(
                        members.map((m) => {
                          const on = selMember?.name === m.name;
                          const sm = statusMeta(m.liveTerm, m, t);
                          return v_flex()
                            .id(`sb-mem-${m.name}`)
                            .flex_none()
                            .px(9)
                            .py(7)
                            .gap(3)
                            .rounded(7)
                            .cursor_pointer()
                            .bg(on ? t.selected : t.chrome)
                            .when(!on, (e) => e.hover((s) => s.bg(t.hover)))
                            .on_click((_e, cx) => {
                              this.selectedMemberName = m.name;
                              this.messages = [];
                              this.sessionFilePath = "";
                              this.confirmKillAddr = null;
                              this.fetchDetails(cx);
                              cx.notify();
                            })
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(div().size(7).rounded(4).flex_none().bg(sm.color))
                                .child(div().flex_1().min_w(0).truncate().font_medium().text_size(12.5).child(`@${m.name}`))
                                .child(pill(t, m.role)),
                            )
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(div().flex_none().text_size(10.5).text_color(sm.color).child(sm.label))
                                .child(div().flex_none().text_size(10.5).text_color(t.dim).child(m.terminal || "-"))
                                .when(Boolean(m.branch), (e) =>
                                  e.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(m.branch)),
                                ),
                            );
                        }),
                      )
                      .when(members.length === 0, (e) =>
                        e.child(
                          v_flex()
                            .p(12)
                            .gap(6)
                            .child(div().text_size(12).text_color(t.muted).child("在远端任意 pi 里输入 `/swarm <任务>`"))
                            .child(div().text_size(11).text_color(t.dim).child("或在下方直接输入任务并在当前聚焦的 Pi 启动。")),
                        ),
                      ),
                  )
                  // Bottom Launch in Focused Pi Box
                  .child(
                    v_flex()
                      .flex_none()
                      .p(10)
                      .gap(6)
                      .bg(t.surface)
                      .border_t(1)
                      .border_color(t.border)
                      .child(
                        div()
                          .text_size(10.5)
                          .text_color(t.dim)
                          .truncate()
                          .child(focTerm && focTerm.startsWith(`${curOn}/`) ? `当前聚焦终端: ${focTerm}` : "在远端任意 pi 里输入 `/swarm <任务>`"),
                      )
                      .child(
                        div()
                          .id("sb-goal-box")
                          .w_full()
                          .h(30)
                          .px(8)
                          .flex()
                          .items_center()
                          .rounded(6)
                          .border_1()
                          .border_color(t.input ?? t.border)
                          .bg(t.background)
                          .cursor_text()
                          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                          .child(Input.new(this.goalInput).w_full().h_full().text_size(11.5).text_color(t.foreground)),
                      )
                      .child(
                        h_flex()
                          .id("sb-launch-btn")
                          .h(28)
                          .px(10)
                          .gap(6)
                          .items_center()
                          .justify_center()
                          .rounded(6)
                          .bg(canLaunch ? t.solid : t.raised)
                          .text_color(canLaunch ? t.solid_foreground : t.dim)
                          .text_size(11.5)
                          .font_medium()
                          .when(canLaunch, (e) => e.cursor_pointer().hover((s) => s.opacity(0.92)))
                          .on_click((_e, cx) => this.launchFromGoal(cx))
                          .child(icon("terminal", 12, canLaunch ? t.solid_foreground : t.dim))
                          .child(this.busyLaunch ? "发送中…" : "在当前聚焦的 pi 启动"),
                      ),
                  ),
              )
              // -------- MIDDLE (flex-1): SELECTED MEMBER CONVERSATION --------
              .child(
                v_flex()
                  .flex_1()
                  .h_full()
                  .min_w(0)
                  .min_h(0)
                  .bg(t.background)
                  // Member Header + Action Buttons
                  .child(
                    h_flex()
                      .h(42)
                      .flex_none()
                      .px(12)
                      .gap(6)
                      .items_center()
                      .bg(t.surface)
                      .border_b(1)
                      .border_color(t.border)
                      .when(!selMember, (e) => e.child(div().flex_1().text_color(t.dim).child("请选择左侧成员查看会话")))
                      .when(Boolean(selMember), (e) =>
                        e
                          .child(div().size(7).rounded(4).flex_none().bg(selMeta.color))
                          .child(div().flex_none().font_semibold().text_size(13).child(`@${selMember.name}`))
                          .child(div().flex_none().text_size(11).text_color(t.dim).child(selMember.fullAddr || "(无终端)"))
                          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(selMember.cwd))
                          .when(Boolean(selMember.fullAddr), (el) =>
                            el
                              .child(
                                pill(t, "查看终端", {
                                  id: "sb-act-peek",
                                  onPress: () =>
                                    openOverlay({
                                      kind: "window",
                                      key: `peek-plus:${selMember.fullAddr}`,
                                      width: 0.72,
                                      height: 0.74,
                                      layout: {
                                        id: "peek-plus-root",
                                        type: "column",
                                        resizable: false,
                                        children: [
                                          {
                                            id: "peek-plus-bar",
                                            type: "block",
                                            size: { px: 34 },
                                            content: { mod: "peek-plus", props: { terminal: selMember.fullAddr } },
                                          },
                                          { id: "peek-plus-term", type: "block", content: { terminal: selMember.fullAddr } },
                                        ],
                                      },
                                    }),
                                }),
                              )
                              .child(
                                pill(t, "固定", {
                                  id: "sb-act-keep",
                                  onPress: () => run("terminal.keep", { terminal: selMember.fullAddr }),
                                }),
                              )
                              .child(
                                pill(t, "中断", {
                                  id: "sb-act-int",
                                  onPress: (cx) => this.interruptMember(selMember, cx),
                                }),
                              )
                              .child(
                                div()
                                  .id("sb-act-kill")
                                  .flex_none()
                                  .px(7)
                                  .py(2)
                                  .rounded(5)
                                  .text_size(10.5)
                                  .cursor_pointer()
                                  .bg(confirmArmed ? t.blocked : t.raised)
                                  .text_color(confirmArmed ? t.solid_foreground : t.blocked)
                                  .border_1()
                                  .border_color(withAlpha(t.blocked, "66"))
                                  .on_click((_e, cx) => this.killMemberTerminal(selMember, cx))
                                  .child(confirmArmed ? "确认结束?" : "结束"),
                              ),
                          ),
                      ),
                  )
                  // Conversation Body (gpui-kit list + Scrollbar)
                  .child(
                    div()
                      .flex_1()
                      .w_full()
                      .min_h(0)
                      .relative()
                      .pt(8)
                      .child(
                        list(
                          "sb-conv",
                          this.messages.length,
                          (i) => this.messages[i].id,
                          (i) => this.renderMessageCard(this.messages[i], t),
                        ).size_full(),
                      )
                      .child(Scrollbar.vertical("sb-conv").absolute().inset_0())
                      .when(this.messages.length === 0, (e) =>
                        e.child(
                          div()
                            .absolute()
                            .top(18)
                            .left(18)
                            .right(18)
                            .text_size(12)
                            .text_color(t.dim)
                            .child(
                              !swarm
                                ? "暂无运行中的 Swarm。左侧可快速在当前聚焦的 Pi 启动。"
                                : this.fetchingDetail
                                  ? "正在读取 Pi Session 会话记录…"
                                  : "暂无消息（等待该 Pi 写入 JSONL 会话文件）。",
                            ),
                        ),
                      ),
                  ),
              )
              // -------- RIGHT COLUMN (360px): SHARED BOARD + COMPOSER --------
              .child(
                v_flex()
                  .w(360)
                  .flex_none()
                  .h_full()
                  .min_h(0)
                  .bg(t.chrome)
                  .border_l(1)
                  .border_color(t.border)
                  .child(
                    h_flex()
                      .h(42)
                      .flex_none()
                      .px(12)
                      .gap(6)
                      .items_center()
                      .border_b(1)
                      .border_color(t.border)
                      .child(icon("message", 13, t.accent))
                      .child(div().text_size(12.5).font_semibold().child(`共享消息板 (${this.board.length})`))
                      .child(div().flex_1()),
                  )
                  // Board List (gpui-kit list + Scrollbar)
                  .child(
                    div()
                      .flex_1()
                      .w_full()
                      .min_h(0)
                      .relative()
                      .pt(8)
                      .child(
                        list(
                          "sb-board",
                          this.board.length,
                          (i) => this.board[i].key,
                          (i) => this.renderBoardCard(this.board[i], t),
                        ).size_full(),
                      )
                      .child(Scrollbar.vertical("sb-board").absolute().inset_0())
                      .when(this.board.length === 0, (e) =>
                        e.child(
                          div()
                            .absolute()
                            .top(14)
                            .left(14)
                            .right(14)
                            .text_size(11.5)
                            .text_color(t.dim)
                            .child("暂无消息板记录。成员调用 swarm_post 或在下方输入 @成员 发消息后会显示在这里。"),
                        ),
                      ),
                  )
                  // Board Composer
                  .child(
                    v_flex()
                      .flex_none()
                      .p(10)
                      .gap(6)
                      .bg(t.surface)
                      .border_t(1)
                      .border_color(t.border)
                      .child(
                        div()
                          .id("sb-board-input")
                          .w_full()
                          .h(56)
                          .px(8)
                          .py(5)
                          .rounded(6)
                          .border_1()
                          .border_color(t.input ?? t.border)
                          .bg(t.background)
                          .cursor_text()
                          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                          .child(Textarea.new(this.boardInput).size_full().text_size(12).text_color(t.foreground)),
                      )
                      .child(
                        h_flex()
                          .gap(6)
                          .items_center()
                          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child("支持 @member 或 @all，默认发给 @coordinator"))
                          .child(
                            h_flex()
                              .id("sb-board-send")
                              .h(26)
                              .px(10)
                              .gap(5)
                              .items_center()
                              .rounded(6)
                              .bg(canPost ? t.solid : t.raised)
                              .text_color(canPost ? t.solid_foreground : t.dim)
                              .text_size(11.5)
                              .font_medium()
                              .when(canPost, (e) => e.cursor_pointer().hover((s) => s.opacity(0.92)))
                              .on_click((_e, cx) => this.postToBoard(cx))
                              .child(icon("send", 12, canPost ? t.solid_foreground : t.dim))
                              .child(this.busySend ? "发送中…" : "发送"),
                          ),
                      ),
                  ),
              ),
      )
      // ================= FOOTER =================
      .child(
        keyFooter(
          t,
          [
            { caps: ["escape"], label: "关闭" },
            { caps: ["enter"], label: "发送消息" },
          ],
          this.sessionFilePath ? this.sessionFilePath.split("/").pop() : "",
        ),
      );
  }
}

function windowHidden() {
  return appWindow?.()?.visible === false;
}
