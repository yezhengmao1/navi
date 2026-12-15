import { closeOverlay, layout, layoutOptions, openOverlay, run, setShared, settings, shared, window } from "herdr";

export const SIDEBAR = { id: "sidebar" };
export const DEFAULT_SIDEBAR_WIDTH = 268;
export const MIN_DRAWER_WIDTH = 256;
export const AUTO_HIDE_KEY = "sidebar.autoHide";
export const expanded = width => typeof width === "number" && width >= 160;
export const railWidth = () => window()?.platform === "macos" ? 76 : 44;
export const sidebarMode = () => layoutOptions().sidebar_button === "hide" ? "hide" : "rail";
export const sidebarWidthKey = (name = shared("layout")) => JSON.stringify(["sidebar.width", name]);
export const resizeSidebar = px => run("layout.resize", { ...SIDEBAR, px });
// A hidden sidebar leaves the sheet at the window's edge, so a margin takes its place.
// Both changes go out together: one resize for the terminals, not two.
const MARGIN = { id: "sheet-left-margin" };
export const hideSidebar = () => { run("layout.hide", SIDEBAR); run("layout.show", MARGIN); };
export const showSidebar = () => { run("layout.show", SIDEBAR); run("layout.hide", MARGIN); };

const hover = (globalThis[Symbol.for("herdr.sidebarHover.v4")] ??= {
  railParts: new Set(),
  drawerId: null,
  drawerWidth: DEFAULT_SIDEBAR_WIDTH,
  drawerOver: false,
  drawerInst: null,
  menus: 0,
  dragging: false,
  openTimer: null,
  closeTimer: null,
  fallbackTimer: null,
  openedAt: 0,
  openGraceUntil: 0,
  foldCooldownUntil: 0,
  wantCloseAt: 0,
  lastLogicalX: -1,
  lastLogicalY: -1,
  lastMoveAt: 0,
});

function isWindowInteractive() {
  const win = window();
  return !win || (win.active !== false && win.visible !== false);
}

const SYNC_KEY = Symbol.for("herdr.sidebarSync.v2");
export const MACHINES_FOLDED_KEY = "sidebar.machines.folded";
export const SPACES_FOLDED_KEY = "sidebar.spaces.folded";
export const HELPERS_FOLDED_KEY = "sidebar.helpers.folded";

export function getSidebarSync() {
  let s = globalThis[SYNC_KEY];
  if (!s) {
    s = {
      scrollTop: 0,
      viewportH: 0,
      contentH: 0,
      lastRevealedSpace: null,
      listeners: new Set(),
    };
    globalThis[SYNC_KEY] = s;
  }
  return s;
}

export function getMachinesFoldedSet() {
  const arr = shared(MACHINES_FOLDED_KEY);
  return new Set(Array.isArray(arr) ? arr : []);
}

export function setMachinesFoldedSet(set) {
  setShared(MACHINES_FOLDED_KEY, [...set]);
  notifySidebarSync();
}

export function getSpacesFoldedSet() {
  const arr = shared(SPACES_FOLDED_KEY);
  return new Set(Array.isArray(arr) ? arr : []);
}

export function setSpacesFoldedSet(set) {
  setShared(SPACES_FOLDED_KEY, [...set]);
  notifySidebarSync();
}

export function getHelperChoicesObj() {
  const obj = shared(HELPERS_FOLDED_KEY);
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
}

export function setHelperChoicesObj(obj) {
  setShared(HELPERS_FOLDED_KEY, obj);
  notifySidebarSync();
}

export function subscribeSidebarSync(fn) {
  const s = getSidebarSync();
  s.listeners.add(fn);
  return () => s.listeners.delete(fn);
}

export function notifySidebarSync() {
  const s = getSidebarSync();
  for (const fn of [...s.listeners]) {
    try { fn(); } catch {}
  }
}

export function clampSidebarScroll() {
  const s = getSidebarSync();
  const max = Math.max(0, (s.contentH || 0) - (s.viewportH || 0));
  if (s.scrollTop > max) s.scrollTop = max;
  if (s.scrollTop < 0) s.scrollTop = 0;
  return s.scrollTop;
}

