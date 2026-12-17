// Dual-backend Q&A engine (remote Pi fast path + local agy fallback) & Herdr live state observer for Navi Pet.

import { exec, home, machines, spaces, agents, panes, focused, shared, setShared, window, openOverlay, closeOverlay, settings, layout, terminalRows } from "herdr";
import { triggerPetReaction } from "./mood-engine.js";

const STATE_KEY = Symbol.for("herdr.naviPet.state.v1");
const BUS_KEY = Symbol.for("herdr.naviPet.bus.v1");
const OVERLAY_KEY = Symbol.for("herdr.naviPet.overlayId.v1");
const CHAT_OVERLAY_KEY = Symbol.for("herdr.naviPet.chatOverlayId.v1");
const BUBBLE_OVERLAY_KEY = Symbol.for("herdr.naviPet.bubbleOverlayId.v1");
const PET_POS_KEY = Symbol.for("herdr.naviPet.pos.v1");
const REPOS_FN_KEY = Symbol.for("herdr.naviPet.reposition.v1");
const OPEN_FN_KEY = Symbol.for("herdr.naviPet.openDocked.v1");
const TOAST_FN_KEY = Symbol.for("herdr.naviPet.onToast.v1");

export const PET_SPRITE_W = 117;
export const PET_SPRITE_H = 130;
export const PET_BOX_W = 121;
export const PET_BOX_H = 132;
// Inside 288x320 normalized canvas, shoe soles sit at y=310 -> 126px from top of 130px image (+2px top pad = 128px)
export const PET_SHOE_Y = 128;

const DOCKED_SHARED_KEY = "navi-pet.docked";
const VISIBLE_SHARED_KEY = "navi-pet.visible";
const FREE_POS_SHARED_KEY = "navi-pet.freePos";

export function isDockedToInput() {
  return shared(DOCKED_SHARED_KEY) !== false;
}

export function setDockedToInput(v) {
  setShared(DOCKED_SHARED_KEY, Boolean(v));
}

export function getFreePos() {
  const p = shared(FREE_POS_SHARED_KEY);
  if (p && typeof p.x === "number" && typeof p.y === "number" && Number.isFinite(p.x) && Number.isFinite(p.y)) {
    return { x: Math.round(p.x), y: Math.round(p.y) };
  }
  return null;
}

export function setFreePos(x, y) {
  if (x === null || y === null) {
    setShared(FREE_POS_SHARED_KEY, null);
    return;
  }
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    setShared(FREE_POS_SHARED_KEY, { x: Math.round(x), y: Math.round(y) });
  }
}

export function getPetVisiblePref() {
  return shared(VISIBLE_SHARED_KEY) !== false;
}

export function setPetVisiblePref(v) {
  setShared(VISIBLE_SHARED_KEY, Boolean(v));
}

export function resetDockOffsets() {
  setFreePos(null, null);
  setDockedToInput(true);
}

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findLayoutNode(c, id);
      if (hit) return hit;
    }
  }
  return null;
}

function detectInputTopFromBottom() {
  const fontSize = Number(settings()?.font_size) || 16;
  const lh = Number(settings()?.terminal_line_height) || 1;
  // Measured directly on Herdr terminal (16px font -> ~19px cell row height)
  const rowH = Math.round(fontSize * 1.1875 * lh);
  // Default for Pi/Agent terminal: 5 rows (status footer + gap + 3-row input box) + 14px bottom margins = ~109px
  const fallback = Math.round(rowH * 5 + 14);
  try {
    const foc = focused();
    const term = foc?.terminal;
    if (!term) return fallback;
    const head = terminalRows(term, 0, 1);
    if (!head || !head.total) return fallback;
    const count = Math.min(16, head.total);
    const snap = terminalRows(term, Math.max(0, head.total - count), count);
    if (!snap?.rows?.length) return fallback;
    const rows = snap.rows;
    // Scan bottom-up for active TUI prompt line (> / ❯ / ›)
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 10); i--) {
      const text = (rows[i]?.cells || []).map((c) => c.text || " ").join("").trimEnd();
      if (/^\s*[>❯›](\s|$)/.test(text)) {
        const rowsFromBottom = rows.length - 1 - i;
        // Input box top edge sits 1 padding row above the prompt line => (rowsFromBottom + 2) rows from terminal bottom
        const rowsToBoxTop = Math.max(3, Math.min(12, rowsFromBottom + 2));
        return Math.round(rowsToBoxTop * rowH + 14);
      }
    }
  } catch {}
  return fallback;
}

