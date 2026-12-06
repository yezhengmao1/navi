import type { Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';

/** Compact, non-interactive sibling of the selection card: no actions or hint footer. */
export function renderWidgetFrame(content: string[], width: number, theme: Pick<Theme, 'fg'>): string[] {
  width = Math.max(0, Math.floor(width));
  if (!width || !content.length) return [];
  const framed = width >= 6, bodyWidth = framed ? width - 4 : width;
  const border = (text: string) => theme.fg('border', text);
  const rows = content.map(text => {
    const body = truncateToWidth(text, bodyWidth, '…', true);
    return framed ? border('│') + ' ' + body + ' ' + border('│') : body;
  });
  return framed ? ['', border(`┌${'─'.repeat(width - 2)}┐`), ...rows, border(`└${'─'.repeat(width - 2)}┘`)] : ['', ...rows];
}
