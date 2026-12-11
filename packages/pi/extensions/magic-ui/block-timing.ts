import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Type-only import: safety-guard remains independently loadable.
import type { GuardTiming } from "../safety-guard.js";
import { renderRefresh } from "./render-refresh.js";

const ENTRY = "magic-ui:block-timing";
const GUARD_ENTRY = "safety-guard:timing";
type TimedSpan = { start: number; end?: number };
type Span = TimedSpan & { kind: "thinking" | "text" };
type MessageKey = { provider?: string; model?: string; timestamp?: number };
export const messageKey = (m: MessageKey) => JSON.stringify([m.provider, m.model, m.timestamp]);
export const durationLabel = (ms: number) => ms < 60_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s`
	: `${Math.floor(ms / 60_000)}m ${Math.floor(ms % 60_000 / 1000)}s`;

/** Per contentIndex, not per turn. Provider wait is deliberately excluded. */
export class BlockClock {
	messages = new Map<string, Map<number, Span>>();
	tools = new Map<string, { start: number; end?: number; duration?: number }>();
	guards = new Map<string, GuardTiming>();
	private active = new Set<TimedSpan>();
	private activeBlocks = new Map<string, Map<number, Span>>();
	private closeBlock(key: string, index: number, span: Span, now: number) {
		span.end ??= now; this.active.delete(span);
		const blocks = this.activeBlocks.get(key);
		blocks?.delete(index);
		if (blocks?.size === 0) this.activeBlocks.delete(key);
	}
	private trackBlock(key: string, index: number, span: Span) {
		let blocks = this.activeBlocks.get(key);
		if (!blocks) this.activeBlocks.set(key, blocks = new Map());
		blocks.set(index, span); this.active.add(span);
	}
	startTool(id: string, now: number) {
		const previous = this.tools.get(id);
		if (previous) this.active.delete(previous);
		const span = { start: now };
		this.tools.set(id, span); this.active.add(span);
	}
	finishTool(id: string, now: number, duration?: number) {
		const span = this.tools.get(id);
		if (span) { span.end = now; this.active.delete(span); span.duration = duration; }
	}
	restoreMessage(key: string, blocks: Map<number, Span>) {
		for (const span of this.activeBlocks.get(key)?.values() ?? []) this.active.delete(span);
		this.activeBlocks.delete(key);
		this.messages.set(key, blocks);
		for (const [index, span] of blocks) if (span.end === undefined) this.trackBlock(key, index, span);
	}
	finishActive(now: number) {
		for (const span of this.active) span.end ??= now;
		this.active.clear(); this.activeBlocks.clear();
	}
	update(key: string, type: string, index: number, now: number) {
		const kind = type.startsWith("thinking_") ? "thinking" : type.startsWith("text_") ? "text" : undefined;
		if (!kind || !Number.isInteger(index)) return;
		let blocks = this.messages.get(key);
		if (!blocks) this.messages.set(key, blocks = new Map());
		if (type.endsWith("_start") || type.endsWith("_delta")) {
			// Usually one active block; completed content must not be visited per delta.
			for (const [other, span] of this.activeBlocks.get(key) ?? []) {
				if (other !== index) this.closeBlock(key, other, span, now);
			}
			if (!blocks.has(index)) {
				const span: Span = { kind, start: now };
				blocks.set(index, span); this.trackBlock(key, index, span);
			}
		} else if (type.endsWith("_end")) {
			const span = blocks.get(index);
			if (span) this.closeBlock(key, index, span, now);
		}
	}
	finish(key: string, now: number) {
		for (const [index, span] of this.activeBlocks.get(key) ?? []) this.closeBlock(key, index, span, now);
	}
	elapsed(key: string, indices: number[], now: number | (() => number)): number | undefined {
		const blocks = this.messages.get(key);
		if (!blocks) return undefined;
		let total: number | undefined;
		for (const index of indices) {
			const span = blocks.get(index);
			if (!span) continue;
			// Read the clock once for an open group, never for settled history.
			const end = span.end ?? (typeof now === "number" ? now : (now = now()));
			total = (total ?? 0) + Math.max(0, end - span.start);
		}
		return total;
	}
	clear() { this.active.clear(); this.activeBlocks.clear(); this.messages.clear(); this.tools.clear(); this.guards.clear(); }
}

export function guardTimingLabel(guard: GuardTiming | undefined, executionMs: number | undefined, now: number): string | undefined {
	if (!guard) return executionMs === undefined ? undefined : durationLabel(executionMs);
	const parts: string[] = [];
	const elapsed = guard.phaseStarted === undefined ? 0 : Math.max(0, now - guard.phaseStarted);
	if (guard.reviewMs !== undefined) parts.push(`${guard.phase === "review" ? "审查中" : "审查"} ${durationLabel(guard.reviewMs + (guard.phase === "review" ? elapsed : 0))}`);
	if (guard.waitMs !== undefined) parts.push(`等待确认 ${durationLabel(guard.waitMs + (guard.phase === "confirm" ? elapsed : 0))}`);
	if (guard.status === "blocked") parts.push("已阻止");
	else if (guard.status === "interrupted") parts.push("已中断");
	else if (guard.status === "passed" && executionMs !== undefined) parts.push(`执行 ${durationLabel(executionMs)}`);
	return parts.join(" · ") || undefined;
}

/** Remove OSC 8 links from file-tool titles, retaining colors and other styles. */
export const stripToolPathLinks = (text: string) => text.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

export function timingRow(left: string, right: string, width: number, dim: (s: string) => string,
	background: (s: string) => string = s => s): string {
	if (width <= 0) return "";
	// Auto scrollbars overlay the final column instead of reducing content width.
	const rightPadding = Math.min(2, width);
	const usableWidth = width - rightPadding;
	const label = truncateToWidth(right, usableWidth, "");
	const room = Math.max(0, usableWidth - visibleWidth(label) - 2);
	const trimmed = sliceByColumn(left, 0, visibleWidth(stripTerminalSequences(left).trimEnd()), true);
	// truncateToWidth resets ANSI styles before its ellipsis, including background.
	const title = truncateToWidth(trimmed, room, background("…"));
	// The sliced title may close its background. Paint the entire new tail,
	// not just the digits, and do not inherit bold/italic title styling.
	return title + background("\x1b[22;23;39m" + " ".repeat(Math.max(0, usableWidth - visibleWidth(title) - visibleWidth(label))) + dim(label) + " ".repeat(rightPadding));
}

/** One-entry cache per mounted block; completed titles survive unrelated redraws. */
export function cachedTimingRow() {
	let previous: { left: string; right: string; width: number; style: string; output: string } | undefined;
	return (left: string, right: string, width: number, dim: (s: string) => string,
		background: (s: string) => string = s => s) => {
		const style = dim(right) + background("…");
		if (previous && previous.left === left && previous.right === right && previous.width === width
			&& previous.style === style) return previous.output;
		const output = timingRow(left, right, width, dim, background);
		previous = { left, right, width, style, output };
		return output;
	};
}

/** Pi treats render arrays as immutable and uses their identity to reuse parent layouts. */
function cachedTitleLines() {
	let last: { source: string[]; row: number; title: string; output: string[] } | undefined;
	return (source: string[], row: number, title: string) => {
		if (source[row] === title) return source;
		if (last && last.source === source && last.row === row && last.title === title) return last.output;
		const output = row < 0 ? [title, ...source] : source.slice();
		if (row >= 0) output[row] = title;
		last = { source, row, title, output };
		return output;
	};
}

/** Pi 1.1 lacks an assistant-block renderer API. Adapt only mounted instances,
 * guarded by shape; never change package files, prototypes, or message content.
 * Restore on disposal. Unknown component shapes are left untouched.
 */
export function blockTimingAdapter(clock: BlockClock, dim: (s: string) => string, now = () => performance.now(),
	toolBackground: (text: string, node: any) => string = text => text,
	palette?: () => object | undefined) {
	const restores = new Map<any, () => void>();
	function decorate(node: any, childrenRestores: Map<any, () => void>) {
		const m = node.lastMessage;
		const content = m?.content;
		const children = node.contentContainer?.children;
		if (!Array.isArray(content) || !Array.isArray(children)) return;
		let key: string | undefined;
		// Mirror AssistantMessageComponent: one spacer before the first visible block
		// and before any visible block that follows a rendered thinking run.
		let cursor = 0;
		let needsSpacer = true;
		let thinkingRun = 0;
		for (let i = 0; i < content.length; i++) {
			const c = content[i];
			if (!c) continue;
			const indices = [i];
			if (c.type === "thinking") {
				let hasThinking = Boolean(c.thinking?.trim());
				while (i + 1 < content.length) {
					const next = content[i + 1];
					if (next?.type !== "thinking") break;
					indices.push(++i);
					hasThinking ||= Boolean(next.thinking?.trim());
				}
				if (!hasThinking) continue;
			} else if (c.type !== "text" || !c.text?.trim()) continue;
			const hidden = c.type === "thinking" && Boolean(node.thinkingVisibilityOverrides?.get(thinkingRun++) ?? node.hideThinkingBlock);
			if (hidden && typeof node.hiddenThinkingLabel === "string" && !node.hiddenThinkingLabel.trim()) continue;
			if (needsSpacer) { cursor++; needsSpacer = false; }
			const child = children[cursor++];
			if (child && typeof child.render === "function" && !childrenRestores.has(child)) {
				const original = child.render;
				const renderTimingRow = cachedTimingRow();
				const withTitle = cachedTitleLines();
				const blockKey = key ??= messageKey(m);
				let previous: { palette: object; width: number; ms?: number; source: string[]; output: string[] } | undefined;
				let active = true;
				const wrapped = function (this: any, width: number) {
					const lines = original.call(this, width);
					if (!active || !lines.length) return lines;
					const ms = clock.elapsed(blockKey, indices, now);
					if (hidden && ms === undefined) return lines;
					const colors = palette?.();
					if (colors && previous?.palette === colors && previous.width === width && previous.ms === ms
						&& previous.source === lines) return previous.output;
					const label = ms === undefined ? "" : durationLabel(ms);
					// Collapsed thinking already has a title; keep its click region and height.
					const left = hidden ? lines[0] : dim(c.type === "thinking" ? " Thinking" : " Output");
					const output = withTitle(lines, hidden ? 0 : -1, renderTimingRow(left, label, width, dim));
					if (colors) previous = { palette: colors, width, ms, source: lines, output };
					return output;
				};
				child.render = wrapped;
				childrenRestores.set(child, () => {
					active = false;
					if (child.render === wrapped) child.render = original;
				});
			}
			if (c.type === "thinking") needsSpacer = true;
		}
	}
	return {
		update(root: unknown) {
			const pending: any[] = [root];
			const seen = new Set<any>();
			while (pending.length) {
				const node = pending.pop();
				if (!node || typeof node !== "object" || seen.has(node)) continue;
				seen.add(node);
				if (node.lastMessage?.role === "assistant" && typeof node.updateContent === "function" && node.contentContainer?.children) {
					if (!restores.has(node)) {
						const original = node.updateContent;
						const childrenRestores = new Map<any, () => void>();
						const restoreChildren = () => {
							for (const restore of childrenRestores.values()) restore();
							childrenRestores.clear();
						};
						const wrapped = function (this: any, ...args: any[]) {
							restoreChildren(); original.apply(this, args); decorate(this, childrenRestores);
						};
						node.updateContent = wrapped;
						restores.set(node, () => {
							restoreChildren();
							if (node.updateContent === wrapped) { node.updateContent = original; original.call(node, node.lastMessage); }
						});
						decorate(node, childrenRestores);
					}
					// Already mounted nodes are decorated by their updateContent wrapper.
					// Do not rescan historical content blocks at every tool/message boundary.
					continue;
				}
				if (typeof node.toolCallId === "string" && typeof node.updateResult === "function" && typeof node.render === "function") {
					if (!restores.has(node)) {
						const original = node.render;
						const renderTimingRow = cachedTimingRow();
						const withTitle = cachedTitleLines();
						const fileTitle = ["read", "edit", "write"].includes(node.toolName);
						let source: string[] | undefined, row = -1, title = "";
						const wrapped = function (this: any, width: number) {
							const lines: string[] = original.call(this, width);
							const span = clock.tools.get(this.toolCallId);
							const ms = !this.isPartial && this.result?.durationMs !== undefined ? this.result.durationMs
								: span ? span.duration ?? (span.end ?? now()) - span.start : undefined;
							const guard = clock.guards.get(this.toolCallId);
							const label = guard ? guardTimingLabel(guard, ms, guard.phaseStarted === undefined ? 0 : now())
								: ms === undefined ? undefined : durationLabel(ms);
							if (!label && !fileTitle) return lines;
							if (lines !== source) {
								source = lines;
								row = lines.findIndex(line => stripTerminalSequences(line).trim());
								if (row >= 0) title = fileTitle ? stripToolPathLinks(lines[row]) : lines[row];
							}
							if (row < 0) return lines;
							return withTitle(lines, row, label ? renderTimingRow(title, label, width, dim,
								text => toolBackground(text, this)) : title);
						};
						node.render = wrapped;
						restores.set(node, () => { if (node.render === wrapped) node.render = original; });
					}
					continue;
				}
				if (typeof node.getMountedRoots === "function") pending.push(...node.getMountedRoots());
				else if (Array.isArray(node.children)) pending.push(...node.children);
				if (node.child) pending.push(node.child);
			}
			// Release detached nodes; a long session must not retain old render trees.
			for (const [node, restore] of restores) if (!seen.has(node)) { restore(); restores.delete(node); }
		},
		dispose() { for (const restore of restores.values()) restore(); restores.clear(); },
	};
}

export default function registerBlockTiming(pi: ExtensionAPI) {
	const clock = new BlockClock();
	let adapter: ReturnType<typeof blockTimingAdapter> | undefined;
	let root: any;
	let timer: ReturnType<typeof setInterval> | undefined;
	const refresh = renderRefresh(() => { if (root) adapter?.update(root); }, () => root?.requestRender());
	const redraw = (structureChanged = true) => { if (root) refresh.request(structureChanged); };
	const stop = () => { if (timer) clearInterval(timer); timer = undefined; };
	const unsubscribeGuard = pi.events.on(GUARD_ENTRY, (data) => {
		const guard = data as GuardTiming;
		if (!guard || typeof guard.toolCallId !== "string") return;
		clock.guards.set(guard.toolCallId, { ...guard });
		// Pi emits tool_execution_start *before* tool_call guards. Restart the
		// live execution estimate after approval; native final duration wins.
		if (guard.status === "passed") {
			const span = clock.tools.get(guard.toolCallId);
			if (span) span.start = performance.now();
		}
		redraw();
	});
	const restore = (_event: unknown, ctx: ExtensionContext) => {
		stop(); refresh.reset(); adapter?.dispose(); clock.clear();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === GUARD_ENTRY) {
				const guard = entry.data as GuardTiming;
				if (guard && typeof guard.toolCallId === "string") clock.guards.set(guard.toolCallId, guard);
				continue;
			}
			if (entry.customType !== ENTRY) continue;
			const data = entry.data as { key?: string; blocks?: [number, Span][] };
			if (typeof data?.key === "string" && Array.isArray(data.blocks)) clock.restoreMessage(data.key, new Map(data.blocks));
		}
		if (root) adapter?.update(root);
		redraw();
	};
	pi.on("session_start", restore);
	pi.on("session_switch", restore);
	pi.on("session_tree", restore);
	pi.on("session_compact", () => redraw());
	pi.on("message_start", () => redraw());
	pi.on("agent_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		stop(); timer = setInterval(() => redraw(false), 1000); timer.unref();
	});
	pi.on("message_update", (event) => {
		if (event.message.role !== "assistant") return;
		const e = event.assistantMessageEvent;
		if ("contentIndex" in e) clock.update(messageKey(event.message), e.type, e.contentIndex, performance.now());
		// Native streaming already requests a render after updateContent(), whose
		// wrapper decorates replacement children. Deltas need no extra repaint.
		// Keep structural discovery and the live clock's independent 1 Hz timer.
		if (!e.type.endsWith("_delta")) redraw();
	});
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const key = messageKey(event.message);
		clock.finish(key, performance.now());
		const blocks = clock.messages.get(key);
		if (blocks?.size) pi.appendEntry(ENTRY, { key, blocks: [...blocks] });
		redraw();
	});
	pi.on("tool_execution_start", (event) => { clock.startTool(event.toolCallId, performance.now()); redraw(); });
	pi.on("tool_execution_end", (event) => {
		clock.finishTool(event.toolCallId, performance.now(), event.durationMs);
		redraw();
	});
	pi.on("agent_end", () => {
		clock.finishActive(performance.now());
		stop(); redraw();
	});
	pi.on("session_shutdown", () => { unsubscribeGuard(); stop(); refresh.reset(); adapter?.dispose(); adapter = undefined; root = undefined; clock.clear(); });
	return {
		mount(tui: unknown, ctx: ExtensionContext) {
			refresh.reset(); adapter?.dispose(); root = tui;
			// Render callbacks can outlive the session context during replacement.
			const theme = ctx.ui.theme;
			adapter = blockTimingAdapter(clock, text => theme.fg("dim", text), () => performance.now(),
				(text, node) => node.getRenderShell?.() === "self" ? text : theme.bg(
					node.isPartial ? "toolPendingBg" : node.result?.isError ? "toolErrorBg" : "toolSuccessBg", text),
				() => theme.colors);
			adapter.update(root);
			redraw();
		},
		update() { refresh.flush(); },
		dispose() { refresh.reset(); adapter?.dispose(); adapter = undefined; root = undefined; },
	};
}
