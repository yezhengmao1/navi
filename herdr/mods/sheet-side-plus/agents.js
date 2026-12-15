import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, run, shared, setAgentOrder, window, layoutOptions, openOverlay } from "herdr";
import { getHelperChoicesObj, setHelperChoicesObj } from "./sidebar.js";

function openPeekWindow(terminal) {
  openOverlay({
    kind: "window",
    key: `peek-plus:${terminal}`,
    width: 0.72,
    height: 0.74,
    layout: {
      id: "peek-plus-root",
      type: "column",
      resizable: false,
      children: [
        { id: "peek-plus-bar", type: "block", size: { px: 34 }, content: { mod: "peek-plus", props: { terminal } } },
        { id: "peek-plus-term", type: "block", content: { terminal } },
      ],
    },
  });
}

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
export const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") === "grouped";

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function pathBase(p) {
  if (!p) return "";
  const cleanP = String(p).replace(/[\\/]+$/, "");
  if (!cleanP || cleanP === "/" || /^[A-Za-z]:$/.test(cleanP)) return cleanP;
  return cleanP.split(/[\\/]/).pop() || "";
}

function isGenericName(s, program) {
  const t = String(s || "").trim();
  if (!t) return true;
  if (/^\d+$/.test(t)) return true;
  const low = t.toLowerCase();
  if (low === "terminal" || low === "shell" || low === "bash" || low === "zsh" || low === "sh" || low === "pi") return true;
  if (program?.name && low === program.name.toLowerCase()) return true;
  if (program?.key && low === program.key.toLowerCase()) return true;
  return false;
}

function labelsFor(list) {
  const allPanes = panes();
  const paneById = new Map();
  const leads = new Map();
  for (const pane of allPanes) {
    if (pane.pane) paneById.set(pane.pane, pane);
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const pane = paneById.get(a.pane);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program ?? a.program;
    const progName = program?.name;
    const live = clean(lead?.title ?? a.title);
    const isPath = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address ?? a.address) && live !== progName && !isPath && !live.includes("@") && live.toLowerCase() !== program?.key;
    const cwdBase = pathBase(pane?.cwd || a.cwd || "");
    let label = "";
    if (telling) {
      label = live;
    } else if (tab && tab.named && !isGenericName(tab.name, program)) {
      label = tab.name.trim();
    } else if (tab && !isGenericName(tab.name, program)) {
      label = tab.name.trim();
    } else if (a.name && !isGenericName(a.name, program)) {
      label = a.name.trim();
    } else {
      label = progName || cwdBase || "Agent";
    }
    labels.set(a.address, { label, detail: label, cwdBase });
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function formatHelperName(k) {
  const raw = String(k.name || k.template || k.program?.name || k.address || "").trim();
  const sw = /^sw-[0-9a-f]+-(.+)$/i.exec(raw);
  if (sw) return { label: `@${sw[1]}`, raw, isSwarm: true };
  return { label: raw, raw, isSwarm: false };
}

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

function formatAgentDisplay(rawTitle, program, spaceRepo, cwdBase = "") {
  let text = String(rawTitle || "").trim();
  // Strip redundant program prefix when the icon already represents it (e.g. "π - xxx" for Pi).
  if (program?.icon) {
    text = text.replace(/^π\s*[-·:]\s*/u, "").trim();
  }
  let sub = "";
  const sepIdx = text.lastIndexOf(" - ");
  if (sepIdx > 0) {
    const head = text.slice(0, sepIdx).trim();
    const tail = text.slice(sepIdx + 3).trim();
    if (head && tail) {
      if (spaceRepo && tail.toLowerCase() === spaceRepo.toLowerCase()) {
        text = head;
      } else {
        text = head;
        sub = tail;
      }
    }
  }
  // If no explicit subtag yet, and the pane's cwd differs from both the space repo and the title, surface it cleanly.
  if (!sub && cwdBase) {
    const lowCwd = cwdBase.toLowerCase();
    const lowText = text.toLowerCase();
    const lowRepo = (spaceRepo || "").toLowerCase();
    if (lowCwd !== lowText && (!lowRepo || lowCwd !== lowRepo)) {
      sub = cwdBase;
    }
  }
  return { name: text || program?.name || cwdBase || "Agent", sub };
}

export function computeSpaceAgentDisplays(items, titles, spaceRepo) {
  const raw = items.map(({ agent }) => {
    const info = titles.get(agent.address) ?? { label: agent.title || "", detail: null, cwdBase: "" };
    const title = info.detail ?? info.label;
    return formatAgentDisplay(title, agent.program, spaceRepo, info.cwdBase || "");
  });
  // Disambiguate identical (name + sub) siblings cleanly with subtle #1, #2
  const counts = new Map();
  for (const r of raw) {
    const k = `${r.name}|${r.sub}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const seen = new Map();
  return raw.map((r) => {
    const k = `${r.name}|${r.sub}`;
    if ((counts.get(k) || 0) > 1) {
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      return { name: r.name, sub: r.sub ? `${r.sub} #${n}` : `#${n}` };
    }
    return r;
  });
}