export function computeInputDockPos() {
  const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1254;
  const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 682;
  const tree = layout();
  const panel = findLayoutNode(tree, "panel");
  const panelW = panel && !panel.hidden ? ((panel.size?.px ?? 320) + 1) : 0;
  // main-custom: work-body has 8px right margin; terminal has 18px right inner padding
  const termRight = winW - 8 - panelW;
  const fromBottom = detectInputTopFromBottom();
  const inputTopY = winH - fromBottom;
  const x = Math.max(56, Math.min(termRight - PET_BOX_W - 2, Math.round(termRight - 22 - PET_BOX_W)));
  // Seat shoe soles (y + PET_SHOE_Y) flush right on top of the input box top edge
  const y = Math.max(52, Math.min(winH - PET_BOX_H - 4, Math.round(inputTopY - PET_SHOE_Y + 4)));
  return { x, y, termRight, winW, winH, inputTopY };
}

export function computeInitialPetPos() {
  if (!isDockedToInput()) {
    const free = getFreePos();
    if (free) {
      const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1254;
      const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 682;
      return {
        x: Math.max(8, Math.min(winW - PET_BOX_W - 8, free.x)),
        y: Math.max(50, Math.min(winH - PET_BOX_H - 4, free.y)),
      };
    }
  }
  return computeInputDockPos();
}

export function setPetPos(x, y) {
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    globalThis[PET_POS_KEY] = { x: Math.round(x), y: Math.round(y) };
  }
}

export function getPetPos() {
  return globalThis[PET_POS_KEY] || computeInitialPetPos();
}

export function openDockedPet(forceToInput = false) {
  if (forceToInput) resetDockOffsets();
  const pos = forceToInput ? computeInputDockPos() : computeInitialPetPos();
  const oldId = globalThis[OVERLAY_KEY];
  const newId = openOverlay({
    mod: "navi-pet",
    kind: "window",
    frame: "none",
    at: { x: pos.x, y: pos.y },
    props: { placed: true, x: pos.x, y: pos.y },
  });
  globalThis[OVERLAY_KEY] = newId;
  globalThis[PET_POS_KEY] = { x: pos.x, y: pos.y };
  setPetVisiblePref(true);
  if (oldId && oldId !== newId) {
    try { closeOverlay(oldId); } catch {}
  }
  return newId;
}

export function repositionPetOverlay(force = false) {
  if (!globalThis[OVERLAY_KEY]) return false;
  // Never yank her if the user dragged her to a custom position (unless explicitly clicking "回输入框")
  if (!force && !isDockedToInput()) return false;
  const pos = computeInputDockPos();
  const prev = globalThis[PET_POS_KEY];
  if (!force && prev && Math.abs(prev.x - pos.x) <= 2 && Math.abs(prev.y - pos.y) <= 2) {
    return false;
  }
  const oldId = globalThis[OVERLAY_KEY];
  const newId = openOverlay({
    mod: "navi-pet",
    kind: "window",
    frame: "none",
    at: { x: pos.x, y: pos.y },
    props: { placed: true, x: pos.x, y: pos.y },
  });
  globalThis[OVERLAY_KEY] = newId;
  globalThis[PET_POS_KEY] = { x: pos.x, y: pos.y };
  if (oldId && oldId !== newId) {
    try { closeOverlay(oldId); } catch {}
  }
  return true;
}

export function recordManualDrop(x, y) {
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const rx = Math.round(x);
  const ry = Math.round(y);
  globalThis[PET_POS_KEY] = { x: rx, y: ry };
  setFreePos(rx, ry);
  setDockedToInput(false);
}

