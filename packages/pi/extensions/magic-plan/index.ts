import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { excerpt, observe, review, verdict } from './review.ts';

import { TODO_TOOL, TodoParams, renderTodoWidget, todoLines, validTodos, type Todos } from './todos.ts';

const KEY = 'magic-plan';
const HELP = '/plan [--tokens 50k] <目标> [ :: <唯一验收命令>] · /plan status | pause | resume | clear';
type Plan = {
  goal: string; check: string | null; budget: number | null; used: number;
  status: 'active' | 'paused' | 'done'; note: string; clarification: string; todos?: Todos;
};
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function valid(p: unknown): p is Plan {
  if (!p || typeof p !== 'object') return false;
  const s = p as Partial<Plan>;
  return typeof s.goal === 'string' && !!s.goal.trim() && (s.check === null || typeof s.check === 'string') &&
    (s.budget === null || (count(s.budget) && s.budget > 0)) && count(s.used) && typeof s.note === 'string' &&
    (s.todos === undefined || validTodos(s.todos)) && typeof s.clarification === 'string' && ['active', 'paused', 'done'].includes(s.status ?? '');
}
const usage = (p: Plan) => `${p.used}/${p.budget ?? '不限'} 输出 tokens（已计量）`;
const prompt = (p: Plan) => `目标：${p.goal}\n${p.check ? `唯一验收条件：通过正常 bash 工具单独执行以下命令并成功：${p.check}` : '先明确可验证的验收条件，再执行并给出实际结果。'}${p.clarification ? `\n用户补充：${p.clarification}` : ''}\n${p.note}\n简单目标直接执行；多步目标先用 ${TODO_TOOL} 列出简短步骤，执行中在步骤状态变化时更新整份清单。TODO 只记录进度，不代替验收。${p.todos ? '\n当前' + todoLines(p.todos).join('\n') : ''}\n不扩大授权或跳过确认。有阻塞就说明原因并停止。`;