export function scrollSidebarBy(deltaY) {
  const s = getSidebarSync();
  const before = s.scrollTop;
  const max = Math.max(0, (s.contentH || 0) - (s.viewportH || 0));
  s.scrollTop = Math.max(0, Math.min(max, s.scrollTop - deltaY));
  if (s.scrollTop !== before) notifySidebarSync();
}

export function revealSidebarRange(yStart, yEnd, notify = true) {
  const s = getSidebarSync();
  if (!s.viewportH || yEnd <= yStart) return;
  const before = s.scrollTop;
  if (yStart < s.scrollTop) {
    s.scrollTop = Math.max(0, yStart - 6);
  } else if (yEnd > s.scrollTop + s.viewportH) {
    s.scrollTop = Math.max(0, yEnd - s.viewportH + 10);
  }
  clampSidebarScroll();
  if (notify && s.scrollTop !== before) notifySidebarSync();
}

export function isAutoHide() {
  return shared(AUTO_HIDE_KEY) === true;
}

export function isDrawerOpen() {
  return Boolean(hover.drawerId);
}

export function registerDrawerView(view) {
  hover.drawerInst = view;
}

function cancelHoverTimers() {
  hover.openTimer?.cancel();
  hover.openTimer = null;
  hover.closeTimer?.cancel();
  hover.closeTimer = null;
  hover.fallbackTimer?.cancel();
  hover.fallbackTimer = null;
  hover.wantCloseAt = 0;
}

export function closeFloatingDrawerImmediate() {
  cancelHoverTimers();
  hover.drawerOver = false;
  hover.drawerInst = null;
  hover.railParts.clear();
  hover.dragging = false;
  if (hover.drawerId) {
    const id = hover.drawerId;
    hover.drawerId = null;
    try { closeOverlay(id); } catch {}
  }
}

export function closeFloatingDrawer(cx = null) {
  cancelHoverTimers();
  hover.drawerOver = false;
  if (hover.drawerInst && cx && typeof hover.drawerInst.animateClose === "function") {
    hover.drawerInst.animateClose(cx, () => closeFloatingDrawerImmediate());
    return;
  }
  closeFloatingDrawerImmediate();
}

export function onDrawerClosed(overlayId) {
  if (overlayId && hover.drawerId === overlayId) {
    hover.drawerId = null;
    hover.drawerOver = false;
    hover.drawerInst = null;
    hover.railParts.clear();
    hover.dragging = false;
    cancelHoverTimers();
  }
}

export function setSidebarMenuOpen(delta, cx = null) {
  hover.menus = Math.max(0, hover.menus + delta);
  if (hover.menus === 0 && hover.drawerId && !hover.drawerOver && cx) {
    scheduleDrawerClose(cx, 120, true);
  }
}

export function setSidebarDragging(active) {
  hover.dragging = Boolean(active);
}

export function rememberWidth(root, sidebar) {
  if (!sidebar || (!sidebar.hidden && expanded(sidebar.size?.px))) return;
  const key = sidebarWidthKey();
  if (expanded(shared(key))) return;
  const source = root?.cloned_from?.name;
  const inherited = [
    sidebar.size?.px,
    source ? shared(sidebarWidthKey(source)) : null,
    shared("sidebar.width"),
  ].find(expanded);
  if (inherited !== undefined) setShared(key, inherited);
}

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function isPointerInsideDrawer(lx, ly, width) {
  if (typeof lx !== "number" || lx < 0) return false;
  if (lx > width + 2) return false;
  if (typeof ly === "number" && ly < 0) return false;
  return true;
}