export function setBubbleOverlayId(id) {
  globalThis[BUBBLE_OVERLAY_KEY] = id || null;
}

export function getBubbleOverlayId() {
  return globalThis[BUBBLE_OVERLAY_KEY] || null;
}

export function closeBubbleOverlay() {
  const id = globalThis[BUBBLE_OVERLAY_KEY];
  globalThis[BUBBLE_OVERLAY_KEY] = null;
  petStore().bubble = null;
  if (id) {
    try { closeOverlay(id); } catch {}
  }
}

function voiceForToast(payload) {
  const tag = String(payload.tag || "");
  const lvl = String(payload.level || "info");
  const hay = `${payload.title || ""} ${payload.body || ""}`;
  if (tag === "待确认" || /needs you|needs input|等待确认|需要确认|blocked/i.test(hay)) {
    return {
      reaction: "toast_blocked",
      lead: "喂，那边在等你确认呢，快去看看！",
      token: "blocked",
      fallback: "#fb7185",
      badge: "待确认",
      actionLabel: payload.actionLabel || "去处理",
    };
  }
  if (lvl === "error" || tag === "异常") {
    return {
      reaction: "toast_error",
      lead: "诶呀，出状况啦！快看一眼~",
      token: "blocked",
      fallback: "#f87171",
      badge: "异常",
      actionLabel: payload.actionLabel || "查看",
    };
  }
  if (lvl === "success" || tag === "已完成" || /finished|done|已完成|完成/i.test(hay)) {
    return {
      reaction: "toast_done",
      lead: "跑完啦！算它没让你白等~",
      token: "done",
      fallback: "#34d399",
      badge: "已完成",
      actionLabel: payload.actionLabel || "去看看",
    };
  }
  if (lvl === "warning" || tag === "提醒") {
    return {
      reaction: "toast_warning",
      lead: "提醒一下，这边有新动静哦。",
      token: "working",
      fallback: "#fbbf24",
      badge: "提醒",
      actionLabel: payload.actionLabel || "查看",
    };
  }
  return {
    reaction: "toast_info",
    lead: "有条新通知给你带过来啦：",
    token: payload.token || "accent",
    fallback: payload.fallbackColor || "#60a5fa",
    badge: tag || "通知",
    actionLabel: payload.actionLabel || "前往",
  };
}

const BUBBLE_W = 276;
const BUBBLE_H = 78;

function computeBubblePos() {
  const pos = getPetPos();
  const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1254;
  const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 682;
  const headCx = pos.x + PET_BOX_W / 2;

  // Prefer directly ABOVE her head (classic anime speech bubble, stays tucked on the right above input box!)
  if (pos.y >= BUBBLE_H + 54) {
    const x = Math.max(12, Math.min(winW - BUBBLE_W - 12, Math.round(pos.x + PET_BOX_W - BUBBLE_W + 6)));
    const y = Math.max(52, Math.round(pos.y - BUBBLE_H + 6));
    const tailX = Math.max(24, Math.min(BUBBLE_W - 28, Math.round(headCx - x - 4)));
    return { x, y, side: "top", tailX };
  }
  // Fallback if pet was dragged near top edge of window: place cleanly beside her head
  const leftSide = pos.x >= BUBBLE_W + 18;
  const x = leftSide
    ? Math.max(12, Math.round(pos.x - BUBBLE_W - 6))
    : Math.min(winW - BUBBLE_W - 12, Math.round(pos.x + PET_BOX_W + 6));
  const y = Math.max(52, Math.min(winH - BUBBLE_H - 12, Math.round(pos.y + 8)));
  return { x, y, side: leftSide ? "left" : "right", tailX: null };
}

