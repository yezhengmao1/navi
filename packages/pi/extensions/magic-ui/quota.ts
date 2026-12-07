import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const REFRESH_MS = 5 * 60_000;
const NEW_LOGIN_MESSAGE = "新版 OpenAI ChatGPT 登录尚无已验证的订阅额度查询接口；旧接口不接受此凭证。请查看 https://chatgpt.com/settings/usage 。不会把 API 速率限制当作订阅额度。";

/** Legacy Codex JWT only. Never accept API keys or invent an account ID. */
export function legacyAccountId(token: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    const id = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
    return typeof id === "string" && /^[\w-]{1,200}$/.test(id) ? id : undefined;
  } catch { return undefined; }
}

/** A duration is mandatory: primary/secondary do not always mean 5h/week. */
export function quotaSummary(payload: unknown, now = Date.now()): string | undefined {
  const data = payload as { rate_limit?: { primary_window?: unknown; secondary_window?: unknown } };
  if (!data || typeof data !== "object") return undefined;
  const parts: string[] = [];
  for (const item of [data.rate_limit?.primary_window, data.rate_limit?.secondary_window]) {
    const w = item as { used_percent?: unknown; limit_window_seconds?: unknown; reset_at?: unknown; reset_after_seconds?: unknown } | undefined;
    if (!w || typeof w.used_percent !== "number" || !Number.isFinite(w.used_percent)
      || w.used_percent < 0 || w.used_percent > 100 || typeof w.limit_window_seconds !== "number"
      || !Number.isFinite(w.limit_window_seconds) || w.limit_window_seconds <= 0) continue;
    const seconds = w.limit_window_seconds;
    const label = seconds === 604800 ? "周" : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds}s`;
    const resetMs = typeof w.reset_at === "number" && Number.isFinite(w.reset_at) && w.reset_at > 0 ? w.reset_at * 1000
      : typeof w.reset_after_seconds === "number" && Number.isFinite(w.reset_after_seconds) && w.reset_after_seconds >= 0
        ? now + w.reset_after_seconds * 1000 : NaN;
    const hours = Math.max(0, (resetMs - now) / 3_600_000);
    const reset = Number.isFinite(hours)
      ? `（${hours > 0 && hours < 1 ? "<1" : Math.ceil(hours)} 小时后重置）` : "";
    parts.push(`${label}剩余 ${Number((100 - w.used_percent).toFixed(1))}%${reset}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

export default function registerQuota(pi: ExtensionAPI) {
  let generation = 0;
  let request: AbortController | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const stopPolling = () => { clearInterval(interval); interval = undefined; };
  const clear = (ctx: ExtensionContext) => {
    stopPolling();
    generation++;
    request?.abort();
    request = undefined;
    if (ctx.hasUI) ctx.ui.setStatus("codex-quota", undefined);
  };
  function unsupported(ctx: ExtensionContext): string | undefined {
    const model = ctx.model;
    if (model?.provider === "openai") return NEW_LOGIN_MESSAGE;
    if (model?.provider !== "openai-codex") return "当前模型不是 OpenAI Codex；未查询其他账号或凭证。";
    try {
      if (new URL(model.baseUrl).origin === "https://chatgpt.com" && ctx.modelRegistry.isUsingOAuth(model)) return;
    } catch { /* invalid base URL */ }
    return "仅支持官方 ChatGPT 地址的旧 Codex OAuth，不支持 API key 或自定义网关。";
  }
  async function refresh(ctx: ExtensionContext, manual: boolean) {
    if (!ctx.hasUI) return;
    const reason = unsupported(ctx);
    const model = ctx.model;
    if (reason || !model) {
      if (manual && reason) ctx.ui.notify(reason, "info");
      return;
    }
    if (request) return;
    const failed = (message: string, permanent = false) => {
      ctx.ui.setStatus("codex-quota", undefined);
      if (permanent) stopPolling();
      if (manual) ctx.ui.notify(message, "warning");
    };
    const current = generation;
    const controller = new AbortController();
    request = controller;
    const timer = setTimeout(() => controller.abort(), 15_000);
    timer.unref();
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (generation !== current || controller.signal.aborted) return;
      if (!auth.ok) throw new Error("auth");
      if (auth.baseUrl && new URL(auth.baseUrl).origin !== "https://chatgpt.com") throw new Error("gateway");
      const token = auth.apiKey;
      const account = token && legacyAccountId(token);
      if (!token || !account) {
        failed("凭证没有旧 Codex 账号声明；不尝试额度请求。", true); return;
      }
      const response = await fetch(USAGE_URL, {
        headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": account, Accept: "application/json" },
        signal: controller.signal, redirect: "error",
      });
      if (generation !== current) return;
      if (!response.ok) {
        failed(`额度接口返回 HTTP ${response.status}，未更新额度。`, [401, 403].includes(response.status)); return;
      }
      const summary = quotaSummary(await response.json());
      if (generation !== current || controller.signal.aborted) return;
      if (!summary) { failed("额度响应缺少有效窗口数据，无法显示。"); return; }
      const snapshot = `${summary}（${new Date().toLocaleTimeString()} 快照）`;
      ctx.ui.setStatus("codex-quota", summary);
      if (manual) ctx.ui.notify(snapshot, "info");
    } catch {
      if (generation === current) failed("额度查询失败或超时；未记录认证信息。");
    } finally {
      clearTimeout(timer);
      if (request === controller) request = undefined;
    }
  }
  for (const event of ["session_start", "session_switch", "model_select"] as const) {
    pi.on(event, (_event, ctx) => {
      clear(ctx);
      if (ctx.mode !== "tui" || !ctx.hasUI || unsupported(ctx)) return;
      interval = setInterval(() => { void refresh(ctx, false); }, REFRESH_MS);
      interval.unref();
      void refresh(ctx, false);
    });
  }
  pi.on("session_shutdown", (_event, ctx) => clear(ctx));
  pi.registerCommand("quota", {
    description: "立即刷新 Codex 订阅额度与重置时间（支持的模型每 5 分钟自动刷新）",
    handler: (_args, ctx) => refresh(ctx, true),
  });
}
