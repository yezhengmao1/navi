import { notify } from "herdr";
import { openInNvim, isBinaryPath } from "./nvim-bridge.js";

function resolveSandboxPath(raw, cwd) {
  if (!raw) return null;
  let cleaned = String(raw).trim().replace(/[?#].*$/, "");
  if (!/^sandbox:/i.test(cleaned)) return null;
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
  if (/^[A-Za-z]:[\\/]/.test(rest) || rest.startsWith("/")) return rest;
  if (!cwd) return rest;
  const base = cwd.endsWith("/") || cwd.endsWith("\\") ? cwd.slice(0, -1) : cwd;
  return `${base}/${rest.replace(/^\.[\\/]/, "")}`;
}

function parentDir(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx > 0 ? s.slice(0, idx) : "";
}

export async function handleLink(click) {
  const link = click?.link;
  const src = click?.source;
  if (!link || link.kind !== "url") return "pass";
  const candidate = link.url || link.raw;
  if (!candidate || !/^sandbox:/i.test(String(candidate).trim())) return "pass";
  const resolved = resolveSandboxPath(candidate, src?.cwd);
  if (!resolved) return "pass";
  if (isBinaryPath(resolved)) {
    notify({
      title: "跳过二进制文件",
      body: resolved,
      level: "info",
      timeout: 3500,
    });
    return "handled";
  }
  const on = src?.machine ?? (src?.terminal?.includes("/") ? src.terminal.split("/")[0] : null);
  await openInNvim(
    {
      fullPath: resolved,
      root: src?.cwd || parentDir(resolved),
      on,
      shift: false,
    },
    null
  );
  return "handled";
}