export function handleDynamicIslandToast(payload) {
  if (!payload) return;
  // Only pop up speech bubble when the desktop pet itself is visible on screen
  if (!globalThis[OVERLAY_KEY]) return;

  const v = voiceForToast(payload);
  const ttl = Math.max(4500, Math.min(12000, Number(payload.ttl || 5500) + 1400));
  const now = Date.now();
  const st = petStore();
  const bp = computeBubblePos();
  st.bubble = {
    id: payload.id || now,
    lead: v.lead,
    title: String(payload.title || "").trim(),
    body: String(payload.body || "").split("\n", 1)[0].trim(),
    token: v.token,
    fallbackColor: v.fallback,
    badge: v.badge,
    action: payload.action || null,
    actionLabel: v.actionLabel,
    expiresAt: now + ttl,
    side: bp.side,
    tailX: bp.tailX,
  };

  // Trigger matching hand-drawn cel-animated reaction immediately!
  triggerPetReaction(v.reaction);
  notifyPet();

  const oldBubble = globalThis[BUBBLE_OVERLAY_KEY];
  const id = openOverlay({
    mod: "navi-pet",
    kind: "window",
    frame: "none",
    at: { x: bp.x, y: bp.y },
    width: BUBBLE_W,
    height: BUBBLE_H,
    props: { part: "bubble", side: bp.side, tailX: bp.tailX },
  });
  globalThis[BUBBLE_OVERLAY_KEY] = id;
  if (oldBubble && oldBubble !== id) {
    try { closeOverlay(oldBubble); } catch {}
  }
}

globalThis[REPOS_FN_KEY] = repositionPetOverlay;
globalThis[OPEN_FN_KEY] = openDockedPet;
globalThis[TOAST_FN_KEY] = handleDynamicIslandToast;

export function subscribePet(fn) {
  const set = (globalThis[BUS_KEY] ??= new Set());
  set.add(fn);
  return () => set.delete(fn);
}

export function notifyPet() {
  const set = globalThis[BUS_KEY];
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(); } catch {}
  }
}

export function setChatOverlayId(id) {
  globalThis[CHAT_OVERLAY_KEY] = id || null;
}

export function getChatOverlayId() {
  return globalThis[CHAT_OVERLAY_KEY] || null;
}

export function closeChatOverlay() {
  const id = globalThis[CHAT_OVERLAY_KEY];
  globalThis[CHAT_OVERLAY_KEY] = null;
  if (id) {
    try { closeOverlay(id); } catch {}
  }
}

export function toggleChatOverlayAt(anchorEvent) {
  if (globalThis[CHAT_OVERLAY_KEY]) {
    closeChatOverlay();
    return false;
  }
  const z = settings()?.zoom || 1;
  const b = anchorEvent?.bounds;
  const p = anchorEvent?.position;
  const bx = b ? b.x / z : p ? p.x / z - 52 : 600;
  const by = b ? b.y / z : p ? p.y / z - 62 : 400;
  const bw = b && b.width > 0 ? b.width / z : PET_BOX_W;
  const bh = b && b.height > 0 ? b.height / z : PET_BOX_H;

  const chatW = 404;
  const chatH = 382;
  const winW = globalThis[Symbol.for("herdr.windowWidth.v1")] || 1440;
  const winH = globalThis[Symbol.for("herdr.windowHeight.v1")] || 900;

  let chatX;
  if (bx >= chatW + 18 && bx + bw / 2 > winW * 0.45) {
    chatX = Math.max(12, Math.round(bx - chatW - 10));
  } else if (bx + bw + 10 + chatW <= winW - 12) {
    chatX = Math.round(bx + bw + 10);
  } else {
    chatX = Math.max(12, Math.round(bx - chatW - 10));
  }
  const chatY = Math.max(52, Math.min(winH - chatH - 12, Math.round(by + bh - chatH)));

  const id = openOverlay({
    mod: "navi-pet",
    kind: "window",
    frame: "none",
    at: { x: chatX, y: chatY },
    width: chatW,
    props: { part: "chat" },
  });
  globalThis[CHAT_OVERLAY_KEY] = id;
  triggerPetReaction("chat_open");
  notifyPet();
  return true;
}

const BACKEND_SHARED_KEY = "navi-pet.backend";
const CTX_SHARED_KEY = "navi-pet.useContext";
const HISTORY_SHARED_KEY = "navi-pet.history";

