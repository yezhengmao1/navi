// 24-Mood / 24-Action Organic Mood State Machine for Navi Pet.
// Reads zero-cost live Herdr signals (agents, cached server badge, cached AI quota, time of day, Q&A activity)
// and transitions calmly & naturally with grounded, non-bobbing animations.

import { agents, spaces, shared, setShared } from "herdr";

const MOOD_STATE_KEY = Symbol.for("herdr.naviPet.moodState.v1");
const MOOD_LOCK_SHARED_KEY = "navi-pet.moodLock"; // "auto" | action id

export const MOOD_GROUPS = [
  { id: "calm", label: "悠闲", colorKey: "done" },
  { id: "focus", label: "专注", colorKey: "working" },
  { id: "happy", label: "开心", colorKey: "accent" },
  { id: "reactive", label: "情绪", colorKey: "blocked" },
  { id: "sleepy", label: "困倦", colorKey: "ansi5" },
];

export const ACTIONS = [
  // Calm / Daily Relax (8) — ALL 24 actions are live animated WebPs (zero static PNGs)
  { id: "idle",        label: "微笑待机", group: "calm",     file: "idle.webp" },
  { id: "happy_blink", label: "惬意眯眼", group: "calm",     file: "happy_blink.webp" },
  { id: "tea",         label: "捧热茶",   group: "calm",     file: "tea.webp" },
  { id: "music",       label: "戴耳机听歌", group: "calm",   file: "music.webp" },
  { id: "stretch",     label: "伸懒腰",   group: "calm",     file: "stretch.webp" },
  { id: "wave",        label: "打招呼",   group: "calm",     file: "wave.webp" },
  { id: "hug_star",    label: "抱星星枕", group: "calm",     file: "hug_star.webp" },
  { id: "stargaze",    label: "望星空",   group: "calm",     file: "stargaze.webp" },
  // Focus / Work & Study (6)
  { id: "think",       label: "托腮思考", group: "focus",    file: "think.webp" },
  { id: "laptop",      label: "敲代码",   group: "focus",    file: "laptop.webp" },
  { id: "book",        label: "翻书查阅", group: "focus",    file: "book.webp" },
  { id: "notes",       label: "记笔记",   group: "focus",    file: "notes.webp" },
  { id: "inspect",     label: "放大镜排错", group: "focus",  file: "inspect.webp" },
  { id: "coffee",      label: "端咖啡提神", group: "focus",  file: "coffee.webp" },
  // Happy / Cheerful (4)
  { id: "proud",       label: "叉腰得意", group: "happy",    file: "proud.webp" },
  { id: "cheer",       label: "握拳加油", group: "happy",    file: "cheer.webp" },
  { id: "wink",        label: "俏皮比耶", group: "happy",    file: "wink.webp" },
  { id: "salute",      label: "收到敬礼", group: "happy",    file: "salute.webp" },
  // Reactive / Emotions (4)
  { id: "alert",       label: "指人提醒", group: "reactive", file: "alert.webp" },
  { id: "surprised",   label: "吓一跳",   group: "reactive", file: "surprised.webp" },
  { id: "pout",        label: "鼓嘴傲娇", group: "reactive", file: "pout.webp" },
  { id: "shy",         label: "害羞微红", group: "reactive", file: "shy.webp" },
  // Sleepy / Night (2)
  { id: "sleepy",      label: "揉眼犯困", group: "sleepy",   file: "sleepy.webp" },
  { id: "yawn",        label: "打哈欠",   group: "sleepy",   file: "yawn.webp" },
];

export const ACTION_BY_ID = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
export const GROUP_BY_ID = Object.fromEntries(MOOD_GROUPS.map((g) => [g.id, g]));

export function getMoodLock() {
  const v = shared(MOOD_LOCK_SHARED_KEY);
  return v && v !== "auto" && ACTION_BY_ID[v] ? v : "auto";
}

