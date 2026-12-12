/**
 * Compact Display
 *
 * Keeps long thinking blocks and bash calls readable without changing the
 * session, model context, or executed command. Omitted content is summarized
 * with a count instead of the built-in "[truncated]" label.
 */

import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

const THINKING_TAIL_LINES = 6;
const MAX_COMMAND_WIDTH = 80;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface CompactText {
	head: string;
	marker: string;
	tail: string;
	omitted: number;
}

const formatFullMarker = (omitted: number) => ` … ${omitted} ${omitted === 1 ? "char" : "chars"} folded … `;
const formatShortMarker = (omitted: number) => ` … ${omitted} … `;

function isPrintableAscii(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

interface GraphemeMetrics {
	count: number;
	widthAt(index: number): number;
	head(count: number): string;
	tail(count: number): string;
}

function measureGraphemes(value: string): GraphemeMetrics {
	if (isPrintableAscii(value)) {
		return {
			count: value.length,
			widthAt: () => 1,
			head: (count) => value.slice(0, count),
			tail: (count) => (count > 0 ? value.slice(value.length - count) : ""),
		};
	}

	const starts: number[] = [];
	const widths: number[] = [];
	for (const { segment, index } of GRAPHEME_SEGMENTER.segment(value)) {
		starts.push(index);
		widths.push(visibleWidth(segment));
	}
	const total = starts.length;
	return {
		count: total,
		widthAt: (index) => widths[index],
		head: (count) => (count === 0 ? "" : count >= total ? value : value.slice(0, starts[count])),
		tail: (count) => (count === 0 ? "" : count >= total ? value : value.slice(starts[total - count])),
	};
}

function splitByWidth(metrics: GraphemeMetrics, contentWidth: number): { headCount: number; tailCount: number } {
	const count = metrics.count;
	if (contentWidth <= 0 || count === 0) return { headCount: 0, tailCount: 0 };

	const firstWidth = metrics.widthAt(0);
	const lastWidth = metrics.widthAt(count - 1);
	const preferredHead = Math.ceil(contentWidth * 0.65);
	const headBudget = count >= 2 && firstWidth + lastWidth <= contentWidth
		? Math.min(Math.max(firstWidth, preferredHead), contentWidth - lastWidth)
		: Math.min(contentWidth, preferredHead);

	let headCount = 0;
	let headWidth = 0;
	while (headCount < count && headWidth < headBudget) {
		const nextWidth = metrics.widthAt(headCount);
		if (headWidth + nextWidth > headBudget) break;
		headWidth += nextWidth;
		headCount++;
	}

	const tailBudget = contentWidth - headWidth;
	let tailCount = 0;
	let tailWidth = 0;
	while (tailCount < count - headCount && tailWidth < tailBudget) {
		const nextWidth = metrics.widthAt(count - 1 - tailCount);
		if (tailWidth + nextWidth > tailBudget) break;
		tailWidth += nextWidth;
		tailCount++;
	}

	return { headCount, tailCount };
}

function compactWithMarker(
	metrics: GraphemeMetrics,
	maxWidth: number,
	formatMarker: (omitted: number) => string,
	requireBothEnds: boolean,
): CompactText | undefined {
	let markerWidth = visibleWidth(formatMarker(1));
	for (let i = 0; i < 8; i++) {
		if (markerWidth > maxWidth) return undefined;
		const contentWidth = maxWidth - markerWidth;
		const { headCount, tailCount } = splitByWidth(metrics, contentWidth);
		if (requireBothEnds && (headCount === 0 || tailCount === 0)) return undefined;
		const omitted = metrics.count - headCount - tailCount;
		const marker = formatMarker(omitted);
		const nextWidth = visibleWidth(marker);
		if (nextWidth <= markerWidth) {
			return {
				head: metrics.head(headCount),
				marker,
				tail: metrics.tail(tailCount),
				omitted,
			};
		}
		markerWidth = nextWidth;
	}
	return undefined;
}

/** Collapse whitespace so a multi-line shell command stays a one-line title. */
export function normalizeCommand(command: string): string {
	return command.replace(/\s+/g, " ").trim();
}

/** Preserve both ends within terminal column width along grapheme boundaries. */
export function compactText(value: string, maxWidth: number): CompactText {
	const limit = Number.isFinite(maxWidth) ? Math.floor(maxWidth) : maxWidth;
	if (value.length === 0 || visibleWidth(value) <= limit) {
		return { head: value, marker: "", tail: "", omitted: 0 };
	}

	const metrics = measureGraphemes(value);
	if (!(limit > 0)) {
		return { head: "", marker: "", tail: "", omitted: metrics.count };
	}

	return (
		compactWithMarker(metrics, limit, formatFullMarker, true)
		?? compactWithMarker(metrics, limit, formatShortMarker, true)
		?? compactWithMarker(metrics, limit, () => "…", false)
		?? { head: "", marker: "", tail: "", omitted: metrics.count }
	);
}

export function compactThinking(markdown: string, keepLines = THINKING_TAIL_LINES): string {
	// Keep the legacy slice semantics for unusual explicit limits. The normal
	// path counts separators without allocating every historical line.
	if (!Number.isInteger(keepLines) || keepLines < 1) {
		const lines = markdown.split("\n");
		if (lines.length <= keepLines) return markdown;
		const omitted = lines.length - keepLines;
		return `⋯ ${omitted} earlier thinking ${omitted === 1 ? "line" : "lines"} folded ⋯\n\n${lines.slice(-keepLines).join("\n")}`;
	}
	let lineCount = 1;
	for (let at = markdown.indexOf("\n"); at !== -1; at = markdown.indexOf("\n", at + 1)) lineCount++;
	if (lineCount <= keepLines) return markdown;
	let boundary = markdown.length;
	for (let i = 0; i < keepLines; i++) boundary = markdown.lastIndexOf("\n", boundary - 1);
	const omitted = lineCount - keepLines;
	const tail = markdown.slice(boundary + 1);
	return `⋯ ${omitted} earlier thinking ${omitted === 1 ? "line" : "lines"} folded ⋯\n\n${tail}`;
}

const BASH_PREVIEW_ROWS = 5;
const LARGE_OUTPUT_CHARS = 4096;

/** Five logical lines already contain at least five display rows at any width. */
function bashPreviewTail(raw: string): string | undefined {
	// Leave escape sequences, binary output and multi-line terminal controls entirely to Pi.
	if (raw.length < LARGE_OUTPUT_CHARS || /[\x00-\x08\x0b-\x1f\x7f-\x9f\ufff9-\ufffb]/.test(raw)) return;
	const text = raw.trim();
	let start = text.length;
	for (let i = 0; i < BASH_PREVIEW_ROWS; i++) {
		start = text.lastIndexOf("\n", start - 1);
		if (start <= 0) return;
	}
	return text.slice(start + 1);
}

/** Native rendering still owns sanitization, wrapping, indentation and terminal styling. */
function foldedBashResult(body: Component, hint: string) {
	const component = new Container();
	component.addChild(new Spacer(1));
	let cache: { width: number; lines: string[] } | undefined;
	component.addChild({
		render(width) {
			if (cache?.width === width) return cache.lines;
			const lines = [truncateToWidth(hint, width, "..."), ...body.render(width).slice(-BASH_PREVIEW_ROWS)];
			cache = { width, lines };
			return lines;
		},
		invalidate() { cache = undefined; body.invalidate(); },
	});
	return component;
}

export default function (pi: ExtensionAPI) {
	pi.registerMarkdownTransformer((markdown, { messageType }) => {
		if (messageType !== "assistant-thinking") return markdown;
		return compactThinking(markdown);
	});

	const bash = createBashToolDefinition(process.cwd());
	pi.registerTool({
		// Keep native execution/output rendering. Block timing owns the duration
		// label; don't add the native duplicate footer (or touch command output).
		...bash,
		renderResult(result, options, theme, context) {
			const nativeContext = { ...context, durationMs: undefined };
			const only = result.content.length === 1 ? result.content[0] : undefined;
			// Keep native warnings, attachments, streaming and the full expanded view intact.
			if (!options.expanded && !options.isPartial && only?.type === "text" &&
				(!result.details || Object.keys(result.details).length === 0) && context.keyHint) {
				const tail = bashPreviewTail(only.text);
				if (tail !== undefined) {
					// Native trims the full result. A throwaway preceding line protects the
					// indentation/blank lines at the start of the suffix and is never shown.
					const body = bash.renderResult!({ ...result, content: [{ type: "text", text: ".\n" + tail }] },
						{ ...options, expanded: true }, theme, { ...nativeContext, lastComponent: undefined });
					return foldedBashResult(body, theme.fg("muted", "... (earlier output folded,") +
						` ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`);
				}
			}
			return bash.renderResult!(result, options, theme, nativeContext);
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const command = normalizeCommand((args as { command?: string }).command ?? "");
			const compact = compactText(command, MAX_COMMAND_WIDTH);

			let content = theme.fg("toolTitle", theme.bold("bash "));
			content += theme.fg("muted", compact.head);
			if (compact.omitted > 0) {
				content += theme.fg("dim", compact.marker);
				content += theme.fg("muted", compact.tail);
			}

			const timeout = (args as { timeout?: number }).timeout;
			if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) {
				content += theme.fg("dim", ` (timeout ${timeout}s)`);
			}

			text.setText(content);
			return text;
		},
	});
}
