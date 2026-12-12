// Diff row parser, word-level diff pairing, side-by-side split builder,
// inline note card / composer interleaving, and collapsible file tree builder.

import { buildSpans, inlineWordDiff, langFromPath } from "./highlight.js";

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

export function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

export const untab = (text) =>
  text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd(s.length - 1 - ((s.length - 1) % 4) + 4));

// Parse unified diff lines, attach inline word-diff emphasis and syntax spans.
export function parseDiff(lines, filePath) {
  const lang = langFromPath(filePath);
  let oldNum = 0;
  let newNum = 0;
  let currentHunk = "";

  const rawRows = lines.map((line, idx) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) {
      oldNum = +match[1];
      newNum = +match[2];
      currentHunk = line;
      return { idx, kind: "@", text: line, raw: line, hunk: currentHunk, emph: null };
    }
    const kind = line[0];
    if (kind === "-") {
      const n = oldNum++;
      const text = untab(line.slice(1)) || " ";
      return { idx, kind, side: "old", number: n, oldNumber: n, hunk: currentHunk, text, raw: line.slice(1), emph: null };
    }
    if (kind === "+") {
      const n = newNum++;
      const text = untab(line.slice(1)) || " ";
      return { idx, kind, side: "new", number: n, newNumber: n, hunk: currentHunk, text, raw: line.slice(1), emph: null };
    }
    if (kind === " ") {
      const o = oldNum++;
      const n = newNum++;
      const text = untab(line.slice(1)) || " ";
      return { idx, kind, side: "new", number: n, oldNumber: o, newNumber: n, hunk: currentHunk, text, raw: line.slice(1), emph: null };
    }
    return { idx, kind: "", text: line, raw: line, hunk: currentHunk, emph: null };
  });

  // Pair contiguous `-` and `+` runs for word-level emphasis
  let i = 0;
  while (i < rawRows.length) {
    if (rawRows[i].kind !== "-") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < rawRows.length && rawRows[i].kind === "-") i++;
    const addStart = i;
    while (i < rawRows.length && rawRows[i].kind === "+") i++;
    const pairCount = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairCount; k++) {
      const d = rawRows[delStart + k];
      const a = rawRows[addStart + k];
      const [de, ae] = inlineWordDiff(d.text, a.text);
      d.emph = de;
      a.emph = ae;
    }
  }

  // Build syntax + emphasis spans once
  for (const r of rawRows) {
    if (r.kind === "@" || r.kind === "") {
      r.spans = [{ text: r.text, role: "", emph: false }];
    } else {
      r.spans = buildSpans(r.text, lang, r.emph);
    }
  }

  return rawRows;
}

// Convert unified rows into Side-by-Side paired rows.
export function buildSplitRows(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.kind === "@" || r.kind === "") {
      out.push({ idx: out.length, kind: r.kind, text: r.text, hunk: r.hunk });
      i++;
      continue;
    }
    if (r.kind === " ") {
      out.push({
        idx: out.length,
        kind: "pair",
        hunk: r.hunk,
        left: { kind: " ", side: "old", number: r.oldNumber, text: r.text, raw: r.raw, spans: r.spans },
        right: { kind: " ", side: "new", number: r.newNumber, text: r.text, raw: r.raw, spans: r.spans },
      });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    const hunk = r.hunk;
    while (i < rows.length && rows[i].kind === "-") {
      dels.push(rows[i]);
      i++;
    }
    while (i < rows.length && rows[i].kind === "+") {
      adds.push(rows[i]);
      i++;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      const d = dels[k] ?? null;
      const a = adds[k] ?? null;
      out.push({
        idx: out.length,
        kind: "pair",
        hunk,
        left: d ? { kind: "-", side: "old", number: d.number, text: d.text, raw: d.raw, spans: d.spans } : null,
        right: a ? { kind: "+", side: "new", number: a.number, text: a.text, raw: a.raw, spans: a.spans } : null,
      });
    }
  }
  return out;
}

