import { getAgentDir, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// Explicit user preference, never read from project settings or tool arguments.
export function autoApproveAgy() {
  try {
    const marker = lstatSync(join(getAgentDir(), 'agy-auto-approve'));
    return marker.isFile() && marker.size === 0 && marker.nlink === 1 &&
      marker.uid === process.getuid?.() && (marker.mode & 0o022) === 0;
  } catch { return false; }
}
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { renderSelectionCard } from '../magic-ui/selection-card.js';

type Consent = { allow: boolean };

// Never feed untrusted escape sequences to the terminal or to ANSI-aware layout.
// Keep line breaks in the task, but don't let a path manufacture extra UI rows.
function display(text: string, multiline = false) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, ch => {
    if (multiline && ch === '\n') return ch;
    const code = ch.codePointAt(0)!;
    return code < 256 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16)}`;
  });
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Word wrapping trims whitespace at line boundaries. Hard-wrap the payload so
// code indentation and blank lines remain inspectable, even across pages.
function wrapPreview(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split('\n')) {
    if (visibleWidth(line) <= width) { rows.push(line); continue; }
    let row = '', used = 0;
    for (const { segment } of graphemes.segment(line)) {
      const size = visibleWidth(segment);
      if (used + size > width) { rows.push(row); row = ''; used = 0; }
      row += segment;
      used += size;
    }
    rows.push(row);
  }
  return rows;
}

export async function showAgyApproval(ctx: ExtensionContext, task: string, signal?: AbortSignal, operation = false, reason?: string): Promise<Consent> {
  if (ctx.mode !== 'tui' || !ctx.hasUI || signal?.aborted) return { allow: false };
  const title = operation ? 'agy 请求操作权限' : '委派给 agy？';
  const subject = operation ? '操作' : '任务';
  const directory = `目录：${display(ctx.cwd)}`;
  const preview = display(task, true);
  let cleanup = () => {};
  try {
    const answer = await ctx.ui.custom<Consent>((tui, theme, _kb, done) => {
      let allow = false, page = 0, pages = 0;
      let cachedWidth = 0, rows: string[] = [];
      const deny = () => done({ allow: false });
      signal?.addEventListener('abort', deny, { once: true });
      cleanup = () => signal?.removeEventListener('abort', deny);
      if (signal?.aborted) deny();

      return {
        render(width) {
          const inner = width - 4; // Shared selection card has a frame and a space on either side.
          const risk = wrapTextWithAnsi(operation ? (reason ? `需确认：${display(reason)}` : '以下是 agy 提供的操作信息；允许仅对本次请求有效。') : '外部 agy 可能修改文件并产生费用。', Math.max(1, inner));
          // Six frame/title/action rows, plus the directory header and risk.
          const perPage = Math.min(3, tui.terminal.rows - 7 - risk.length);
          if (inner < 16 || perPage < 1) {
            allow = false;
            pages = 0;
            return width > 0 && tui.terminal.rows > 0 ? [truncateToWidth('请放大终端 · Esc 取消', width)] : [];
          }
          const longPath = visibleWidth(directory) > inner;
          if (cachedWidth !== inner) {
            rows = wrapPreview(longPath ? `${directory}\n${subject}：\n${preview}` : preview, inner);
            cachedWidth = inner;
          }
          pages = Math.ceil(rows.length / perPage);
          page = Math.min(page, pages - 1);
          return renderSelectionCard({
            width, theme, compact: true, title,
            bodyLines: [...risk.map(s => theme.fg('warning', s)),
              theme.fg('muted', longPath ? `目录及${subject}：` : directory), ...rows.slice(page * perPage, (page + 1) * perPage)],
            subtitle: `${subject} ${page + 1}/${pages}${pages > 1 ? ' · ↑↓ 翻页' : ''}`,
            items: [], cursor: -1,
            actions: [{ label: '拒绝', active: !allow }, { label: operation ? '仅允许这一次' : '允许', active: allow }],
            hints: ['←→ 选择 · Enter 确认 · Esc 取消', '←→ 选择 · ↵ 确认', '←→ ↵'],
          });
        },
        handleInput(data) {
          if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) return deny();
          if (matchesKey(data, 'enter')) return done({ allow: pages > 0 && allow && !signal?.aborted });
          if (!pages) return;
          if (matchesKey(data, 'up') || matchesKey(data, 'pageUp')) page = Math.max(0, page - 1);
          else if (matchesKey(data, 'down') || matchesKey(data, 'pageDown')) page = Math.min(pages - 1, page + 1);
          else if (matchesKey(data, 'left')) allow = false;
          else if (matchesKey(data, 'right')) allow = true;
          else return;
          tui.requestRender();
        },
        invalidate() { cachedWidth = 0; },
      };
    }, { blocked: { kind: 'permission', message: title } });
    return { allow: !signal?.aborted && answer?.allow === true };
  } finally { cleanup(); }
}

/** External delegation is authorized only in a trusted, interactive workspace. */
export async function approveAgy(ctx: ExtensionContext, preview: string, signal?: AbortSignal) {
  if (ctx.mode !== 'tui' || !ctx.hasUI || !ctx.isProjectTrusted?.())
    throw new Error('agy requires a trusted project and interactive approval.');
  signal?.throwIfAborted();
  if (autoApproveAgy()) return;
  if (!(await showAgyApproval(ctx, preview, signal)).allow)
    throw new Error('agy delegation not approved.');
}
