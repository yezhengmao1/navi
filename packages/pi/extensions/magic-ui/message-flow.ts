import type { Theme } from "@earendil-works/pi-coding-agent";
import { mixColors } from "@earendil-works/pi-tui";

const staticBackgrounds = new WeakMap<object, { colors: object; name: string; appearance: string; ansi: string }>();

/** A softly bright, uniform surface. Color conversion runs once per theme. */
export function staticMessageBackground(theme: Theme): string {
	const cached = staticBackgrounds.get(theme);
	if (cached && cached.colors === theme.colors && cached.name === theme.name && cached.appearance === theme.appearance) return cached.ansi;
	const base = theme.colors.userMessageBg;
	const tint = mixColors(theme.colors.accent, theme.colors.warning, 0.3);
	// Light themes use dark accents; a lighter tint keeps dim labels readable.
	const bg = mixColors(base, tint, theme.appearance === "light" ? 0.06 : 0.18);
	const ansi = theme.style("", { bg }).replace(/\x1b\[49m$/, "");
	staticBackgrounds.set(theme, { colors: theme.colors, name: theme.name, appearance: theme.appearance, ansi });
	return ansi;
}

/** Preserve OSC zones/foreground; restore the uniform background after SGR resets. */
export function paintStaticMessage(line: string, background: string): string {
	if (!background) return line + "\x1b[49m";
	const tokens = line.split(/(\x1b(?:\[[0-?]*[ -/]*[@-~]|[_\]P^X][\s\S]*?(?:\x07|\x1b\\)))/g);
	let output = "", painted = false;
	for (const token of tokens) {
		if (!token) continue;
		// Native Markdown sets and clears its background around each span. Those
		// sequences are superseded by our uniform surface, not additional colors.
		if (/^\x1b\[(?:49|4[0-7]|10[0-7]|48;(?:5;\d+|2;\d+;\d+;\d+))m$/.test(token)) {
			if (!painted) output += background;
			painted = true;
		} else if (token.startsWith("\x1b")) {
			output += token;
			if (token.startsWith("\x1b[") && token.endsWith("m")) {
				// Common foreground and attribute changes preserve background. For
				// resets and unfamiliar compound SGRs, restore it conservatively.
				if (!painted || !/^\x1b\[(?:[1-9]|2[2-9]|3[0-79]|9[0-7]|38;(?:5;\d+|2;\d+;\d+;\d+))m$/.test(token)) output += background;
				painted = true;
			} else {
				// Preserve opaque controls verbatim; their effect on terminal state is unknown.
				painted = false;
			}
		} else {
			if (!painted) output += background;
			output += token;
			painted = true;
		}
	}
	return output + "\x1b[49m";
}
