import { isAbsolute, join } from "node:path";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import { readMentionConfig } from "./mention-config.js";

export function fileAliasAutocomplete(current: AutocompleteProvider, ctx: ExtensionContext): AutocompleteProvider {
  const aliases = readMentionConfig(join(getAgentDir(), "magic-ui", "file-aliases.json"), ctx,
    path => isAbsolute(path) && !path.includes('"') && !path.endsWith("/"));
  if (!aliases.length) return current;
  return {
    triggerCharacters: current.triggerCharacters,
    shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
    applyCompletion: (...args) => current.applyCompletion(...args),
    async getSuggestions(lines, line, col, options) {
      const native = await current.getSuggestions(lines, line, col, options);
      if (options.signal.aborted) return null;
      const prefix = lines[line]?.slice(0, col).match(/(?:^|\s)(@[\w.-]*)$/)?.[1];
      if (!prefix || (native && native.prefix !== prefix)) return native;
      const query = prefix.slice(1).toLowerCase();
      const items: AutocompleteItem[] = aliases.filter(([alias]) => alias.toLowerCase().includes(query))
        .map(([alias, path]) => ({
          label: `[全局] ${alias}`, description: path,
          value: /^[\w./-]+$/.test(path) ? `@${path}` : `@"${path}"`,
        }));
      return items.length ? { prefix, items: [...items, ...(native?.items ?? [])] } : native;
    },
  };
}
