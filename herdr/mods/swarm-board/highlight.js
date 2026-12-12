// Lightweight pure-JS syntax highlighter, word-level diff emphasis,
// and WCAG 3.5 contrast lifting so tinted diff lines stay readable in any theme.

export function withAlpha(color, hex2) {
  const s = String(color || "#888888").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s + hex2;
  if (/^#[0-9a-fA-F]{8}$/.test(s)) return s.slice(0, 7) + hex2;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}${hex2}`;
  return "#888888" + hex2;
}

const MIN_CONTRAST = 3.5;
const legibleCache = new Map();

function rgba(hex) {
  const h = String(hex || "").replace("#", "");
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(h)) return null;
  const n = (i) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

function over(top, under) {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1);
}

function luminance(c) {
  const f = (x) => {
    x /= 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (c) => `#${c.slice(0, 3).map((x) => Math.round(x).toString(16).padStart(2, "0")).join("")}`;

// Lift a foreground color toward t.foreground if its contrast on stacked background tints < 3.5.
export function readable(fg, behind, t) {
  if (!fg) return t.foreground;
  const key = `${fg}|${behind.join(",")}|${t.background}|${t.foreground}`;
  if (legibleCache.has(key)) return legibleCache.get(key);
  let out = fg;
  const f = rgba(fg);
  const base = rgba(t.background);
  const ink = rgba(t.foreground);
  if (f && base && ink) {
    const bg = behind.map(rgba).filter(Boolean).reduce((under, top) => over(top, under), base);
    let c = f;
    for (let step = 1; step <= 20 && contrast(c, bg) < MIN_CONTRAST; step++) {
      c = [0, 1, 2].map((i) => f[i] + ((ink[i] - f[i]) * step) / 20).concat(1);
    }
    out = c === f ? fg : toHex(c);
  }
  if (legibleCache.size > 4000) legibleCache.clear();
  legibleCache.set(key, out);
  return out;
}

export function langFromPath(path) {
  if (!path) return "";
  const lower = path.toLowerCase();
  const base = lower.split("/").pop() || "";
  if (base === "dockerfile" || base === "makefile") return "sh";
  const ext = base.includes(".") ? base.split(".").pop() : "";
  switch (ext) {
    case "py": case "pyi": case "pyx": return "py";
    case "js": case "mjs": case "cjs": case "jsx": case "ts": case "tsx": return "js";
    case "rs": return "rs";
    case "go": return "go";
    case "c": case "h": case "cc": case "cpp": case "hpp": case "cu": case "cuh": return "c";
    case "sh": case "bash": case "zsh": case "ps1": return "sh";
    case "json": case "jsonl": return "json";
    case "yaml": case "yml": case "toml": return "yaml";
    case "tex": case "sty": case "cls": return "tex";
    case "md": case "markdown": return "md";
    default: return "";
  }
}

const KEYWORDS = {
  py: new Set(["def", "class", "return", "if", "elif", "else", "for", "while", "in", "not", "and", "or", "is", "None", "True", "False", "import", "from", "as", "with", "try", "except", "finally", "raise", "yield", "async", "await", "lambda", "pass", "break", "continue", "assert", "del", "global", "nonlocal", "self", "cls"]),
  js: new Set(["function", "const", "let", "var", "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "default", "class", "extends", "new", "this", "super", "import", "export", "from", "async", "await", "try", "catch", "finally", "throw", "typeof", "instanceof", "in", "of", "true", "false", "null", "undefined", "type", "interface", "enum", "readonly", "public", "private", "protected", "implements", "void"]),
  rs: new Set(["fn", "let", "mut", "pub", "struct", "enum", "impl", "trait", "for", "in", "if", "else", "match", "while", "loop", "break", "continue", "return", "use", "mod", "crate", "self", "Self", "super", "where", "as", "const", "static", "type", "async", "await", "move", "ref", "unsafe", "true", "false", "Some", "None", "Ok", "Err"]),
  go: new Set(["func", "package", "import", "var", "const", "type", "struct", "interface", "map", "chan", "go", "defer", "return", "if", "else", "for", "range", "switch", "case", "default", "break", "continue", "select", "fallthrough", "true", "false", "nil", "iota"]),
  c: new Set(["void", "int", "char", "float", "double", "bool", "long", "short", "unsigned", "signed", "const", "static", "extern", "struct", "union", "enum", "typedef", "class", "public", "private", "protected", "virtual", "override", "template", "typename", "namespace", "using", "auto", "return", "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "default", "sizeof", "nullptr", "true", "false", "inline", "constexpr", "__global__", "__device__", "__host__"]),
  sh: new Set(["if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case", "esac", "function", "return", "local", "export", "set", "unset", "true", "false", "exit"]),
  json: new Set(["true", "false", "null"]),
  yaml: new Set(["true", "false", "null", "yes", "no"]),
};

const HASH_COMMENT = new Set(["py", "sh", "yaml"]);
const SLASH_COMMENT = new Set(["js", "rs", "go", "c"]);

// Tokenize one line into [{ start, end, role }].
// Roles: "kw" | "str" | "num" | "com" | "type" | "fn" | "op" | ""
function tokenize(text, lang) {
  const n = text.length;
  if (!lang || n === 0 || n > 600) return [{ start: 0, end: n, role: "" }];
  const tokens = [];
  const kws = KEYWORDS[lang] || null;
  let i = 0;

  const push = (start, end, role) => {
    if (end <= start) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.role === role && prev.end === start) prev.end = end;
    else tokens.push({ start, end, role });
  };

  if (lang === "tex") {
    while (i < n) {
      const ch = text[i];
      if (ch === "%") { push(i, n, "com"); break; }
      if (ch === "\\") {
        let j = i + 1;
        while (j < n && /[A-Za-z@*]/.test(text[j])) j++;
        if (j === i + 1 && j < n) j++;
        push(i, j, "kw");
        i = j;
        continue;
      }
      if (ch === "$" || ch === "{" || ch === "}" || ch === "[" || ch === "]") {
        push(i, i + 1, "op");
        i++;
        continue;
      }
      let j = i + 1;
      while (j < n && text[j] !== "%" && text[j] !== "\\" && text[j] !== "$" && text[j] !== "{" && text[j] !== "}" && text[j] !== "[" && text[j] !== "]") j++;
      push(i, j, "");
      i = j;
    }
    return tokens;
  }

  if (lang === "md") {
    if (/^\s*#{1,6}\s/.test(text)) return [{ start: 0, end: n, role: "kw" }];
    if (/^\s*(```|~~~)/.test(text)) return [{ start: 0, end: n, role: "com" }];
    if (/^\s*>/.test(text)) return [{ start: 0, end: n, role: "com" }];
    while (i < n) {
      if (text[i] === "`") {
        const end = text.indexOf("`", i + 1);
        if (end > i) { push(i, end + 1, "str"); i = end + 1; continue; }
      }
      push(i, i + 1, "");
      i++;
    }
    return tokens;
  }

  while (i < n) {
    const ch = text[i];
    // Comments
    if (HASH_COMMENT.has(lang) && ch === "#") { push(i, n, "com"); break; }
    if (SLASH_COMMENT.has(lang) && ch === "/" && text[i + 1] === "/") { push(i, n, "com"); break; }
    if (SLASH_COMMENT.has(lang) && ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : n;
      push(i, stop, "com");
      i = stop;
      continue;
    }
    // Preprocessor / decorator
    if ((lang === "py" && ch === "@" && (i === 0 || /^\s+$/.test(text.slice(0, i)))) || (lang === "c" && ch === "#" && (i === 0 || /^\s+$/.test(text.slice(0, i))))) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(text[j])) j++;
      push(i, j, "type");
      i = j;
      continue;
    }
    // Strings (including Python triple-quoted strings)
    if (ch === '"' || ch === "'" || (lang === "js" && ch === "`")) {
      if (lang === "py" && text[i + 1] === ch && text[i + 2] === ch) {
        const end = text.indexOf(ch + ch + ch, i + 3);
        const stop = end >= 0 ? end + 3 : n;
        push(i, stop, "str");
        i = stop;
        continue;
      }
      let j = i + 1;
      while (j < n) {
        if (text[j] === "\\" && j + 1 < n) { j += 2; continue; }
        if (text[j] === ch) { j++; break; }
        j++;
      }
      // JSON keys vs string values
      if (lang === "json") {
        let k = j;
        while (k < n && text[k] === " ") k++;
        push(i, j, text[k] === ":" ? "type" : "str");
      } else {
        push(i, j, "str");
      }
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._eE]/.test(text[j])) j++;
      push(i, j, "num");
      i = j;
      continue;
    }
    // Identifiers / keywords / types / function calls
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
      const word = text.slice(i, j);
      if (kws?.has(word)) {
        push(i, j, "kw");
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
        push(i, j, "type");
      } else if (text[j] === "(") {
        push(i, j, "fn");
      } else if (lang === "yaml" && text[j] === ":" && (i === 0 || /^\s+$/.test(text.slice(0, i)))) {
        push(i, j, "type");
      } else {
        push(i, j, "");
      }
      i = j;
      continue;
    }
    push(i, i + 1, "");
    i++;
  }
  return tokens;
}

export function roleColor(role, t) {
  switch (role) {
    case "kw": return t.ansi5;
    case "str": return t.ansi2;
    case "num": return t.ansi3;
    case "com": return t.dim;
    case "type": return t.ansi6;
    case "fn": return t.ansi4;
    case "op": return t.ansi3;
    default: return null;
  }
}

// Compute changed character ranges [oldRange, newRange] between a deleted and inserted line.
export function inlineWordDiff(a, b) {
  if (!a || !b || a === b) return [null, null];
  if (a.length > 500 || b.length > 500) return [null, null];
  const minLen = Math.min(a.length, b.length);
  let pre = 0;
  while (pre < minLen && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  // Snap back to word boundary when inside an identifier so whole changed word highlights cleanly
  const isWord = (ch) => /[A-Za-z0-9_]/.test(ch);
  while (pre > 0 && isWord(a[pre - 1]) && ((pre < a.length && isWord(a[pre])) || (pre < b.length && isWord(b[pre])))) pre--;
  while (suf > 0 && isWord(a[a.length - suf]) && ((a.length - suf - 1 >= pre && isWord(a[a.length - suf - 1])) || (b.length - suf - 1 >= pre && isWord(b[b.length - suf - 1])))) suf--;

  const aEnd = Math.max(pre, a.length - suf);
  const bEnd = Math.max(pre, b.length - suf);
  const aSpan = aEnd - pre;
  const bSpan = bEnd - pre;
  // Skip if there is practically zero common context (completely rewritten lines look noisy when highlighted whole)
  const common = pre + suf;
  if (common < 4 || (aSpan > a.length * 0.85 && bSpan > b.length * 0.85)) return [null, null];
  return [
    aSpan > 0 ? [pre, aEnd] : null,
    bSpan > 0 ? [pre, bEnd] : null,
  ];
}

// Produce renderable spans: [{ text, fgRole, emph }] for a single diff line.
export function buildSpans(text, lang, emphRange) {
  const toks = tokenize(text, lang);
  if (!emphRange) {
    return toks.map((tk) => ({ text: text.slice(tk.start, tk.end), role: tk.role, emph: false }));
  }
  const [es, ee] = emphRange;
  const out = [];
  for (const tk of toks) {
    const { start, end, role } = tk;
    if (end <= es || start >= ee) {
      out.push({ text: text.slice(start, end), role, emph: false });
      continue;
    }
    if (start < es) out.push({ text: text.slice(start, es), role, emph: false });
    const os = Math.max(start, es);
    const oe = Math.min(end, ee);
    if (oe > os) out.push({ text: text.slice(os, oe), role, emph: true });
    if (end > ee) out.push({ text: text.slice(ee, end), role, emph: false });
  }
  return out;
}
