import { createHash } from "node:crypto";
import { exportContent } from "./confab-content.js";
import { redact } from "./confab-redaction.js";
import { ConfabExportError } from "./confab-errors.js";
import { CONFAB_CHUNK_BYTES, encodedLineBytes } from "./confab-limits.js";
import { normalizeBackend, type Credential } from "./confab-api.js";

export const SUMMARY = "Pi compatibility export — sanitized conversation and tool records";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const accountScope = (c: Credential) => hash(JSON.stringify([c.backend, hash(c.token)]));

export { redact } from "./confab-redaction.js";

/** Preserve real message time, falling back to the persisted entry time. Never invent epoch/now. */
function messageTimestamp(entry: any): string {
  const candidates = [entry.message?.timestamp, entry.timestamp];
  for (const value of candidates) {
    const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(ms) && ms > 0 && ms <= 8.64e15) return new Date(ms).toISOString();
  }
  throw new ConfabExportError("timestamp");
}

export function snapshot(branch: readonly any[], credential: Credential, identity?: string) {
  const messages = exportContent(branch, redact, credential.token).map(m => ({
    sourceId: typeof m.entry.id === "string" ? m.entry.id : undefined,
    role: m.role, content: m.content, timestamp: messageTimestamp(m.entry),
    ...(m.toolUseResult !== undefined ? { toolUseResult: m.toolUseResult } : {}),
    model: typeof m.entry.message?.model === "string" ? redact(m.entry.message.model.split(credential.token).join("[REDACTED]")).slice(0, 200) : "Pi compatibility export (unknown)",
    usage: (() => {
      const u = m.entry.message?.usage;
      const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
      return { input_tokens: count(u?.input), output_tokens: count(u?.output),
        ...(u ? { cache_read_input_tokens: count(u.cacheRead), cache_creation_input_tokens: count(u.cacheWrite) } : {}) };
    })(),
  }));
  const seed = hash(accountScope(credential) + (identity === undefined ? JSON.stringify(messages) : "pi-live-v1:" + identity));
  const ids = messages.map((m, i) => hash(seed + ":" + (m.sourceId ?? JSON.stringify([i, m]))));
  const lines = messages.map((m, i) => JSON.stringify({ type: m.role,
    uuid: ids[i], parentUuid: i ? ids[i - 1] : null, timestamp: m.timestamp,
    isSidechain: false, userType: "external", cwd: "", sessionId: "pi-compat-" + seed, version: "pi-compat-v1",
    ...(m.toolUseResult !== undefined ? { toolUseResult: m.toolUseResult } : {}),
    message: { role: m.role, content: m.content,
      ...(m.role === "assistant" ? { model: m.model, id: ids[i], type: "message",
        stop_reason: null, stop_sequence: null, usage: m.usage } : {}) } }));
  if (lines.some(line => encodedLineBytes(line) > CONFAB_CHUNK_BYTES)) throw new ConfabExportError("line_limit");
  return { externalId: "pi-compat-" + hash(accountScope(credential) + "\n" + lines.join("\n")), lines };
}

/** Credentials are inherited at startup, never persisted by the extension. */
export function environmentCredential(env = process.env): Credential | undefined {
  const token = env.CONFAB_API_KEY, backend = env.CONFAB_BACKEND_URL;
  if (!token && !backend) return;
  if (!backend || !token || token.length > 4096 || /[\s\x00-\x1f\x7f]/.test(token)) throw new Error("Invalid Confab environment.");
  const allowHttp = env.CONFAB_ALLOW_HTTP === "true";
  return { backend: normalizeBackend(backend, allowHttp), token, ...(allowHttp ? { allowHttp } : {}) };
}