export default function magicPlan(pi: ExtensionAPI) {
  let plan: Plan | null = null;
  let reviewer: AbortController | undefined, terminalTool = false;
  type Fact = ReturnType<typeof observe>['results'][number];
  let accepted: string | null = null;
  let facts: Fact[] = [], answer = '', checked = false, newEvidence = false, awaitingEvidence = false;
  function reset() {
    reviewer?.abort(); reviewer = undefined;
    accepted = null; terminalTool = false; facts = []; answer = ''; checked = newEvidence = awaitingEvidence = false;
  }
  let shownTodos: Todos | undefined;
  function display(ctx: ExtensionContext) {
    const active = plan?.status === 'active', tools = pi.getActiveTools();
    if (tools.includes(TODO_TOOL) !== active)
      pi.setActiveTools(active ? [...tools, TODO_TOOL] : tools.filter(t => t !== TODO_TOOL));
    const todos = plan?.status === 'active' ? plan.todos : undefined;
    if (todos !== shownTodos) {
      if (todos && ctx.mode === 'tui') {
        ctx.ui.setWidget(KEY, (_tui, theme) => ({ invalidate() {}, render: width => renderTodoWidget(todos, width, theme) }));
      } else {
        ctx.ui.setWidget(KEY, todos ? todoLines(todos) : undefined);
      }
      shownTodos = todos;
    }
    ctx.ui.setStatus(KEY, plan ? `Plan: ${plan.status} · ${usage(plan)}` : undefined);
  }
  function save(ctx: ExtensionContext, next: Plan | null) {
    pi.appendEntry(KEY, next); plan = next; display(ctx);
  }
  function stop(ctx: ExtensionContext, status: 'paused' | 'done', note: string) {
    if (plan?.status !== 'active') return;
    save(ctx, { ...plan, status, note });
    ctx.ui.notify(`Plan: ${note}`, status === 'paused' ? 'warning' : 'info');
  }
  function restore(ctx: ExtensionContext) {
    reset();
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'custom' && e.customType === KEY);
    plan = entry?.type === 'custom' && valid(entry.data) ? entry.data : null;
    if (plan?.status === 'active') stop(ctx, 'paused', '会话已恢复；/plan resume 继续');
    else display(ctx);
  }
  pi.on('session_start', (_, ctx) => restore(ctx));
  pi.on('session_tree', (_, ctx) => restore(ctx));
  pi.on('session_shutdown', (_, ctx) => { reset(); plan = null; display(ctx); });
  function start(ctx: ExtensionContext, p: Plan) {
    reset(); save(ctx, p);
    try { pi.sendMessage({ customType: KEY, content: prompt(p), display: true }, { triggerTurn: true }); }
    catch (err) { stop(ctx, 'paused', '启动失败'); throw err; }
  }
  pi.registerTool({
    name: TODO_TOOL, label: 'Plan · TODO', exposure: 'model-only', defaultActive: false,
    description: 'Replace the active multi-step plan’s visible checklist (1–8 short steps). Send the full list when progress changes. This does not verify or complete the goal.',
    parameters: TodoParams,
    async execute(_id, { items }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (plan?.status !== 'active') throw new Error('没有进行中的目标');
      if (!validTodos(items)) throw new Error('需要 1–8 个简短的单行步骤和有效状态');
      save(ctx, { ...plan, todos: items.map(({ title, status }) => ({ title: title.trim(), status })) });
      return { content: [{ type: 'text', text: '进度已更新，不代表验收通过。' }], details: {} };
    },
  });
  pi.registerCommand('plan', {
    description: `执行并验收当前会话目标。${HELP}`,
    handler: async (args, ctx) => {
      const input = args.trim(), tell = (s: string) => ctx.ui.notify(s, 'info');
      if (!input || input === 'status') return tell(plan ? `${plan.status} · ${usage(plan)}\n${plan.goal}\n${plan.check ?? ''}\n${plan.note}\n${todoLines(plan.todos).join('\n')}`.trim() : HELP);
      if (input === 'pause' || input === 'clear') {
        if (!plan) return tell('没有目标。');
        const running = plan.status === 'active';
        reset();
        if (input === 'clear') save(ctx, null); else stop(ctx, 'paused', '用户暂停');
        if (running && !ctx.isIdle()) ctx.abort();
        return;
      }
      if (!ctx.isIdle()) return tell('请等待当前任务结束。');
      if (input === 'resume') {
        if (plan?.status !== 'paused') return tell('没有可恢复的目标。');
        if (plan.budget !== null && plan.used >= plan.budget) return tell('预算耗尽；请清除后新建目标。');
        return start(ctx, { ...plan, status: 'active' });
      }
      if (plan && plan.status !== 'done') return tell('已有目标，请先 /plan clear。');
      let goal = input, budget: number | null = null;
      if (goal.startsWith('--')) {
        const m = /^--tokens\s+(\d+)(k?)\s+([\s\S]+)$/i.exec(goal);
        if (!m) return tell(HELP);
        budget = Number(m[1]) * (m[2] ? 1000 : 1);
        if (!count(budget) || !budget) return tell(HELP);
        goal = m[3].trim();
      }
      const split = /(?:^|\s)::(?:\s|$)/.exec(goal);
      const check = split ? goal.slice(split.index + split[0].length).trim() : null;
      if (split) goal = goal.slice(0, split.index).trim();
      if (!goal || check === '') return tell(HELP);
      start(ctx, { goal, check, budget, used: 0, status: 'active', note: '', clarification: '' });
    },
  });

  // With no budget, a missing provider usage record does not stop useful work.
  function account(ctx: ExtensionContext, output: unknown) {
    if (plan?.status !== 'active') return false;
    if (count(output)) save(ctx, { ...plan, used: plan.used + output });
    if (plan.budget === null || (count(output) && plan.used < plan.budget)) return true;
    stop(ctx, 'paused', count(output) ? '输出 token 预算耗尽' : '无法核算输出 token 预算');
    return false;
  }
  // Another extension can request continuation after our boundary handler.
  // Commit acceptance only at true idle; a new turn invalidates the proposal.
  pi.on('turn_start', () => { accepted = null; });
  pi.on('message_end', (e, ctx) => {
    if (plan?.status !== 'active' || e.message.role !== 'user') return;
    const content = e.message.content;
    const extra = typeof content === 'string' ? content : excerpt(content, 4000);
    checked = false;
    save(ctx, { ...plan, clarification: (plan.clarification + '\n' + extra).trim().slice(-8000) });
  });
  pi.on('tool_execution_end', e => {
    if (plan?.status === 'active' && (e.result?.terminate === true ||
      (e.toolName === 'questionnaire' && e.result?.details?.cancelled === true))) terminalTool = true;
  });
  pi.on('turn_end', (e, ctx) => {
    if (plan?.status !== 'active' || e.message.role !== 'assistant') return;
    if (!account(ctx, e.message.usage?.output)) { if (e.outcome === 'completed') ctx.abort(); return; }
    if (e.outcome !== 'completed') { stop(ctx, 'paused', '执行出错或中止'); return; }
    if (terminalTool) { stop(ctx, 'paused', '工具要求停止或用户取消确认'); ctx.abort(); return; }
    const observation = observe(e, plan.check);
    if (observation.touched) checked = observation.checked;
    for (const fact of observation.results) {
      if (!facts.some(f => JSON.stringify(f) === JSON.stringify(fact))) newEvidence = true;
      facts.push(fact);
      if (facts.length > 12) facts.shift();
    }
    answer = excerpt(e.message.content, 8000);
  });
  pi.on('agent_before_settle', async (e, ctx) => {
    if (plan?.status !== 'active') return;
    if (e.outcome !== 'completed') { stop(ctx, 'paused', '执行出错或中止'); return; }
    if (e.continue || e.context.pendingMessages.length || ctx.hasPendingMessages()) return;
    if (plan.check && checked && !plan.clarification) { accepted = `验收通过：${plan.check}`; return; }
    const current = plan, controller = new AbortController(); reviewer = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000), ...(ctx.signal ? [ctx.signal] : [])]);
    try {
      const response = await review(ctx, { goal: plan.goal, acceptanceCommand: plan.check, checked,
        userClarification: plan.clarification, observations: facts, finalAnswer: answer, previousGap: plan.note, newEvidence }, signal);
      if (current !== plan || controller.signal.aborted) return;
      if (!account(ctx, response.usage?.output)) return;
      signal.throwIfAborted();
      if (ctx.hasPendingMessages()) return;
      let { status, reason } = verdict(response);
      if (plan.check && !checked && status === 'done') { status = 'continue'; reason = `缺少验收命令的成功结果：${plan.check}`; }
      if (status === 'done') { accepted = reason; return; }
      if (status === 'blocked') { stop(ctx, 'paused', reason); return; }
      if (awaitingEvidence && !newEvidence) { stop(ctx, 'paused', `再次未通过且没有新的工具证据：${reason}`); return; }
      if (!e.context.canContinue) { stop(ctx, 'paused', '当前上下文无法续跑'); return; }
      newEvidence = false; awaitingEvidence = true;
      save(ctx, { ...plan, note: reason });
      return { entries: [...e.entries, { type: 'custom_message' as const, customType: KEY, content: prompt(plan), display: false }], continue: true };
    } catch {
      if (reviewer === controller && plan?.status === 'active') stop(ctx, 'paused', '审核失败、中断或结论无效；未判定完成');
    } finally { if (reviewer === controller) reviewer = undefined; }
  });
  pi.on('agent_settled', (e, ctx) => {
    if (e.aborted) stop(ctx, 'paused', '操作已中止');
    else if (accepted) stop(ctx, 'done', accepted);
    accepted = null;
  });
}