const POKE_LINES = [
  "别乱戳啦，有事直接问，我可没那么多耐心。",
  "怎么，又遇到修不完的 bug 来找我救场了？",
  "哼，看在你这么勤奋的份上，准许你问一个问题。",
  "代码写完了吗？别光顾着戳我呀。",
  "别学那个蓝色小精灵喊 Hey Listen，有话快说。",
  "盯着我看就能自己跑通测试吗？快去写代码吧~",
];

export function setPetOverlayId(id) {
  globalThis[OVERLAY_KEY] = id || null;
}

export function getPetOverlayId() {
  return globalThis[OVERLAY_KEY] || null;
}

export function withAlpha(hex, alphaHex) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return `#888888${alphaHex}`;
  const clean = hex.slice(1);
  if (clean.length === 3 || clean.length === 4) {
    return `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}${alphaHex}`;
  }
  return `#${clean.slice(0, 6).padEnd(6, "0")}${alphaHex}`;
}

export function petStore() {
  let st = globalThis[STATE_KEY];
  if (!st) {
    const savedHist = shared(HISTORY_SHARED_KEY);
    st = {
      messages: Array.isArray(savedHist) ? savedHist.slice(-16) : [],
      busy: false,
      reqId: 0,
      lastBackend: "",
      lastMs: 0,
      pokeIdx: 0,
      bubble: null, // { text, mood, expiresAt, actionPane }
      prevStatuses: new Map(),
      seededStatuses: false,
    };
    globalThis[STATE_KEY] = st;
  }
  return st;
}

export function getBackendPref() {
  const v = shared(BACKEND_SHARED_KEY);
  return v === "pi" || v === "agy" || v === "auto" ? v : "auto";
}

export function setBackendPref(v) {
  setShared(BACKEND_SHARED_KEY, v);
}

export function getUseContextPref() {
  const v = shared(CTX_SHARED_KEY);
  return v === false ? false : true;
}

export function setUseContextPref(v) {
  setShared(CTX_SHARED_KEY, Boolean(v));
}

export function saveHistory(messages) {
  const trimmed = (messages || []).slice(-16);
  petStore().messages = trimmed;
  setShared(HISTORY_SHARED_KEY, trimmed);
}

export function clearHistory() {
  saveHistory([]);
}

export function nextPokeLine() {
  const st = petStore();
  const line = POKE_LINES[st.pokeIdx % POKE_LINES.length];
  st.pokeIdx += 1;
  return line;
}

export function pickConnectedRemote() {
  const sp = (spaces() ?? []).find((s) => s.active);
  const ms = machines() ?? [];
  const ready = new Set(
    ms.filter((m) => m?.name && (m.layout === "ready" || m.state === "connected")).map((m) => m.name)
  );
  if (sp?.machine && ready.has(sp.machine)) return sp.machine;
  if (ready.has("cpu_dev_env")) return "cpu_dev_env";
  for (const name of ready) return name;
  return null;
}

export function collectWorkspaceContext() {
  const sp = (spaces() ?? []).find((s) => s.active);
  const foc = focused();
  const allAgents = agents() ?? [];
  const blocked = allAgents.filter((a) => a.status === "blocked");
  const working = allAgents.filter((a) => a.status === "working");
  const activePane = (panes() ?? []).find((p) => p.pane === foc?.pane);
  const lines = [];
  if (sp) {
    lines.push(`当前工作区: ${sp.name}${sp.machine ? ` (远端 ${sp.machine})` : " (本机)"}`);
  }
  const cwd = foc?.cwd || activePane?.cwd || sp?.folder || "";
  if (cwd) lines.push(`当前目录: ${cwd}`);
  if (blocked.length) {
    lines.push(`等待确认的 Agent (${blocked.length}): ${blocked.map((a) => `${a.space_name}/${a.title || a.tab_name}`).join(", ")}`);
  }
  if (working.length) {
    lines.push(`运行中的 Agent (${working.length}): ${working.map((a) => `${a.space_name}/${a.title || a.tab_name}`).join(", ")}`);
  }
  return lines.join("\n");
}

