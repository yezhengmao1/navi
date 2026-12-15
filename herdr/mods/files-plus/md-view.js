// Clean native GPUI Markdown block parser & renderer for files-plus side panel and tabs.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { withAlpha } from "./pdf-engine.js";

export function isMdPath(p) {
  return /\.(md|markdown|mdx)$/i.test(String(p || "").trim().replace(/[?#].*$/, ""));
}

function cleanInline(s) {
  return String(s || "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图: ${alt}]` : "[图片]"))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => cleanInline(c.trim()));
}

function isTableSep(line) {
  const t = line.trim();
  if (!t.includes("-")) return false;
  return /^\|?[\s:]*-{2,}[\s:]*(?:\|[\s:]*-{2,}[\s:]*)+\|?$/.test(t) || /^\|[\s:]*-{2,}[\s:]*\|$/.test(t);
}

export function parseMarkdown(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length && blocks.length < 600) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const lang = fence[2].trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (cur.startsWith(marker.repeat(len)) && cur.replace(new RegExp(`^${marker}+`), "").trim() === "") {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const hm = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (hm) {
      blocks.push({ type: "heading", level: hm[1].length, text: cleanInline(hm[2]) });
      i += 1;
      continue;
    }

    // Table (header + separator)
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = splitTableRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("```")) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        qLines.push(cleanInline(lines[i].trim().replace(/^>\s?/, "")));
        i += 1;
      }
      blocks.push({ type: "quote", text: qLines.join("\n") });
      continue;
    }

    // Checklist / Bullet / Ordered list
    const listMatch = line.match(/^(\s*)(?:([-*+])\s+\[([ xX])\]\s+|([-*+])\s+|(\d+)\.\s+)(.*)$/);
    if (listMatch) {
      const items = [];
      while (i < lines.length) {
        const lm = lines[i].match(/^(\s*)(?:([-*+])\s+\[([ xX])\]\s+|([-*+])\s+|(\d+)\.\s+)(.*)$/);
        if (!lm) break;
        const indent = Math.min(3, Math.floor((lm[1] || "").length / 2));
        const check = lm[3] !== undefined ? lm[3].toLowerCase() === "x" : null;
        const num = lm[5] || null;
        let itemText = cleanInline(lm[6] || "");
        i += 1;
        // Join indented continuation lines
        while (
          i < lines.length &&
          lines[i].trim() &&
          !/^\s*(?:[-*+]\s|\d+\.\s|#{1,6}\s|>|```|~~~)/.test(lines[i]) &&
          !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
        ) {
          itemText += " " + cleanInline(lines[i].trim());
          i += 1;
        }
        items.push({ indent, check, num, text: itemText });
      }
      blocks.push({ type: "list", items });
      continue;
    }

    // Plain paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(?:```|~~~|#{1,6}\s|>|[-*+]\s|\d+\.\s|(?:---|\*\*\*|___)\s*$)/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      pLines.push(cleanInline(lines[i].trim()));
      i += 1;
    }
    if (pLines.length) {
      blocks.push({ type: "para", text: pLines.join("\n") });
    } else {
      i += 1;
    }
  }

  return blocks;
}