export function setMoodLock(id) {
  const val = id && id !== "auto" && ACTION_BY_ID[id] ? id : "auto";
  setShared(MOOD_LOCK_SHARED_KEY, val);
  const ms = moodState();
  if (val !== "auto") {
    ms.currentAction = val;
    ms.lastChangedAt = Date.now();
  }
}

export function moodState() {
  let ms = globalThis[MOOD_STATE_KEY];
  if (!ms) {
    const now = Date.now();
    ms = {
      currentAction: "wave",
      moodLabel: "打招呼",
      moodGroup: "calm",
      lastChangedAt: now,
      nextDriftAt: now + 7000, // greet briefly on first summon, then settle calmly
      overrideAction: null,
      overrideUntil: 0,
      overrideReason: "",
      prevStatuses: new Map(),
      seeded: false,
      lastBusy: false,
      lastAskAction: "think",
      recentHistory: ["wave"],
      blockedSince: 0,
      happiness: 72,
      energy: 78,
    };
    globalThis[MOOD_STATE_KEY] = ms;
  }
  return ms;
}

function pickFrom(pool, avoidList = []) {
  const valid = pool.filter((id) => ACTION_BY_ID[id]);
  if (!valid.length) return "idle";
  const fresh = valid.filter((id) => !avoidList.includes(id));
  const src = fresh.length ? fresh : valid;
  return src[Math.floor(Math.random() * src.length)];
}

function pushRecent(ms, actionId) {
  ms.recentHistory = [...(ms.recentHistory || []).slice(-3), actionId];
}

function readCachedCpuPct() {
  try {
    const sp = (spaces() ?? []).find((s) => s.active);
    const machine = sp?.machine || "cpu_dev_env";
    const full = globalThis[Symbol.for("herdr.serverMonitor.cache.v1")]?.get(machine);
    if (full) return full.cgroup ? full.cgroup.cpuPct : full.host?.cpuPct ?? 0;
    const lite = globalThis[Symbol.for("herdr.serverMonitor.badge.v1")]?.get(machine);
    if (lite) return lite.cpuPct ?? 0;
  } catch {}
  return 0;
}

function readCachedMinQuotaPct() {
  try {
    const qs = globalThis[Symbol.for("herdr.aiQuota.store.v1")];
    if (!qs) return 100;
    const vals = [];
    if (qs.agy?.ok && typeof qs.agy.geminiWeekly === "number") vals.push(qs.agy.geminiWeekly);
    if (qs.codex?.ok && typeof qs.codex.weekly?.remainingPct === "number") vals.push(qs.codex.weekly.remainingPct);
    return vals.length ? Math.min(...vals) : 100;
  } catch {}
  return 100;
}

