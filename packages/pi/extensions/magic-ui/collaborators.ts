import { join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readMentionConfig } from "./mention-config.js";

export type Collaborator = { alias: string; description: string };

/** Display-only citations, read once when the editor provider is installed. */
export function loadCollaborators(ctx: ExtensionContext): Collaborator[] {
  const valid = (value: string) => value.length <= 256;
  const entries = readMentionConfig(join(getAgentDir(), "magic-ui", "collaborators.json"), ctx, valid);
  if (ctx.isProjectTrusted?.()) entries.push(...readMentionConfig(join(ctx.cwd, ".pi", "collaborators.json"), ctx, valid));
  return [...new Map(entries)].map(([alias, value]) => ({ alias, description: value.trim() }));
}
