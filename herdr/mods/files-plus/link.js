import { exec, notify, run, setShared, settings, window } from "herdr";
import * as fs from "fs/promises";
import { openInNvim, isBinaryPath } from "./nvim-bridge.js";
import { isMdPath } from "./md-view.js";

function stripScheme(raw) {
  let cleaned = String(raw || "").trim().replace(/[?#].*$/, "");
  if (/^file:\/\//i.test(cleaned)) {
    let rest = cleaned.replace(/^file:\/\//i, "");
    if (!rest.startsWith("/")) {
      const slash = rest.indexOf("/");
      if (slash < 0) return null;
      rest = rest.slice(slash);
    }
    try { rest = decodeURIComponent(rest); } catch {}
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    return rest;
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
    try { rest = decodeURIComponent(rest); } catch {}
    if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
    return rest;
  }
  return cleaned;
}

function parentDir(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return idx > 0 ? s.slice(0, idx) : "";
}

function buildCandidates(cleaned, cwd) {
  if (!cleaned) return [];
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith("/")) return [cleaned];
  const rel = cleaned.replace(/^\.[\\/]/, "");
  if (!cwd) return [rel];
  const normCwd = String(cwd).replace(/[\\/]+$/, "");
  const cands = [`${normCwd}/${rel}`];
  // Smart deduplication: e.g. cwd="/zmye/code/zmye-eval" and link="zmye-eval/evalsets/.../README.md"
  const firstSeg = rel.split(/[\\/]/)[0];
  if (firstSeg) {
    const parts = normCwd.split("/");
    const hitIdx = parts.lastIndexOf(firstSeg);
    if (hitIdx > 0) {
      const prefix = parts.slice(0, hitIdx).join("/");
      const deduped = `${prefix}/${rel}`;
      if (!cands.includes(deduped)) cands.push(deduped);
    }
  }
  return cands;
}

async function pickExistingPath(cands, on) {
  if (cands.length <= 1) return cands[0] || null;
  if (!on && window()?.platform === "windows" && !settings()?.wsl) {
    for (const c of cands) {
      try {
        if (await fs.exists(c.replace(/\//g, "\\"))) return c;
      } catch {}
    }
    return cands[0];
  }
  try {
    const r = await exec("sh", ["-c", 'for p in "$@"; do if [ -f "$p" ]; then printf "%s" "$p"; exit 0; fi; done', "_", ...cands], { on, timeout: 4000 });
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch {}
  return cands[0];
}

export async function handleLink(click) {
  const link = click?.link;
  const src = click?.source;
  if (!link) return "pass";
  if (link.kind !== "file" && link.kind !== "url") return "pass";
  const candidate = link.kind === "url" ? (link.url || link.raw) : (link.path || link.raw);
  if (!candidate) return "pass";
  if (link.kind === "url" && !/^sandbox:/i.test(String(candidate).trim())) return "pass";

  const cleaned = stripScheme(candidate);
  if (!cleaned) return "pass";
  const on = src?.machine ?? (src?.terminal?.includes("/") ? src.terminal.split("/")[0] : null);
  const cands = buildCandidates(cleaned, src?.cwd);
  const resolved = await pickExistingPath(cands, on);
  if (!resolved) return "pass";

  // Markdown files (.md/.markdown/.mdx): open directly in the right-side Files panel rendered viewer!
  if (isMdPath(resolved)) {
    const req = { path: resolved, on, seq: Date.now() };
    globalThis[Symbol.for("herdr.filesOpenMdReq.v1")] = req;
    setShared("files-plus.openMdSeq", req.seq);
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
    return "handled";
  }

  // Only handle non-md links when they are sandbox: URLs
  if (link.kind !== "url") return "pass";

  if (isBinaryPath(resolved)) {
    notify({
      title: "跳过二进制文件",
      body: resolved,
      level: "info",
      timeout: 3500,
    });
    return "handled";
  }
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
