import { notify } from "herdr";
import { isHtmlPath, resolveHtmlPath, extractSuffix, prepareAndOpenHtml } from "./html-engine.js";

function baseName(p) {
  return String(p || "").split(/[\\/]/).pop() || p;
}

export async function handleLink(click) {
  const link = click?.link;
  const src = click?.source;
  if (!link) return "pass";
  if (link.kind !== "file" && link.kind !== "url") return "pass";
  const candidate = link.kind === "url" ? (link.url || link.raw) : (link.path || link.raw);
  if (!candidate) return "pass";
  if (link.kind === "url" && !/^(sandbox|file):/i.test(String(candidate).trim())) return "pass";
  const resolved = resolveHtmlPath(candidate, src?.cwd);
  if (!resolved || !isHtmlPath(resolved)) return "pass";

  const on = src?.machine ?? (src?.terminal?.includes("/") ? src.terminal.split("/")[0] : null);
  const suffix = extractSuffix(candidate);
  const name = baseName(resolved);

  if (on) {
    notify({
      title: `正在打开 HTML：${name}`,
      body: `从 ${on} 同步并用浏览器打开…`,
      level: "info",
      timeout: 2200,
    });
  }

  try {
    await prepareAndOpenHtml(resolved, on, { suffix });
  } catch (e) {
    notify({
      title: `无法打开 HTML：${name}`,
      body: e?.message || String(e),
      level: "error",
      timeout: 5000,
    });
  }
  return "handled";
}
