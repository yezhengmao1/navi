import { Type } from 'typebox';
import type { Static } from 'typebox';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { renderWidgetFrame } from '../magic-ui/widget-frame.ts';

export const TODO_TOOL = 'magic_plan_todos';
const title = Type.String({ minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069]+$' });
export const TodoParams = Type.Object({ items: Type.Array(Type.Object({
  title, status: Type.Union([Type.Literal('pending'), Type.Literal('doing'), Type.Literal('done')]),
}), { minItems: 1, maxItems: 8 }) });
export type Todos = Static<typeof TodoParams>['items'];
const singleLine = new RegExp(title.pattern!);
export function validTodos(items: unknown): items is Todos {
  return Array.isArray(items) && items.length >= 1 && items.length <= 8 && items.every(t => t &&
    typeof t.title === 'string' && t.title.trim() && [...t.title].length <= 100 && singleLine.test(t.title) &&
    ['pending', 'doing', 'done'].includes(t.status));
}
const states = {
  pending: { icon: '', label: '待办', color: 'muted' },
  doing: { icon: '', label: '进行中', color: 'accent' },
  done: { icon: '', label: '已完成', color: 'success' },
} as const;
const heading = (items: Todos) => `TODO ${items.filter(t => t.status === 'done').length}/${items.length}`;

// Prompts, /plan status and non-TUI clients stay readable without a patched font.
export function todoLines(items?: Todos) {
  if (!items?.length) return [];
  return [heading(items), ...items.map(t => `${states[t.status].label} · ${t.title}`)];
}

export function renderTodoWidget(items: Todos, width: number, theme: Pick<Theme, 'fg'>) {
  if (!items.length) return [];
  return renderWidgetFrame([theme.fg('accent', ' ' + heading(items)), ...items.map(t => {
    const { icon, label, color } = states[t.status];
    return theme.fg(color, `${icon} ${label}`) + theme.fg(t.status === 'doing' ? 'text' : 'dim', ` · ${t.title}`);
  })], width, theme);
}