export function renderMarkdownBlocks(blocks, t, monoFont) {
  return blocks.map((b, idx) => {
    if (b.type === "hr") {
      return div().id(`md-hr-${idx}`).h(1).w_full().my(4).bg(t.border);
    }
    if (b.type === "heading") {
      const sizes = [17, 15, 13.5, 13, 12.5, 12];
      const sz = sizes[Math.min(b.level - 1, sizes.length - 1)];
      return div()
        .id(`md-h-${idx}`)
        .w_full()
        .mt(b.level <= 2 ? 8 : 5)
        .pb(b.level <= 2 ? 4 : 0)
        .when(b.level <= 2, (el) => el.border_b(1).border_color(withAlpha(t.border, "aa")))
        .text_size(sz)
        .font_semibold()
        .text_color(b.level === 1 ? t.accent : t.foreground)
        .child(b.text);
    }
    if (b.type === "quote") {
      return div()
        .id(`md-q-${idx}`)
        .w_full()
        .pl(10)
        .pr(8)
        .py(6)
        .rounded_r(6)
        .bg(withAlpha(t.raised || t.chrome, "88"))
        .border_l(3)
        .border_color(t.accent)
        .text_size(12.5)
        .text_color(t.muted)
        .child(b.text);
    }
    if (b.type === "code") {
      return v_flex()
        .id(`md-c-${idx}`)
        .w_full()
        .rounded(7)
        .overflow_hidden()
        .bg(t.chrome)
        .border_1()
        .border_color(withAlpha(t.border, "cc"))
        .when(Boolean(b.lang), (el) =>
          el.child(
            div()
              .px(10)
              .py(3)
              .border_b(1)
              .border_color(withAlpha(t.border, "88"))
              .text_size(10.5)
              .text_color(t.dim)
              .child(b.lang)
          )
        )
        .child(
          div()
            .id(`md-c-body-${idx}`)
            .w_full()
            .p(10)
            .overflow_x_scroll()
            .when(Boolean(monoFont), (el) => el.font_family(monoFont))
            .text_size(11.5)
            .text_color(t.foreground)
            .child(b.text || " ")
        );
    }
    if (b.type === "table") {
      const colCount = Math.max(b.header.length, ...b.rows.map((r) => r.length));
      const padRow = (r) => Array.from({ length: colCount }, (_, ci) => r[ci] ?? "");
      return v_flex()
        .id(`md-t-${idx}`)
        .w_full()
        .rounded(7)
        .overflow_hidden()
        .border_1()
        .border_color(t.border)
        .child(
          h_flex()
            .w_full()
            .bg(t.chrome)
            .border_b(1)
            .border_color(t.border)
            .children(
              padRow(b.header).map((cell, ci) =>
                div()
                  .flex_1()
                  .min_w(0)
                  .px(8)
                  .py(5)
                  .when(ci > 0, (el) => el.border_l(1).border_color(withAlpha(t.border, "88")))
                  .text_size(11.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(cell || " ")
              )
            )
        )
        .children(
          b.rows.map((row, ri) =>
            h_flex()
              .w_full()
              .when(ri % 2 === 1, (el) => el.bg(withAlpha(t.surface || t.chrome, "55")))
              .when(ri > 0, (el) => el.border_t(1).border_color(withAlpha(t.border, "66")))
              .children(
                padRow(row).map((cell, ci) =>
                  div()
                    .flex_1()
                    .min_w(0)
                    .px(8)
                    .py(5)
                    .when(ci > 0, (el) => el.border_l(1).border_color(withAlpha(t.border, "66")))
                    .text_size(11.5)
                    .text_color(t.muted)
                    .child(cell || " ")
                )
              )
          )
        );
    }
    if (b.type === "list") {
      return v_flex()
        .id(`md-l-${idx}`)
        .w_full()
        .gap(4)
        .children(
          b.items.map((it, li) => {
            const bullet = it.check !== null ? (it.check ? "☑" : "☐") : it.num ? `${it.num}.` : "•";
            const bulletColor = it.check === true ? t.ansi2 : it.check === false ? t.dim : t.accent;
            return h_flex()
              .id(`md-li-${idx}-${li}`)
              .w_full()
              .pl(it.indent * 14)
              .gap(6)
              .items_start()
              .child(div().flex_none().text_size(12.5).text_color(bulletColor).child(bullet))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .text_size(12.5)
                  .text_color(it.check === true ? t.dim : t.foreground)
                  .child(it.text)
              );
          })
        );
    }
    return div()
      .id(`md-p-${idx}`)
      .w_full()
      .text_size(12.5)
      .text_color(t.foreground)
      .child(b.text);
  });
}