// Interleave diff rows with inline note cards and the active inline composer card.
// Each comment carries its 1-based global index `seq` so badges show c1, c2...
export function buildDisplayItems(baseRows, mode, fileComments, composerAfter) {
  const out = [];
  const fileNotes = fileComments.filter((x) => x.comment.scope === "file");
  const lineNotes = fileComments.filter((x) => x.comment.scope === "line");

  // File-level composer goes at top
  if (composerAfter === -1) out.push({ kind: "composer" });
  // File-level notes go at top of the diff
  for (const item of fileNotes) out.push({ kind: "note", ...item });

  const attached = new Set();
  for (let i = 0; i < baseRows.length; i++) {
    const row = baseRows[i];
    out.push({ kind: "diff", row, index: i });
    // Match notes whose anchor end_line (or line) lands on this row
    for (const item of lineNotes) {
      if (attached.has(item.comment.id)) continue;
      const c = item.comment;
      const anchorLine = c.end_line ?? c.line;
      const side = c.side || "new";
      let hit = false;
      if (mode === "split" && row.kind === "pair") {
        if (side === "old" && row.left && row.left.number === anchorLine) hit = true;
        if (side === "new" && row.right && row.right.number === anchorLine) hit = true;
      } else if (mode !== "split" && row.kind !== "@" && row.kind !== "") {
        if (side === "old" && (row.side === "old" ? row.number === anchorLine : row.oldNumber === anchorLine)) hit = true;
        if (side === "new" && row.side === "new" && row.number === anchorLine) hit = true;
      }
      if (hit) {
        attached.add(item.comment.id);
        out.push({ kind: "note", ...item });
      }
    }
    if (composerAfter === i) out.push({ kind: "composer" });
  }

  // Fallback for any line notes whose anchor line is no longer in the current diff
  for (const item of lineNotes) {
    if (!attached.has(item.comment.id)) {
      out.push({ kind: "note", ...item, orphaned: true });
    }
  }
  return out;
}

// ---- Collapsible File Tree (with single-folder chain folding, gitview-style) ----

function buildDirTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const clean = file.path.replace(/\/$/, "");
    const parts = clean.split("/");
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir);
    }
    node.files.push(file);
  }
  return root;
}

function countTree(node) {
  let n = node.files.length;
  for (const d of node.dirs.values()) n += countTree(d);
  return n;
}

function emitTree(node, sectionId, depth, prefix, collapsed, out) {
  const dirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (let [name, child] of dirs) {
    while (child.files.length === 0 && child.dirs.size === 1) {
      const [[inner, next]] = [...child.dirs.entries()];
      name = `${name}/${inner}`;
      child = next;
    }
    const path = `${prefix}${name}/`;
    const key = `d:${sectionId}:${path}`;
    const folded = collapsed.has(key);
    out.push({ kind: "dir", key, sectionId, path, name, depth, collapsed: folded, count: countTree(child) });
    if (!folded) emitTree(child, sectionId, depth + 1, path, collapsed, out);
  }
  const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) {
    out.push({ kind: "file", key: `f:${sectionId}:${file.path}`, sectionId, file, depth });
  }
}

// Build sidebar rows split into Pending (unreviewed, updated files first) and Viewed sections.
export function buildSidebarFileRows(files, { reviewedMap, updatedFiles, tree, collapsed }) {
  const pending = [];
  const viewed = [];
  for (const f of files) {
    if (reviewedMap.has(f.path)) viewed.push(f);
    else pending.push(f);
  }
  // Put newly modified (auto-unreviewed) files at the top of pending
  pending.sort((a, b) => Number(updatedFiles.has(b.path)) - Number(updatedFiles.has(a.path)));

  const sections = [];
  if (pending.length > 0) sections.push({ id: "pending", title: "待审", files: pending });
  if (viewed.length > 0) sections.push({ id: "viewed", title: "已阅", files: viewed });

  const out = [];
  for (const sec of sections) {
    out.push({ kind: "header", key: `h:${sec.id}`, section: sec });
    if (!tree) {
      for (const file of sec.files) {
        out.push({ kind: "file", key: `f:${sec.id}:${file.path}`, sectionId: sec.id, file, depth: 0 });
      }
    } else {
      emitTree(buildDirTree(sec.files), sec.id, 0, "", collapsed, out);
    }
  }
  return out;
}
