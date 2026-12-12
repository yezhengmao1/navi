// Parser for Pi agent JSONL session logs (ported from herdr-share pi_session.go).

function firstLine(str, max = 120) {
  const s = String(str ?? "").replace(/\r?\n/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function summarizeToolCall(c) {
  const name = String(c?.name || "tool");
  const args = c?.arguments && typeof c.arguments === "object" ? c.arguments : {};
  switch (name) {
    case "bash":
      return `$ ${firstLine(args.command || "...", 120)}`;
    case "read":
    case "edit":
    case "write":
      return `${name} ${args.file_path || args.path || "..."}`;
    case "swarm_add":
      return `swarm_add @${String(args.name || "?").replace(/^@/, "")} [${args.role || ""}]`;
    case "swarm_post": {
      const to = Array.isArray(args.to) ? args.to.map((x) => `@${String(x).replace(/^@/, "")}`).join(" ") : "";
      return `swarm_post → ${to || "@coordinator"}`;
    }
    case "swarm_status":
      return "swarm_status";
    case "swarm_kill":
      return `swarm_kill @${String(args.name || "?").replace(/^@/, "")}`;
    default: {
      const s = JSON.stringify(args);
      return `${name} ${s.length > 90 ? s.slice(0, 90) + "…" : s}`;
    }
  }
}

function extractTextParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out = [];
  for (const part of content) {
    if (part && typeof part === "object" && part.type === "text" && part.text) {
      out.push(String(part.text));
    }
  }
  return out.join("\n");
}

function truncateToolResult(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  const lines = clean.split(/\r?\n/);
  const clipped = lines.slice(0, 6).map((l) => (l.length > 180 ? l.slice(0, 180) + "…" : l));
  let text = clipped.join("\n");
  if (lines.length > 6) text += `\n… (+${lines.length - 6} 行)`;
  if (text.length > 900) text = text.slice(0, 900) + "\n…";
  return text;
}

export function parseSessionChunk(rawText, limit = 120) {
  if (!rawText) return [];
  const lines = rawText.split("\n");
  if (lines.length > 0 && (rawText.length >= 580_000 || !lines[0].trimStart().startsWith("{"))) {
    lines.shift();
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const id = String(obj.id || `m${i}`);
    const ts = String(obj.timestamp || "");
    if (obj.type === "compaction") {
      const summary = String(obj.summary || "").trim();
      if (summary) out.push({ id, role: "compaction", ts, text: summary.slice(0, 1500), toolLines: [] });
      continue;
    }
    if (obj.type !== "message") continue;
    const m = obj.message;
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "");
    if (role === "system") continue;

    if (role === "user") {
      const text = extractTextParts(m.content).trim();
      if (text) out.push({ id, role: "user", ts, text: text.slice(0, 8000), toolLines: [] });
      continue;
    }

    if (role === "assistant") {
      let text = "";
      const toolLines = [];
      if (typeof m.content === "string") {
        text = m.content.trim();
      } else if (Array.isArray(m.content)) {
        const texts = [];
        for (const c of m.content) {
          if (!c || typeof c !== "object") continue;
          if (c.type === "text" && c.text) texts.push(String(c.text));
          else if (c.type === "toolCall") toolLines.push(summarizeToolCall(c));
          // skip thinking / reasoning
        }
        text = texts.join("\n").trim();
      }
      if (text || toolLines.length > 0) {
        out.push({
          id,
          role: "assistant",
          ts,
          model: String(m.model || ""),
          text: text.slice(0, 12000),
          toolLines,
        });
      }
      continue;
    }

    if (role === "toolResult") {
      const text = truncateToolResult(extractTextParts(m.content));
      out.push({
        id,
        role: "tool",
        ts,
        toolName: String(m.toolName || "tool"),
        isError: Boolean(m.isError),
        text,
        toolLines: [],
      });
    }
  }
  if (limit > 0 && out.length > limit) return out.slice(-limit);
  return out;
}

export function parseBoardLines(rawText) {
  if (!rawText) return [];
  const out = [];
  const lines = rawText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.text === "string") {
        out.push({
          key: `${obj.ts || i}-${obj.from || ""}-${i}`,
          ts: String(obj.ts || ""),
          from: String(obj.from || "?"),
          to: Array.isArray(obj.to) ? obj.to.map(String) : [],
          text: obj.text,
          kind: String(obj.kind || "post"),
        });
      }
    } catch {
      // ignore malformed line
    }
  }
  return out;
}
