import { openOverlay } from "herdr";

function extractPage(raw) {
  const m = String(raw || "").match(/[#&?]page=(\d+)/i);
  if (!m) return 1;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function resolvePath(raw, cwd) {
  if (!raw) return null;
  let cleaned = String(raw).trim().replace(/[?#].*$/, "");
  if (/^file:\/\//i.test(cleaned)) {
    let rest = cleaned.replace(/^file:\/\//i, "");
    if (!rest.startsWith("/")) {
      const slash = rest.indexOf("/");
      if (slash < 0) return null;
      rest = rest.slice(slash);
    }
    let decoded = rest;
    try {
      decoded = decodeURIComponent(rest);
    } catch {}
    if (/^\/[A-Za-z]:/.test(decoded)) decoded = decoded.slice(1);
    return decoded;
  }
  if (/^sandbox:/i.test(cleaned)) {
    let rest = cleaned.replace(/^sandbox:/i, "");
    if (/^\/\/localhost\//i.test(rest)) {
      rest = rest.slice("//localhost".length);
    } else if (rest.startsWith("///")) {
      rest = rest.slice(2);
    } else if (rest.startsWith("//")) {
      rest = rest.slice(1);
    }
    try {
      rest = decodeURIComponent(rest);
    } catch {}
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    cleaned = rest;
  }
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith("/")) return cleaned;
  if (!cwd) return cleaned;
  const base = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd.slice(0, -1) : cwd;
  return `${base}/${cleaned.replace(/^\.[\\/]/, "")}`;
}

export async function handleLink(click) {
  const link = click?.link;
  const src = click?.source;
  if (!link) return "pass";
  if (link.kind !== "file" && link.kind !== "url") return "pass";
  const candidate = link.kind === "url" ? (link.url || link.raw) : (link.path || link.raw);
  if (!candidate) return "pass";
  if (link.kind === "url" && !/^(sandbox|file):/i.test(String(candidate).trim())) return "pass";
  const resolved = resolvePath(candidate, src?.cwd);
  if (!resolved || !/\.pdf$/i.test(resolved)) return "pass";
  const on = src?.machine ?? (src?.terminal?.includes("/") ? src.terminal.split("/")[0] : null);
  openOverlay({
    mod: "pdf-viewer",
    kind: "dialog",
    width: 0.9,
    height: 0.92,
    props: {
      path: resolved,
      on,
      page: extractPage(candidate),
    },
  });
  return "handled";
}