export function triggerPetReaction(kind, questionText = "") {
  const ms = moodState();
  const now = Date.now();
  if (kind === "ask_start") {
    const q = String(questionText || "");
    if (/报错|error|bug|异常|失败|排查|debug|log/i.test(q)) {
      ms.lastAskAction = "inspect";
    } else if (/文档|原理|概念|解释|论文|区别|为什么/i.test(q)) {
      ms.lastAskAction = "book";
    } else if (/命令|脚本|代码|重构|写/i.test(q)) {
      ms.lastAskAction = "laptop";
    } else if (/夸|可爱|喜欢|害羞|笨|漂亮/i.test(q)) {
      ms.lastAskAction = "shy";
    } else {
      ms.lastAskAction = "think";
    }
    ms.currentAction = ms.lastAskAction;
    ms.lastChangedAt = now;
    return;
  }
  if (kind === "ask_done") {
    ms.happiness = Math.min(100, ms.happiness + 6);
    const act = ms.lastAskAction === "shy"
      ? "shy"
      : pickFrom(["wink", "proud", "salute", "happy_blink"], ms.recentHistory);
    ms.overrideAction = act;
    ms.overrideUntil = now + 14000;
    ms.overrideReason = "回答完成";
    ms.currentAction = act;
    ms.lastChangedAt = now;
    pushRecent(ms, act);
    return;
  }
  if (kind === "ask_error") {
    ms.overrideAction = "surprised";
    ms.overrideUntil = now + 10000;
    ms.overrideReason = "请求异常";
    ms.currentAction = "surprised";
    ms.lastChangedAt = now;
    pushRecent(ms, "surprised");
    return;
  }
  if (kind === "chat_open") {
    // Greet gently when opening chat if currently sleepy/pouting
    if (ms.currentAction === "sleepy" || ms.currentAction === "yawn") {
      ms.overrideAction = "wave";
      ms.overrideUntil = now + 6000;
      ms.currentAction = "wave";
      ms.lastChangedAt = now;
    }
    return;
  }
  if (kind === "toast_blocked") {
    ms.overrideAction = "alert";
    ms.overrideUntil = now + 12000;
    ms.overrideReason = "待确认通知";
    ms.currentAction = "alert";
    ms.lastChangedAt = now;
    pushRecent(ms, "alert");
    return;
  }
  if (kind === "toast_error") {
    ms.overrideAction = "surprised";
    ms.overrideUntil = now + 11000;
    ms.overrideReason = "异常通知";
    ms.currentAction = "surprised";
    ms.lastChangedAt = now;
    pushRecent(ms, "surprised");
    return;
  }
  if (kind === "toast_done") {
    ms.happiness = Math.min(100, ms.happiness + 10);
    const act = pickFrom(["cheer", "proud", "salute", "wink"], ms.recentHistory);
    ms.overrideAction = act;
    ms.overrideUntil = now + 11000;
    ms.overrideReason = "任务完成通知";
    ms.currentAction = act;
    ms.lastChangedAt = now;
    pushRecent(ms, act);
    return;
  }
  if (kind === "toast_warning") {
    const act = pickFrom(["alert", "inspect"], ms.recentHistory);
    ms.overrideAction = act;
    ms.overrideUntil = now + 9000;
    ms.overrideReason = "提醒通知";
    ms.currentAction = act;
    ms.lastChangedAt = now;
    pushRecent(ms, act);
    return;
  }
  if (kind === "toast_info") {
    const act = pickFrom(["wave", "salute"], ms.recentHistory);
    ms.overrideAction = act;
    ms.overrideUntil = now + 8000;
    ms.overrideReason = "系统通知";
    ms.currentAction = act;
    ms.lastChangedAt = now;
    pushRecent(ms, act);
  }
}

function chooseAmbientAction(ms, { workingCount, blockedCount, cpuPct, minQuota, hour }) {
  // 1. High-priority ambient conditions
  if (blockedCount > 0) {
    const waitMs = ms.blockedSince ? Date.now() - ms.blockedSince : 0;
    return waitMs > 120000
      ? pickFrom(["pout", "alert"], [])
      : pickFrom(["alert", "surprised"], []);
  }

  if (cpuPct >= 82 && Math.random() < 0.45) {
    return pickFrom(["surprised", "coffee", "inspect"], ms.recentHistory);
  }

  if (minQuota < 25 && Math.random() < 0.35) {
    return pickFrom(["pout", "sleepy", "tea"], ms.recentHistory);
  }

  // 2. Agents actively working -> focus & cheer pool
  if (workingCount > 0) {
    const workPool = hour >= 23 || hour < 6
      ? ["laptop", "coffee", "inspect", "notes", "cheer", "sleepy"]
      : ["laptop", "notes", "book", "inspect", "think", "coffee", "cheer", "idle"];
    return pickFrom(workPool, ms.recentHistory);
  }

  // 3. Time-of-day organic mood pool when workspace is calm
  if (hour >= 6 && hour < 10) {
    return pickFrom(["stretch", "coffee", "wave", "idle", "happy_blink", "cheer", "music"], ms.recentHistory);
  }
  if (hour >= 10 && hour < 14) {
    return pickFrom(["tea", "idle", "music", "book", "happy_blink", "wink", "hug_star", "notes"], ms.recentHistory);
  }
  if (hour >= 14 && hour < 19) {
    return pickFrom(["tea", "laptop", "book", "notes", "coffee", "stretch", "idle", "inspect", "wink", "salute"], ms.recentHistory);
  }
  if (hour >= 19 && hour < 23) {
    return pickFrom(["tea", "music", "hug_star", "stargaze", "idle", "happy_blink", "shy", "wink", "pout"], ms.recentHistory);
  }
  // Late night (23:00 - 06:00)
  return pickFrom(["sleepy", "yawn", "stargaze", "hug_star", "coffee", "tea", "idle"], ms.recentHistory);
}

