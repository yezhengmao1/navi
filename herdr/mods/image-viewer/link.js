import { openOverlay } from "herdr";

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
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith("/")) return cleaned;
  if (!cwd) return cleaned;
  const base = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd.slice(0, -1) : cwd;
  return `${base}/${cleaned}`;
}

export async function handleLink(click) {
  const link = click?.link;
  const src = click?.source;
  if (!link || link.kind !== "file") return "pass";
  const candidate = link.path || link.raw;
  if (!candidate) return "pass";
  const resolved = resolvePath(candidate, src?.cwd);
  if (!resolved || !/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(resolved)) return "pass";
  openOverlay({
    mod: "image-viewer",
    kind: "dialog",
    width: 0.88,
    height: 0.9,
    props: {
      path: resolved,
      on: src?.machine ?? null,
    },
  });
  return "handled";
}