export function openFloatingDrawer() {
  // Never react when another OS window has focus (prevents hover flicker across windows).
  if (!isWindowInteractive()) return;

  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar || sidebar.hidden) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  if (expanded(width)) return; // Already docked open; never need floating overlay
  if (hover.drawerId) {
    hover.drawerOver = true;
    hover.wantCloseAt = 0;
    hover.drawerInst?.cancelCloseAndOpen?.();
    return;
  }
  rememberWidth(root, sidebar);
  const remembered = shared(sidebarWidthKey());
  const targetWidth = Math.max(MIN_DRAWER_WIDTH, expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);

  const now = Date.now();
  // If a fresh mouse move already bolted far right past the drawer before the 25ms timer fired, skip opening.
  if (
    hover.lastMoveAt > 0 &&
    now - hover.lastMoveAt < 180 &&
    !isPointerInsideDrawer(hover.lastLogicalX, hover.lastLogicalY, targetWidth)
  ) {
    return;
  }

  hover.drawerWidth = targetWidth;
  // Clear railParts once the drawer covers the rail — covered rail parts never fire mouse-leave.
  hover.railParts.clear();
  hover.dragging = false;
  hover.drawerOver = true;
  hover.wantCloseAt = 0;
  hover.openedAt = now;
  hover.openGraceUntil = now + 180;
  hover.drawerId = openOverlay({
    mod: "sheet-side-plus",
    kind: "window",
    frame: "none",
    at: { x: 0, y: 0 },
    width: targetWidth,
    height: 1.0,
    props: { part: "drawer", width: targetWidth, rail: railWidth() },
  });
}

function scheduleDrawerClose(cx, delayMs = 95, fromDrawer = true) {
  if (!hover.drawerId) return;
  if (hover.menus > 0 || hover.dragging) return;
  const now = Date.now();
  const wait = Math.max(delayMs, hover.openGraceUntil - now);
  if (!hover.wantCloseAt || now + wait < hover.wantCloseAt) {
    hover.wantCloseAt = now + wait;
  }

  if (fromDrawer && cx) {
    hover.closeTimer?.cancel();
    hover.closeTimer = cx.timer.after(wait, (cx) => {
      hover.closeTimer = null;
      if (!hover.drawerId) return;
      if (hover.menus > 0 || hover.dragging) return;
      if (hover.drawerOver) return;
      closeFloatingDrawer(cx);
    });
    return;
  }

  // Called from docked layout block: drawer's own 80ms watchdog smoothly animates close with its own cx;
  // this fallback guarantees closure even if the drawer view didn't tick.
  if (cx && !hover.fallbackTimer) {
    hover.fallbackTimer = cx.timer.after(wait + 140, () => {
      hover.fallbackTimer = null;
      if (!hover.drawerId) return;
      if (hover.menus > 0 || hover.dragging) return;
      if (hover.drawerOver) return;
      closeFloatingDrawerImmediate();
    });
  }
}

export function onDrawerWatchdogTick(cx) {
  if (!hover.drawerId) return;
  // Immediately dismiss if Herdr lost OS window focus or became hidden (e.g. Alt-Tab / overlapping window).
  if (!isWindowInteractive()) {
    hover.foldCooldownUntil = Date.now() + 200;
    closeFloatingDrawerImmediate();
    return;
  }
  if (hover.menus > 0 || hover.dragging) return;
  const now = Date.now();
  if (hover.wantCloseAt > 0 && now >= hover.wantCloseAt && !hover.drawerOver) {
    closeFloatingDrawer(cx);
    return;
  }
  // Only honor mouse coordinates recorded AFTER this drawer opened, so stale coordinates can never cause flicker.
  if (
    hover.lastMoveAt > hover.openedAt &&
    now >= hover.openGraceUntil &&
    !hover.drawerOver &&
    !isPointerInsideDrawer(hover.lastLogicalX, hover.lastLogicalY, hover.drawerWidth || DEFAULT_SIDEBAR_WIDTH)
  ) {
    closeFloatingDrawer(cx);
  }
}