// Evaluates current mood & action. Purely reactive on render + called by low-frequency (15s) drift timer.
export function resolveCurrentMood(petBusy = false, now = Date.now(), allowDrift = false) {
  const ms = moodState();
  const lock = getMoodLock();
  if (lock !== "auto") {
    const info = ACTION_BY_ID[lock] || ACTION_BY_ID.idle;
    const grp = GROUP_BY_ID[info.group] || MOOD_GROUPS[0];
    return {
      action: info,
      group: grp,
      locked: true,
      spritePath: `mods/navi-pet/sprites/${info.file}`,
      statusText: `${grp.label} · ${info.label}`,
    };
  }

  const list = agents() ?? [];
  let blockedCount = 0;
  let workingCount = 0;

  if (!ms.seeded) {
    for (const a of list) ms.prevStatuses.set(a.address, a.status);
    ms.seeded = true;
  } else {
    for (const a of list) {
      const prev = ms.prevStatuses.get(a.address);
      if (prev !== a.status) {
        if (a.status === "blocked") {
          ms.overrideAction = "alert";
          ms.overrideUntil = now + 15000;
          ms.overrideReason = "等待确认";
          ms.currentAction = "alert";
          ms.lastChangedAt = now;
        } else if (prev === "working" && a.status === "done") {
          ms.happiness = Math.min(100, ms.happiness + 12);
          const act = pickFrom(["proud", "cheer", "wink", "salute"], ms.recentHistory);
          ms.overrideAction = act;
          ms.overrideUntil = now + 18000;
          ms.overrideReason = "任务完成";
          ms.currentAction = act;
          ms.lastChangedAt = now;
          pushRecent(ms, act);
        }
        ms.prevStatuses.set(a.address, a.status);
      }
    }
  }

  for (const a of list) {
    if (a.status === "blocked") blockedCount += 1;
    else if (a.status === "working") workingCount += 1;
  }

  if (blockedCount > 0) {
    if (!ms.blockedSince) ms.blockedSince = now;
  } else {
    ms.blockedSince = 0;
  }

  let chosen = ms.currentAction || "idle";

  if (petBusy) {
    chosen = ms.lastAskAction || "think";
  } else if (ms.overrideAction && now < ms.overrideUntil) {
    chosen = ms.overrideAction;
  } else {
    if (ms.overrideAction) {
      ms.overrideAction = null;
      ms.overrideUntil = 0;
      ms.overrideReason = "";
      ms.nextDriftAt = Math.min(ms.nextDriftAt, now);
    }
    if (allowDrift && now >= ms.nextDriftAt) {
      const hour = new Date(now).getHours();
      const cpuPct = readCachedCpuPct();
      const minQuota = readCachedMinQuotaPct();
      chosen = chooseAmbientAction(ms, { workingCount, blockedCount, cpuPct, minQuota, hour });
      ms.currentAction = chosen;
      ms.lastChangedAt = now;
      // Calm unhurried cadence: stay in each mood/action for 30~50 seconds
      ms.nextDriftAt = now + 30000 + Math.floor(Math.random() * 20000);
      pushRecent(ms, chosen);
    }
  }

  const info = ACTION_BY_ID[chosen] || ACTION_BY_ID.idle;
  const grp = GROUP_BY_ID[info.group] || MOOD_GROUPS[0];
  return {
    action: info,
    group: grp,
    locked: false,
    spritePath: `mods/navi-pet/sprites/${info.file}`,
    statusText: `${grp.label} · ${info.label}`,
  };
}