export function mark(t, status, compact = false, quietIdle = false) {
  if (status === "blocked") return h_flex().h(17).px(compact ? 4 : 5).flex_none().items_center().justify_center().rounded(5)
    .bg(withAlpha(t.blocked, "28")).text_color(t.blocked).text_size(10).font_semibold().child(compact ? "!" : "Needs you");
  if (status === "working") return h_flex().w(12).flex_none().items_center().justify_center()
    .child(
      h_flex().size(10).rounded_full().items_center().justify_center()
        .bg(withAlpha(t.working, "30"))
        .child(div().size(5.5).rounded_full().bg(t.working))
    );
  if (status === "done") return h_flex().w(12).flex_none().items_center().justify_center()
    .child(div().size(6).rounded_full().bg(t.done));
  if (quietIdle) return null;
  if (status === "idle") return h_flex().w(12).flex_none().items_center().justify_center()
    .child(div().size(6).rounded_full().border(1.5).border_color(withAlpha(t.idle ?? t.dim, "88")));
  return null;
}

// Agent address -> helpers folded (true) or shown (false), stored in shared() so rail & floating drawer stay 100% synced.
function helperChoices() {
  return getHelperChoicesObj();
}
const saveHelperChoices = choices => {
  setHelperChoicesObj(choices);
};

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.hasPendingPins = Boolean(localStorage.getItem("agents.pendingPins"));
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
  }

  restorePins(all) {
    if (!this.hasPendingPins) return;
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) { this.hasPendingPins = false; return; }
    let pins;
    try { pins = JSON.parse(stored); } catch { this.hasPendingPins = false; return; }
    if (!Array.isArray(pins) || !pins.length) { this.hasPendingPins = false; return; }

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  row(t, a, { label, detail, cwdBase }, members, now, byPriority, folded, forced, idPrefix = "") {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - (this.changed[a.address]?.at ?? now));
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 14, t);
    const full = byPriority || a.pinned;
    const rawDetail = detail ?? label;
    const cleanedName = formatAgentDisplay(rawDetail, a.program, "", cwdBase || "").name;
    const title = full ? a.space_name || cleanedName : cleanedName;
    const subDetail = full && cleanedName && cleanedName !== title ? cleanedName : null;
    const hoverKey = `${idPrefix}${a.address}`;
    const isHovered = this.hovered === hoverKey;
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`${idPrefix}agent-${a.address}`).h(28).px(8).gap(6).rounded(7).flex_none().items_center()
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, cleanedName, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = hoverKey;
        else if (this.hovered === hoverKey) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(Boolean(pic), el => el.child(div().id(`${idPrefix}agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(4)
        .child(div().flex_none().max_w(full && subDetail ? 74 : 180).truncate().text_size(12.2).text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(Boolean(subDetail), el => el.child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(`· ${subDetail}`))))
      .when(members.length > 0, el => el.child(h_flex().id(`${idPrefix}helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10.5))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(isHovered, el => el.child(
        div().id(`${idPrefix}pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(12.5))))
      .when(!isHovered && (a.status === "working" || a.status === "blocked"), el => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(duration)))
      .child(mark(t, a.status, byPriority && !a.pinned, true));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority, idPrefix = "") {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`${idPrefix}helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => {
        if (listed.has(k.address)) run("pane.focus", { terminal: k.address });
        else openPeekWindow(k.address);
      })
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  prepareUnified() {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const list = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const statusOf = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => a.pinned || !nested.has(a.address)).map(a => ({
      agent: a,
      state: statusOf(a),
      members: helpers.get(a.address) ?? [],
    }));
    const pinned = top.filter(item => item.agent.pinned);
    const bySpace = new Map();
    for (const item of top) {
      const sid = item.agent.space;
      if (!bySpace.has(sid)) bySpace.set(sid, []);
      bySpace.get(sid).push(item);
    }
    const titles = labelsFor(top.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const choices = helperChoices();
    const defaultFolded = layoutOptions().helpers === "folded";
    const firstBlocked = list.find(a => a.status === "blocked") ?? null;
    return {
      pinned,
      bySpace,
      titles,
      listed,
      shown,
      now,
      choices,
      defaultFolded,
      totalCount: list.length,
      needsCount: list.filter(a => a.status === "blocked").length,
      firstBlocked,
    };
  }

  treeConnector(t, isLast, height = 27) {
    const mid = Math.floor(height / 2);
    const lineCol = withAlpha(t.border, "cc");
    return div()
      .relative()
      .w(9)
      .h(height)
      .mr(2)
      .flex_none()
      .when(!isLast, el =>
        el
          .child(div().absolute().left(0).top(0).bottom(0).w(1).bg(lineCol))
          .child(div().absolute().left(1).top(mid).w(7).h(1).bg(lineCol))
      )
      .when(isLast, el =>
        el.child(
          div()
            .absolute()
            .left(0)
            .top(0)
            .w(8)
            .h(mid + 1)
            .border_l(1)
            .border_b(1)
            .rounded_bl(5)
            .border_color(lineCol)
        )
      );
  }

  compactTreeRow(t, a, { label, detail, cwdBase }, spaceRepo = "", spaceAccent = null, displayOverride = null, isPinnedRow = false) {
    const pic = appIcon(a.program, 13.5, t);
    const rawTitle = detail ?? label;
    const { name: displayName } = displayOverride ?? formatAgentDisplay(rawTitle, a.program, spaceRepo, cwdBase || "");
    const isActive = Boolean(a.focused);
    const isBlocked = a.status === "blocked";
    const isWorking = a.status === "working";
    const isDone = a.status === "done";
    const isIdle = a.status === "idle" && !isActive;
    const statusCol = isBlocked ? t.blocked : isWorking ? t.working : isDone ? t.done : null;
    const statusLabel = isBlocked ? "Needs you" : isWorking ? "Running" : isDone ? "Done" : null;
    const fallbackLetter = (displayName.replace(/^[^\p{L}\p{N}]+/u, "")[0] || a.program?.name?.[0] || "A").toUpperCase();
    return h_flex()
      .id(`${isPinnedRow ? "rail-pinned-" : "rail-agent-"}${a.address}`)
      .w(28)
      .h(isPinnedRow ? 28 : 27)
      .flex_none()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .tooltip([a.space_name, displayName, statusLabel].filter(Boolean).join(" · "))
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(
        h_flex()
          .relative()
          .w(28)
          .h(24)
          .items_center()
          .justify_center()
          .rounded(6)
          // High-contrast status tile tint + subtle colored border so blue/green/red notifications pop at a glance!
          .when(isActive, el => el.bg(t.selected))
          .when(!isActive && isBlocked, el => el.bg(withAlpha(t.blocked, "34")).border_1().border_color(withAlpha(t.blocked, "99")))
          .when(!isActive && isWorking, el => el.bg(withAlpha(t.working, "26")).border_1().border_color(withAlpha(t.working, "78")))
          .when(!isActive && isDone, el => el.bg(withAlpha(t.done, "28")).border_1().border_color(withAlpha(t.done, "80")))
          .when(isActive && Boolean(statusCol), el => el.border_1().border_color(withAlpha(statusCol, "88")))
          .when(!isActive && !statusCol, el => el.hover(s => s.bg(t.hover)))
          .when(isActive, el =>
            el.child(div().absolute().left(0).top(4).bottom(4).w(2).rounded(1).bg(spaceAccent || t.accent))
          )
          .child(
            div()
              .flex_none()
              .opacity(isIdle ? 0.52 : 1)
              .when(Boolean(pic), el => el.child(pic))
              .when(!pic, el => el.text_size(10.5).font_semibold().text_color(statusCol || t.muted).child(fallbackLetter))
          )
          // Bold top-right notification badge (outside icon center, full vibrant color)
          .when(isBlocked, el =>
            el.child(
              h_flex()
                .absolute()
                .top(-2)
                .right(-2)
                .size(11)
                .rounded_full()
                .items_center()
                .justify_center()
                .border_1()
                .border_color(t.chrome)
                .bg(t.blocked)
                .text_size(8.5)
                .font_bold()
                .text_color(t.accent_foreground || "#0b0e17")
                .child("!")
            )
          )
          .when(!isBlocked && Boolean(statusCol), el =>
            el.child(
              div()
                .absolute()
                .top(-1)
                .right(-1)
                .size(8)
                .rounded_full()
                .border_1()
                .border_color(t.chrome)
                .bg(statusCol)
            )
          )
      );
  }

  compactTreeSubRow(t, parent, { terminal: k, status, lines }, shown, listed, isPinnedRow = false) {
    const pic = appIcon(k.program, 11, t);
    const { label, raw, isSwarm } = formatHelperName(k);
    const isActive = k.address === shown;
    const isBlocked = status === "blocked";
    const isWorking = status === "working";
    const isDone = status === "done";
    const isIdle = !isActive && !isBlocked && !isWorking && !isDone;
    const statusCol = isBlocked ? t.blocked : isWorking ? t.working : isDone ? t.done : null;
    const statusLabel = isBlocked ? "Needs you" : isWorking ? "Running" : isDone ? "Done" : "Idle";
    const lastBranch = lines[lines.length - 1];
    const isLast = lastBranch === "└";
    const threadCol = withAlpha(t.border, "cc");
    const fallbackLetter = (label.replace(/^@/, "")[0] || "·").toUpperCase();

    return h_flex()
      .id(`${isPinnedRow ? "rail-pinned-sub-" : "rail-helper-"}${parent}-${k.address}`)
      .relative()
      .w(28)
      .h(isPinnedRow ? 26 : 25)
      .flex_none()
      .items_center()
      .pl(5)
      .cursor_pointer()
      .tooltip([label, isSwarm ? raw : null, statusLabel, "点击预览"].filter(Boolean).join(" · "))
      .on_click(() => {
        if (listed.has(k.address)) run("pane.focus", { terminal: k.address });
        else openPeekWindow(k.address);
      })
      // Subtle continuous tree guide along the left edge of the rail linking sub-agents to their parent
      .when(!isLast, el =>
        el
          .child(div().absolute().left(1).top(0).bottom(0).w(1).bg(threadCol))
          .child(div().absolute().left(2).top(12).w(3).h(1).bg(threadCol))
      )
      .when(isLast, el =>
        el.child(
          div()
            .absolute()
            .left(1)
            .top(0)
            .w(4)
            .h(13)
            .border_l(1)
            .border_b(1)
            .rounded_bl(3)
            .border_color(threadCol)
        )
      )
      .child(
        h_flex()
          .relative()
          .w(22)
          .h(20)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(5)
          .when(isActive, el => el.bg(t.selected))
          .when(!isActive && isBlocked, el => el.bg(withAlpha(t.blocked, "30")).border_1().border_color(withAlpha(t.blocked, "90")))
          .when(!isActive && isWorking, el => el.bg(withAlpha(t.working, "24")).border_1().border_color(withAlpha(t.working, "70")))
          .when(!isActive && isDone, el => el.bg(withAlpha(t.done, "24")).border_1().border_color(withAlpha(t.done, "75")))
          .when(isActive && Boolean(statusCol), el => el.border_1().border_color(withAlpha(statusCol, "88")))
          .when(!isActive && !statusCol, el => el.hover(s => s.bg(t.hover)))
          .child(
            div()
              .flex_none()
              .opacity(isIdle ? 0.55 : 0.95)
              .when(Boolean(pic), el => el.child(pic))
              .when(!pic, el => el.text_size(9.5).font_semibold().text_color(statusCol || t.muted).child(fallbackLetter))
          )
          .when(isBlocked, el =>
            el.child(
              h_flex()
                .absolute()
                .top(-2)
                .right(-2)
                .size(10)
                .rounded_full()
                .items_center()
                .justify_center()
                .border_1()
                .border_color(t.chrome)
                .bg(t.blocked)
                .text_size(8)
                .font_bold()
                .text_color(t.accent_foreground || "#0b0e17")
                .child("!")
            )
          )
          .when(!isBlocked && Boolean(statusCol), el =>
            el.child(
              div()
                .absolute()
                .top(-1)
                .right(-1)
                .size(6.5)
                .rounded_full()
                .border_1()
                .border_color(t.chrome)
                .bg(statusCol)
            )
          )
      );
  }

  treeRow(t, a, { label, detail, cwdBase }, members, now, isLast, folded, forced, indentPx = 17, spaceRepo = "", spaceAccent = null, displayOverride = null) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - (this.changed[a.address]?.at ?? now));
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 13.5, t);
    const rawTitle = detail ?? label;
    const { name: displayName, sub: displaySub } = displayOverride ?? formatAgentDisplay(rawTitle, a.program, spaceRepo, cwdBase || "");
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    const isActive = Boolean(a.focused);
    const isBlocked = a.status === "blocked";
    const isWorking = a.status === "working";
    const isIdle = a.status === "idle" && !isActive;
    const isHovered = this.hovered === a.address;
    const statusBadge = mark(t, a.status, false, true);

    return h_flex()
      .id(`agent-${a.address}`)
      .h(27)
      .pl(indentPx)
      .pr(4)
      .flex_none()
      .items_center()
      .cursor_pointer()
      .tooltip([a.space_name, rawTitle, cwdBase, duration, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(this.treeConnector(t, isLast, 27))
      .child(
        h_flex()
          .relative()
          .flex_1()
          .min_w(0)
          .h(24)
          .px(6)
          .gap(6)
          .rounded(6)
          .items_center()
          .when(isActive, el => el.bg(t.selected))
          .when(!isActive && isBlocked, el => el.bg(withAlpha(t.blocked, "14")))
          .when(!isActive, el => el.hover(s => s.bg(t.hover)))
          .when(isActive, el =>
            el.child(div().absolute().left(0).top(4).bottom(4).w(2).rounded(1).bg(spaceAccent || t.accent))
          )
          .when(Boolean(pic), el =>
            el.child(
              div()
                .id(`agent-icon-${a.address}`)
                .flex_none()
                .opacity(isIdle ? 0.72 : 1)
                .child(pic)
                .when(members.length > 0 && !forced, ic => ic.on_click(toggle))
            )
          )
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .items_baseline()
              .gap(5)
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(12.3)
                  .when(isActive || isBlocked, el => el.font_medium())
                  .text_color(isActive || !isIdle ? t.foreground : t.muted)
                  .child(displayName)
              )
              .when(Boolean(displaySub), el =>
                el.child(
                  div()
                    .flex_none()
                    .max_w(78)
                    .truncate()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .opacity(0.75)
                    .child(displaySub)
                )
              )
          )
          .when(members.length > 0, el =>
            el.child(
              h_flex()
                .id(`helper-fold-${a.address}`)
                .gap(2)
                .flex_none()
                .items_center()
                .text_size(10.5)
                .text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
                .when(!forced, btn =>
                  btn
                    .h(18)
                    .px(3)
                    .rounded(4)
                    .cursor_pointer()
                    .hover(s => s.bg(t.hover).text_color(t.foreground))
                    .on_click(toggle)
                    .tooltip(folded ? "Show helpers" : "Hide helpers")
                )
                .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(10))
                .when(folded, btn => btn.child(String(members.length)))
            )
          )
          .when(!isHovered && Boolean(a.pinned), el =>
            el.child(svg("mods/workspace-chrome/pin.svg").size(10.5).flex_none().text_color(t.dim).opacity(0.65))
          )
          .when(isHovered, el =>
            el
              .child(div().flex_none().text_size(10.5).text_color(t.dim).opacity(0.75).child(duration))
              .child(
                div()
                  .id(`pin-${a.address}`)
                  .p(2)
                  .rounded(4)
                  .flex_none()
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover(s => s.bg(t.hover).text_color(t.foreground))
                  .tooltip(a.pinned ? "Unpin" : "Pin to the top")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.togglePin(a, cx);
                  })
                  .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(12))
              )
          )
          .when(!isHovered && (isBlocked || isWorking), el =>
            el.child(div().flex_none().text_size(10.5).text_color(t.dim).opacity(0.75).child(duration))
          )
          .when(Boolean(statusBadge), el => el.child(statusBadge))
      );
  }

  treeSubRow(t, parent, { terminal: k, status, lines }, shown, listed, parentContinues, indentPx = 15) {
    const pic = appIcon(k.program, 12.5, t);
    const { label, raw, isSwarm } = formatHelperName(k);
    const isActive = k.address === shown;
    const isBlocked = status === "blocked";
    const isWorking = status === "working";
    const isDone = status === "done";
    const statusBadge = mark(t, status, false, true);
    const lineCol = withAlpha(t.border, "cc");
    const statusLabel = isBlocked ? "Needs you" : isWorking ? "Running" : isDone ? "Done" : "Idle";

    return h_flex()
      .id(`helper-${parent}-${k.address}`)
      .h(25)
      .pl(indentPx)
      .pr(4)
      .flex_none()
      .items_center()
      .cursor_pointer()
      .tooltip([label, isSwarm ? raw : null, statusLabel, k.address].filter(Boolean).join(" · "))
      .on_click(() => {
        if (listed.has(k.address)) run("pane.focus", { terminal: k.address });
        else openPeekWindow(k.address);
      })
      .child(
        div()
          .relative()
          .w(11)
          .h(25)
          .flex_none()
          .when(parentContinues, el => el.child(div().absolute().left(0).top(0).bottom(0).w(1).bg(lineCol)))
      )
      .children(
        lines.map(line =>
          div()
            .relative()
            .w(11)
            .h(25)
            .mr(2)
            .flex_none()
            .when(line === "│", el => el.child(div().absolute().left(0).top(0).bottom(0).w(1).bg(lineCol)))
            .when(line === "├", el =>
              el
                .child(div().absolute().left(0).top(0).bottom(0).w(1).bg(lineCol))
                .child(div().absolute().left(1).top(12).w(8).h(1).bg(lineCol))
            )
            .when(line === "└", el =>
              el.child(
                div()
                  .absolute()
                  .left(0)
                  .top(0)
                  .w(9)
                  .h(13)
                  .border_l(1)
                  .border_b(1)
                  .rounded_bl(5)
                  .border_color(lineCol)
              )
            )
        )
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .h(22)
          .px(5)
          .gap(6)
          .rounded(6)
          .items_center()
          .when(isActive, el => el.bg(t.selected))
          .when(!isActive && isBlocked, el => el.bg(withAlpha(t.blocked, "14")))
          .when(!isActive, el => el.hover(s => s.bg(t.hover)))
          .when(Boolean(pic), el => el.child(div().flex_none().opacity(isActive || isWorking || isBlocked || isDone ? 0.95 : 0.65).child(pic)))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.8)
              .when(isActive || isBlocked, el => el.font_medium())
              .text_color(isActive || isWorking || isBlocked ? t.foreground : t.muted)
              .child(label)
          )
          .when(Boolean(statusBadge), el => el.child(statusBadge))
      );
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const list = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
      .child(mark(t, a.status, true))));

    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    for (const item of rest) {
      const { agent, state } = item;
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : agent.space_name, members: [item], state: byPriority ? section : null });
    }
    return groups.flatMap(({ id, label, members, state }) => {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const top = members.reduce((top, { agent }) => urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open || idle, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        return [this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
      }) : [])];
    });
  }
}