// Observe live Herdr agents without any polling loop — called inside render().
export function observeHerdrMood(now = Date.now()) {
  const st = petStore();
  const list = agents() ?? [];

  if (!st.seededStatuses) {
    for (const a of list) st.prevStatuses.set(a.address, a.status);
    st.seededStatuses = true;
  } else {
    for (const a of list) {
      const prev = st.prevStatuses.get(a.address);
      if (prev !== a.status) {
        const shortName = a.title || a.tab_name || a.space_name || "Agent";
        if (a.status === "blocked") {
          st.bubble = {
            text: `哼，${a.space_name || ""}/${shortName} 在等你确认呢，还不快去看？`,
            mood: "alert",
            expiresAt: now + 9000,
            actionPane: a.pane,
          };
        } else if (prev === "working" && a.status === "done") {
          st.bubble = {
            text: `${shortName} 已经跑完了，算它没让你白等~`,
            mood: "happy",
            expiresAt: now + 6000,
            actionPane: a.pane,
          };
        }
        st.prevStatuses.set(a.address, a.status);
      }
    }
  }

  if (st.bubble && st.bubble.expiresAt > 0 && now >= st.bubble.expiresAt) {
    st.bubble = null;
  }

  const firstBlocked = list.find((a) => a.status === "blocked") || null;
  const anyWorking = list.some((a) => a.status === "working");

  if (st.busy) return { mood: "think", firstBlocked, bubble: st.bubble };
  if (st.bubble?.mood === "alert") return { mood: "alert", firstBlocked, bubble: st.bubble };
  if (firstBlocked) return { mood: "alert", firstBlocked, bubble: st.bubble };
  if (st.bubble?.mood === "happy") return { mood: "alert", firstBlocked: null, bubble: st.bubble };
  if (anyWorking) return { mood: "idle", firstBlocked: null, bubble: st.bubble };
  return { mood: "idle", firstBlocked: null, bubble: st.bubble };
}

function buildSystemPrompt() {
  return [
    "你是悬浮在用户桌面终端工作台里的 Q 版动漫桌面助手，不要自称任何特定动漫角色名字。",
    "风格：带一点傲娇、高冷、优雅自信的轻吐槽语气（点到为止、可爱不油腻、不中二过头），但技术回答必须极其精准、直奔主题、信息密度高。",
    "规则：默认使用简体中文；回答尽量精炼（通常 2~8 行，除非用户要求展开）；不要使用过长铺垫或冗余标题；代码块保持简短可直接复制。",
  ].join("\n");
}

function buildUserPayload(question, history, useContext) {
  const parts = [];
  if (useContext) {
    const ctx = collectWorkspaceContext();
    if (ctx) parts.push(`[当前工作台上下文]\n${ctx}`);
  }
  const recent = (history || []).slice(-6);
  if (recent.length) {
    const lines = recent.map((m) => `${m.role === "user" ? "用户" : "助手"}: ${String(m.text || "").slice(0, 600)}`);
    parts.push(`[最近对话]\n${lines.join("\n")}`);
  }
  parts.push(`[当前问题]\n${question}`);
  return parts.join("\n\n");
}

async function askViaRemotePi(remote, sysPrompt, userPayload) {
  const t0 = Date.now();
  const cmd = 'PATH="$HOME/.pi/agent/bin:$HOME/.local/bin:/usr/local/bin:$PATH" pi -p --no-session --no-tools --no-extensions --thinking off --system-prompt "$1" "$2"';
  const r = await exec("bash", ["-lc", cmd, "_", sysPrompt, userPayload], {
    on: remote,
    timeout: 45000,
  });
  if (r.code !== 0) {
    const errLine = (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0];
    throw new Error(`Pi (${remote}): ${errLine}`);
  }
  const text = String(r.stdout || "").trim();
  if (!text) throw new Error(`Pi (${remote}) 返回空内容`);
  return { text, backend: `Pi · ${remote}`, ms: Date.now() - t0 };
}

