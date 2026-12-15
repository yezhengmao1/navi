import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type PaintRow = (text: string, width: number, row: number, height: number) => string;

/** Keep native left-aligned Markdown, padding and OSC zones; decorate its surface only. */
export function userAlignmentAdapter(paint: PaintRow = text => text,
	labelStyle: (text: string) => string = text => text,
	cacheKey?: () => string | object | undefined) {
	const inHerdr = Boolean(process.env.HC_TERMINAL_ID);
	const restores = new Map<any, () => void>();
	return {
		update(root: unknown) {
			const pending: any[] = [root];
			const seen = new Set<any>();
			while (pending.length) {
				const node = pending.pop();
				if (!node || typeof node !== "object" || seen.has(node)) continue;
				seen.add(node);
				if (node.constructor?.name === "UserMessageComponent" && typeof node.text === "string"
					&& typeof node.render === "function" && typeof node.setOutputPad === "function") {
					if (!restores.has(node)) {
						const original = node.render;
						let cached: { width: number; key: string | object; source: string[]; output: string[] } | undefined;
						const wrapped = function (this: any, width: number) {
							const source: string[] = original.call(this, width);
							const key = cacheKey?.();
							if (key !== undefined && cached && cached.width === width && cached.key === key) {
								if (source === cached.source) return cached.output;
								// Older renderers can return fresh arrays with unchanged immutable lines.
								if (source.length === cached.source.length && source.every((line, i) => line === cached!.source[i])) {
									cached.source = source;
									return cached.output;
								}
							}
							const output = source.map((line, row) => {
								// Use native top padding without moving the OSC prompt boundary.
								if (row === 0 && !stripTerminalSequences(line).trim()) {
									const zone = line.match(/^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/)?.[0] ?? "";
									line = zone + labelStyle(truncateToWidth(" User", width, ""));
								}
								const painted = paint(line + " ".repeat(Math.max(0, width - visibleWidth(line))), width, row, source.length);
								// Herdr extends full-width edge rows into the pane margins. Keep the last padding cell neutral.
								return inHerdr ? painted.replace(/ \x1b\[49m$/, "\x1b[49m ") : painted;
							});
							if (key !== undefined) cached = { width, key, source, output };
							return output;
						};
						// Only the outer decoration changes. Parent layouts see its new array;
						// invalidating here would discard the native Markdown cache on resume.
						node.render = wrapped;
						restores.set(node, () => {
							if (node.render === wrapped) node.render = original;
						});
					}
					continue;
				}
				if (typeof node.getMountedRoots === "function") pending.push(...node.getMountedRoots());
				else if (Array.isArray(node.children)) pending.push(...node.children);
				if (node.child) pending.push(node.child);
			}
			for (const [node, restore] of restores) if (!seen.has(node)) { restore(); restores.delete(node); }
		},
		dispose() { for (const restore of restores.values()) restore(); restores.clear(); },
	};
}