export function onSidebarPartHover(part, over, cx) {
  if (!over) {
    hover.railParts.delete(part);
    if (hover.railParts.size === 0) {
      hover.openTimer?.cancel();
      hover.openTimer = null;
    }
    return;
  }

  // Ignore hover completely when another window is focused (prevents flicker & unintended popouts).
  if (!isWindowInteractive()) {
    hover.openTimer?.cancel();
    hover.openTimer = null;
    return;
  }

  hover.railParts.add(part);
  hover.closeTimer?.cancel();
  hover.closeTimer = null;
  hover.fallbackTimer?.cancel();
  hover.fallbackTimer = null;
  hover.wantCloseAt = 0;

  if (Date.now() < hover.foldCooldownUntil) return;
  if (sidebarMode() === "hide") return;

  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar || sidebar.hidden) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  // Snappy 25ms hover intent -> opens smooth slide-out floating drawer (ZERO terminal squeeze!)
  if (!expanded(width)) {
    if (hover.drawerId) {
      hover.drawerOver = true;
      hover.drawerInst?.cancelCloseAndOpen?.();
    } else if (!hover.openTimer) {
      hover.openTimer = cx.timer.after(25, () => {
        hover.openTimer = null;
        if (isWindowInteractive() && hover.railParts.size > 0 && Date.now() >= hover.foldCooldownUntil) {
          openFloatingDrawer();
        }
      });
    }
  }
}

export function onDrawerHover(over, cx) {
  if (!isWindowInteractive()) {
    if (hover.drawerId) closeFloatingDrawerImmediate();
    return;
  }
  hover.drawerOver = Boolean(over);
  if (over) {
    hover.closeTimer?.cancel();
    hover.closeTimer = null;
    hover.fallbackTimer?.cancel();
    hover.fallbackTimer = null;
    hover.wantCloseAt = 0;
    hover.drawerInst?.cancelCloseAndOpen?.(cx);
  } else {
    scheduleDrawerClose(cx, 95, true);
  }
}

function handleWindowMove(e, cx, fromDrawer) {
  if (!isWindowInteractive()) return;
  const x = e?.position?.x;
  const y = e?.position?.y;
  if (typeof x !== "number") return;
  const z = settings()?.zoom || 1;
  const lx = x / z;
  const ly = typeof y === "number" ? y / z : 0;
  hover.lastLogicalX = lx;
  hover.lastLogicalY = ly;
  hover.lastMoveAt = Date.now();

  if (!hover.drawerId) return;
  if (hover.menus > 0 || hover.dragging) return;

  const inside = isPointerInsideDrawer(lx, ly, hover.drawerWidth || DEFAULT_SIDEBAR_WIDTH);
  if (inside) {
    hover.drawerOver = true;
    hover.closeTimer?.cancel();
    hover.closeTimer = null;
    hover.fallbackTimer?.cancel();
    hover.fallbackTimer = null;
    hover.wantCloseAt = 0;
    if (fromDrawer) hover.drawerInst?.cancelCloseAndOpen?.(cx);
  } else {
    hover.drawerOver = false;
    scheduleDrawerClose(cx, 85, fromDrawer);
  }
}

export function onDrawerWindowMove(e, cx) {
  handleWindowMove(e, cx, true);
}

export function onDockedWindowMove(e, cx) {
  handleWindowMove(e, cx, false);
}

export function onDrawerMouseDownOut(cx) {
  if (!hover.drawerId) return;
  if (hover.menus > 0 || hover.dragging) return;
  closeFloatingDrawer(cx);
}

export function pinSidebarOpen() {
  closeFloatingDrawerImmediate();
  setShared(AUTO_HIDE_KEY, false);
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
  rememberWidth(root, sidebar);
  const remembered = shared(sidebarWidthKey());
  if (!expanded(width)) {
    resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
  }
  if (sidebar.hidden) showSidebar();
}

export function toggleSidebar() {
  const root = layout();
  const sidebar = findNode(root, SIDEBAR.id);
  if (!sidebar) return;
  const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;

  // If floating drawer is open, hidden, or folded to rail -> pin permanently open!
  if (hover.drawerId || sidebar.hidden || !expanded(width)) {
    pinSidebarOpen();
    return;
  }

  // Currently pinned open -> fold into Edge-style 44px rail (hover slides out floating overlay)
  closeFloatingDrawerImmediate();
  hover.foldCooldownUntil = Date.now() + 360;
  setShared(AUTO_HIDE_KEY, true);
  setShared(sidebarWidthKey(), width);
  if (sidebarMode() === "hide") {
    hideSidebar();
  } else {
    resizeSidebar(railWidth());
  }
}