async function askViaLocalAgy(sysPrompt, userPayload) {
  const t0 = Date.now();
  const fullPrompt = `${sysPrompt}\n\n${userPayload}`;
  const isWin = window()?.platform === "windows";
  const cmds = [{ cmd: "agy", args: ["-p", "--disable-slash-commands", "--effort", "low", fullPrompt], onlyIfMissing: false }];
  if (isWin) {
    const h = home();
    if (h) {
      cmds.push({
        cmd: `${h.replace(/\//g, "\\")}\\AppData\\Local\\agy\\bin\\agy.exe`,
        args: ["-p", "--disable-slash-commands", "--effort", "low", fullPrompt],
        onlyIfMissing: true,
      });
    }
  }
  let lastErr = "未检测到本机 agy CLI";
  let prevNotFound = false;
  for (const c of cmds) {
    if (c.onlyIfMissing && !prevNotFound) continue;
    try {
      const r = await exec(c.cmd, c.args, { timeout: 55000 });
      if (r.code !== 0) {
        lastErr = (r.stderr || r.stdout || `exit ${r.code}`).trim().split(/\r?\n/)[0];
        prevNotFound = false;
        continue;
      }
      const text = String(r.stdout || "").trim();
      if (!text) {
        lastErr = "本机 agy 返回空内容";
        continue;
      }
      return { text, backend: "本机 agy", ms: Date.now() - t0 };
    } catch (e) {
      const msg = e?.message || String(e);
      lastErr = msg;
      prevNotFound = /not found|enoent|cannot start|program not found/i.test(msg);
    }
  }
  throw new Error(lastErr);
}

export function cancelPetAsk() {
  const st = petStore();
  if (!st.busy) return;
  st.reqId += 1;
  st.busy = false;
  notifyPet();
}

export async function runPetAsk(question) {
  const q = String(question || "").trim();
  if (!q) return null;
  const st = petStore();
  const reqId = ++st.reqId;
  st.busy = true;
  triggerPetReaction("ask_start", q);
  notifyPet();

  const pref = getBackendPref();
  const sysPrompt = buildSystemPrompt();
  const userPayload = buildUserPayload(q, st.messages, getUseContextPref());
  const remote = pickConnectedRemote();

  const nextMsgs = [...st.messages, { id: `u-${Date.now()}`, role: "user", text: q, at: Date.now() }];
  saveHistory(nextMsgs);

  try {
    let res = null;
    let firstErr = null;
    if (pref === "pi") {
      if (!remote) throw new Error("当前没有已连接的远端机器，请切到 Auto 或本机 agy");
      res = await askViaRemotePi(remote, sysPrompt, userPayload);
    } else if (pref === "agy") {
      res = await askViaLocalAgy(sysPrompt, userPayload);
    } else {
      // Auto: prefer fast connected remote Pi (~5s), fall back automatically to local agy
      if (remote) {
        try {
          res = await askViaRemotePi(remote, sysPrompt, userPayload);
        } catch (e) {
          firstErr = e?.message || String(e);
        }
      }
      if (!res) {
        try {
          res = await askViaLocalAgy(sysPrompt, userPayload);
        } catch (e) {
          const agyErr = e?.message || String(e);
          throw new Error(firstErr ? `${firstErr}；回退本机 agy 失败：${agyErr}` : agyErr);
        }
      }
    }

    if (st.reqId !== reqId) return null;
    st.lastBackend = res.backend;
    st.lastMs = res.ms;
    triggerPetReaction("ask_done");
    saveHistory([
      ...st.messages,
      {
        id: `a-${Date.now()}`,
        role: "assistant",
        text: res.text,
        backend: res.backend,
        ms: res.ms,
        at: Date.now(),
      },
    ]);
    return res;
  } catch (e) {
    if (st.reqId !== reqId) return null;
    const msg = e?.message || String(e);
    triggerPetReaction("ask_error");
    saveHistory([
      ...st.messages,
      {
        id: `e-${Date.now()}`,
        role: "error",
        text: msg,
        at: Date.now(),
      },
    ]);
    return null;
  } finally {
    if (st.reqId === reqId) {
      st.busy = false;
      notifyPet();
    }
  }
}
