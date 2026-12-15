import type { CustomEditor } from "@earendil-works/pi-coding-agent";

const MIN_CHARS = 300;
const MIN_LINES = 8;
const imagePath = /^(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])[^\r\n"']+\.(?:png|jpe?g|webp|gif|bmp)$/i;
const generatedImage = /(?:^|\s)((?:\/|[A-Za-z]:[\\/])[^\s"']*[\\/](?:herdr-paste|pi-clipboard)-[\w-]+\.(?:png|jpe?g|webp|gif|bmp) *)$/i;

function isImage(text: string): boolean {
  const path = text.trim().replace(/^@/, "");
  const quoted = (path.startsWith('"') || path.startsWith("'")) && path.endsWith(path[0]!);
  return quoted ? imagePath.test(path.slice(1, -1)) : !/\s/.test(path) && imagePath.test(path);
}

const marker = /\[paste #(\d+)(?: (?:\+\d+ lines|\d+ chars))?\]/g;

type State = { lines: string[]; cursorLine: number; cursorCol: number };
type LayoutRow = { text: string; hasCursor: boolean; cursorPos?: number };
type Highlight = { start: number; end: number };
// Pi has no public paste formatting hook. Keep the version-dependent surface here;
// the native editor still owns paste buffering, undo, deletion and submission.
type PasteEditor = {
  state: State;
  pastes: Map<number, string>;
  pasteCounter: number;
  insertTextAtCursorInternal(text: string): void;
  normalizeText(text: string): string;
  expandPasteMarkers(text: string): string;
  layoutText(width: number): LayoutRow[];
};

function store(editor: PasteEditor, text: string): string {
  const id = ++editor.pasteCounter;
  editor.pastes.set(id, text);
  return `[paste #${id}]`;
}

function countChars(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

// Apply ANSI after wrapping so it never participates in measurement or mouse hits.
// Pi's layout rows concatenate to the projected text without its newlines.
function colorLabels(rows: LayoutRow[], ranges: Highlight[], color: (text: string) => string): LayoutRow[] {
  let offset = 0, index = 0;
  return rows.map(row => {
    const base = offset;
    offset += row.text.length;
    if (index >= ranges.length || ranges[index]!.start >= offset) return row;
    let text = "", pos = 0, cursorPos = row.cursorPos;
    while (index < ranges.length && ranges[index]!.start < offset) {
      const span = ranges[index]!;
      const start = Math.max(0, span.start - base);
      const end = Math.min(row.text.length, span.end - base);
      const part = row.text.slice(start, end);
      const painted = color(part);
      text += row.text.slice(pos, start) + painted;
      if (cursorPos !== undefined && row.cursorPos! >= start) {
        cursorPos += row.cursorPos! >= end ? painted.length - part.length : painted.indexOf(part);
      }
      pos = end;
      if (span.end > offset) break;
      index++;
    }
    return { ...row, text: text + row.text.slice(pos), cursorPos };
  });
}

export function installPastePreview(editor: CustomEditor, color: (text: string) => string) {
  const native = editor as unknown as PasteEditor;
  if (!(native.pastes instanceof Map) || !Number.isInteger(native.pasteCounter) || !native.state?.lines
    || typeof native.insertTextAtCursorInternal !== "function" || typeof native.normalizeText !== "function"
    || typeof native.expandPasteMarkers !== "function") return;

  // Expand once: text from one paste must never be interpreted as another marker.
  native.expandPasteMarkers = text => text.replace(marker, (raw, id) => native.pastes.get(Number(id)) ?? raw);

  const insert = native.insertTextAtCursorInternal.bind(editor);
  native.insertTextAtCursorInternal = text => {
    const normalized = native.normalizeText(text);
    const fold = isImage(normalized) || (normalized.length >= MIN_CHARS && countChars(normalized) >= MIN_CHARS)
      || normalized.split("\n", MIN_LINES).length >= MIN_LINES;
    insert(fold ? store(native, normalized) : text);
  };

  // Some terminals send a generated screenshot path as ordinary keystrokes.
  function finishImage(data: string) {
    if (!/[gpf] *$/i.test(data)) return;
    const state = native.state;
    const line = state.lines[state.cursorLine]!;
    const before = line.slice(0, state.cursorCol);
    const path = generatedImage.exec(before)?.[1];
    if (!path) return;
    const prefix = before.slice(0, -path.length) + store(native, path);
    state.lines[state.cursorLine] = prefix + line.slice(state.cursorCol);
    state.cursorCol = prefix.length;
  }

  // Project only during native layout/hit testing. No display labels are stored
  // in the draft, so equal-length pastes and literal '[图片]' stay distinct.
  const labels = new Map<number, { text: string; label: string }>();
  const layout = native.layoutText;
  let highlights: Highlight[] = [];
  if (typeof layout === "function") {
    native.layoutText = width => {
      const rows = layout.call(native, width);
      return highlights.length ? colorLabels(rows, highlights, color) : rows;
    };
  }
  function view<T>(run: () => T, click = false): T {
    if (!native.pastes.size) { labels.clear(); return run(); }
    const original = native.state;
    const projected = { ...original };
    const spans: { line: number; start: number; end: number; delta: number }[] = [];
    let base = 0;
    projected.lines = original.lines.map((line, row) => {
      let shift = 0;
      const display = line.replace(marker, (raw, key, offset) => {
        const id = Number(key);
        const text = native.pastes.get(id);
        if (text === undefined) return raw;
        let cached = labels.get(id);
        if (cached?.text !== text) {
          cached = { text, label: isImage(text) ? "[图片]" : `[${countChars(text)}字]` };
          labels.set(id, cached);
        }
        const start = offset - shift;
        const delta = raw.length - cached.label.length;
        if (click) spans.push({ line: row, start, end: start + cached.label.length, delta });
        else highlights.push({ start: base + start, end: base + start + cached.label.length });
        if (row === original.cursorLine && offset < original.cursorCol) projected.cursorCol -= delta;
        shift += delta;
        return cached.label;
      });
      base += display.length;
      return display;
    });
    native.state = projected;
    try {
      return run();
    } finally {
      native.state = original;
      highlights = [];
      if (click) {
        let col = projected.cursorCol;
        for (const span of spans) {
          if (span.line !== projected.cursorLine || projected.cursorCol <= span.start) continue;
          // Like a native paste marker, clicking inside selects its leading edge.
          col += projected.cursorCol < span.end ? span.start - projected.cursorCol : span.delta;
        }
        original.cursorLine = projected.cursorLine;
        original.cursorCol = col;
      }
    }
  }
  return { finishImage, view };
}
