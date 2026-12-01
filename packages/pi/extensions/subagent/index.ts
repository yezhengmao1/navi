/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate Pi or agy process for each subagent invocation.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { AGY_TIMEOUT_SECONDS, runAgy } from "./agy.ts";
import { AGY_REVIEW_EVENT } from "./permission-policy.ts";
import { approveAgy, autoApproveAgy, showAgyApproval } from "./agy-approval.ts";
import { confirmPermission } from "../magic-ui/confirmation.js";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	getAgentDir,
	getMarkdownTheme,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cardIcon, renderChainCards, formatSubagentUsage, subagentCallHeader, subagentPanel, toolSurface, updateSubagentHeaderUsage } from "./chain-display.ts";
import { AgentDefinitionsSchema, withAgentDefinitions } from "./agent-definitions.ts";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { SubagentStatus } from "./status.ts";
import { registerScheduler } from "./scheduler.ts";
import { appendTail, BoundedLines, boundedText, finalAssistantText } from "./output.ts";

// Match the host tool Box (including the timing label and its outer gutters).
const surfaceColor = (partial?: boolean, error?: boolean) => partial ? 'toolPendingBg' : error ? 'toolErrorBg' : 'toolSuccessBg';

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const PER_TASK_OUTPUT_CAP = 50 * 1024;

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	_model?: string,
): string {
	return formatSubagentUsage(usage);
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	/** Text-only result for agy or lightweight scheduled runs. */
	finalOutput?: string;
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	/** Omitted by older saved results; false until the backend reports token counts. */
	usageReported?: boolean;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	plannedSteps?: number;
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}

function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || result.finalOutput || getFinalOutput(result.messages) || "(no output)";
	}
	return result.finalOutput || getFinalOutput(result.messages) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

interface DispatchDefaults {
	runApprovedAgy?: typeof runAgy;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

export async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	lightweight = false,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			usageReported: false,
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}

	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const inheritsDispatchConfig = !agent.model;
	const model = agent.model ?? (agent.backend === "agy" ? undefined : dispatchDefaults.model);
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: -1, // Running until the child process actually exits.
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		usageReported: false,
		model,
		step,
	};

	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	if (agent.backend === "agy") {
		const deadline = AbortSignal.timeout(AGY_TIMEOUT_SECONDS * 1000);
		if (signal?.aborted) throw new Error("Subagent was aborted");
		emitUpdate();
		try {
			if (!dispatchDefaults.runApprovedAgy) throw new Error("No authorized agy runner");
			if (agent.tools) throw new Error("Pi tool allowlists cannot be enforced by agy");
			const answer = await dispatchDefaults.runApprovedAgy(`${agent.systemPrompt}\n\nTask: ${task}`,
				cwd ?? defaultCwd, signal ? AbortSignal.any([signal, deadline]) : deadline, { model });
			currentResult.finalOutput = boundedText(answer.trim(), lightweight ? undefined : PER_TASK_OUTPUT_CAP);
			currentResult.exitCode = 0;
		} catch (error) {
			currentResult.exitCode = 1;
			currentResult.errorMessage = deadline.aborted ? `agy 达到 ${AGY_TIMEOUT_SECONDS / 60} 分钟执行上限；请先检查已写入的改动。` : error instanceof Error ? error.message : String(error);
		}
		if (signal?.aborted) throw new Error("Subagent was aborted");
		return currentResult;
	}

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		let wasAborted = false;
		let outputError: string | undefined;

		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: cwd ?? defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			const killProc = () => {
				if (closed || wasAborted) return;
				wasAborted = true;
				proc.kill("SIGTERM");
				killTimer = setTimeout(() => { if (!closed) proc.kill("SIGKILL"); }, 5000);
			};
			const cleanup = () => {
				closed = true;
				clearTimeout(killTimer);
				signal?.removeEventListener("abort", killProc);
			};

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}

				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					if (!lightweight) currentResult.messages.push(msg);
					else if (msg.role === "assistant") currentResult.finalOutput = finalAssistantText(msg);

					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							if ([usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some(Number.isFinite)) currentResult.usageReported = true;
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = lightweight ? boundedText(msg.errorMessage) : msg.errorMessage;
					}
					emitUpdate();
				}

				if (!lightweight && event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};

			const boundedLines = lightweight ? new BoundedLines(processLine, () => {
				outputError = "Subagent JSON event exceeded the 4 Mi-character output limit.";
				killProc();
			}) : undefined;
			proc.stdout.on("data", (data) => {
				if (boundedLines) { boundedLines.push(data); return; }
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});

			proc.stderr.on("data", (data) => {
				currentResult.stderr = lightweight
					? appendTail(currentResult.stderr, data.toString())
					: currentResult.stderr + data.toString();
			});

			proc.on("close", (code) => {
				cleanup();
				if (boundedLines) boundedLines.end();
				else if (buffer.trim()) processLine(buffer);
				resolve(code ?? 1);
			});

			proc.on("error", (error) => {
				cleanup();
				currentResult.stderr = lightweight
					? appendTail(currentResult.stderr, String(error))
					: currentResult.stderr + String(error);
				resolve(1);
			});

			if (signal) {
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		if (outputError) throw new Error(outputError);
		if (wasAborted) throw new Error("Subagent was aborted");
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	definitions: Type.Optional(AgentDefinitionsSchema),
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Deprecated compatibility flag. Cannot disable confirmation for untrusted project-local agents.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export default function (pi: ExtensionAPI) {
	let approvalQueue = Promise.resolve();
	function queueDialog<T>(show: () => Promise<T>): Promise<T> {
		const result = approvalQueue.then(show);
		approvalQueue = result.then(() => {}, () => {});
		return result;
	}
	function permissionCheck(ctx: import('@earendil-works/pi-coding-agent').ExtensionContext, signal: AbortSignal) {
		const trusted = () => !signal.aborted && ctx.isProjectTrusted?.() === true;
		const autoApprove = () => trusted() && ctx.mode === 'tui' && ctx.hasUI && autoApproveAgy();
		const confirmOnce = async (preview: string) => {
			if (!trusted()) return false;
			let reason = '未连接到 safety-guard 审查器';
			const request: { review?: (call: unknown, context: typeof ctx, signal: AbortSignal, explain: (msg: string) => void) => Promise<boolean> } = {};
			try {
				pi.events.emit(AGY_REVIEW_EVENT, request);
				if (request.review) {
					reason = '审查器未明确判定低风险';
					if (await request.review(JSON.parse(preview), ctx, signal, msg => { reason = msg; }) === true) return trusted();
				}
			} catch { reason = '权限请求解析或审查失败'; }
			return queueDialog(async () => trusted() && ctx.mode === 'tui' && ctx.hasUI &&
				(await showAgyApproval(ctx, preview, signal, true, reason)).allow && trusted());
		};
		return { autoApprove, confirmOnce };
	}
	registerScheduler(pi, async (agent, task, ctx, signal, approvalCtx) => {
		const result = await runSingleAgent(ctx.cwd, {
			runApprovedAgy: approvalCtx && ((prompt, cwd, runSignal, options) => {
				if (runSignal.aborted || !approvalCtx.isProjectTrusted?.()) throw new Error('Schedule no longer authorized');
				return runAgy(prompt, cwd, runSignal, {...options, ...permissionCheck(approvalCtx, runSignal)});
			}),
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			thinkingLevel: ctx.thinkingLevel,
		}, [agent], agent.name, task, undefined, undefined, signal, undefined,
			results => ({ mode: "single", agentScope: agent.source, projectAgentsDir: null, results }), true);
		return `${isFailedResult(result) ? "Failed" : "Completed"}: ${agent.name}\n${getResultOutput(result)}`;
	});
	const status = new SubagentStatus();
	const resetStatus = (_event: unknown, ctx: import("@earendil-works/pi-coding-agent").ExtensionContext) => {
		status.reset();
		pi.events.emit("magic-ui:subagent-status", { lines: undefined, handled: false });
		if (ctx.mode === "tui") ctx.ui.setWidget("subagent-status", undefined);
	};
	pi.on("session_start", resetStatus);
	pi.on("session_switch", resetStatus);
	pi.on("session_shutdown", resetStatus);
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context. Bundled collaborators: agy (Antigravity CLI) and pi (zai-coding-cn/glm-5.4); call by agent name without definitions.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Optional definitions [{name, instructions, model?, tools?}] create dynamic task-specific agents without role files.",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptGuidelines: ["When the user requests collaboration with agy (%agy) or Pi agent (%pi), delegate the actual work using subagent with the matching saved agent name and no inline definitions. For independent tasks use one parallel tasks call. Do not launch either CLI via bash, poll logs, or silently substitute the parent for a failed worker. A mention alone is not a request to run a task."],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				runApprovedAgy: async (prompt, cwd, childSignal, options) => {
					if (path.resolve(cwd) !== path.resolve(ctx.cwd)) throw new Error("agy requires the current trusted workspace.");
					// Serialize dialogs, not executions. Preview the actual substituted chain prompt.
					await queueDialog(() => approveAgy(ctx,
						(options?.model ? `model=${options.model}\n` : "") + prompt, childSignal));
					return runAgy(prompt, ctx.cwd, childSignal, { ...options,
						...permissionCheck(ctx, childSignal),
					});
				},
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = withAgentDefinitions(discovery.agents, params.definitions);

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					...(mode === "chain" ? { plannedSteps: params.chain?.length } : {}),
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (
				(agentScope === "project" || agentScope === "both") &&
				!ctx.isProjectTrusted?.()
			) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = ctx.hasUI && await confirmPermission(ctx,
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`, pi.events,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							isError: true,
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
				}
			}

			if (hasTasks && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return {
					content: [{ type: "text", text: `Too many parallel tasks (${params.tasks!.length}). Max is ${MAX_PARALLEL_TASKS}.` }],
					details: makeDetails("parallel")([]),
				};
			}
			const requested = hasChain ? params.chain! : hasTasks ? params.tasks! : [{ agent: params.agent! }];
			// Progress is rendered in the tool result cards; do not duplicate it above the editor.
			if (ctx.mode === "tui") {
				pi.events.emit("magic-ui:subagent-status", { lines: undefined, handled: true });
				ctx.ui.setWidget("subagent-status", undefined);
			}
			const board = status.start(_toolCallId, requested.map(task => task.agent), () => {});
			const runTracked = async (index: number, ...args: Parameters<typeof runSingleAgent>) => {
				if (signal?.aborted) {
					board.set(index, "cancelled");
					throw new Error("Subagent was aborted");
				}
				board.set(index, "running");
				try {
					const result = await runSingleAgent(...args);
					board.set(index, signal?.aborted || result.stopReason === "aborted" ? "cancelled" : isFailedResult(result) ? "failed" : "completed");
					return result;
				} catch (error) {
					board.set(index, signal?.aborted ? "cancelled" : "failed");
					throw error;
				}
			};

			try {
			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runTracked(i,
						ctx.cwd,
						dispatchDefaults,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getResultOutput(result);
				}
				return {
					content: [{ type: "text", text: getResultOutput(results[results.length - 1]) }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						usageReported: false,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const results = await mapWithConcurrencyLimit(params.tasks, MAX_CONCURRENCY, async (t, index) => {
					const result = await runTracked(index,
						ctx.cwd,
						dispatchDefaults,
						agents,
						t.agent,
						t.task,
						t.cwd,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task) {
				const result = await runTracked(0,
					ctx.cwd,
					dispatchDefaults,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getResultOutput(result) }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
			} finally {
				board.finish(signal?.aborted ?? false);
			}
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			const scopeLabel = { user: "用户配置", project: "项目配置", both: "用户及项目配置" }[scope];
			const chain = !!args.chain?.length;
			const total = chain ? args.chain!.length : args.tasks?.length;
			return subagentCallHeader(() => {
				const icon = cardIcon(theme, total ? (chain ? '' : '') : '', 'title');
				const title = total ? `${chain ? '串行任务' : '并行任务'} · ${_context?.state?.subagentProgress ?? `0/${total} ${chain ? '步' : '项'}完成`}`
					: `子任务 · ${args.agent || '…'}`;
				return icon + ' ' + theme.bold(title) + theme.fg('muted', ` [${scopeLabel}]`);
			}, theme, () => _context?.state?.subagentUsage, surfaceColor(_context?.isPartial, _context?.isError));
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			const bg = surfaceColor(isPartial, _context?.isError);
			const details = result.details as SubagentDetails | undefined;
			// An aborted invocation can end with text only. Retain its last usage label.
			if (details?.results?.length || !_context?.isError) updateSubagentHeaderUsage(_context?.state, details?.results ?? [], details?.mode === 'chain' || details?.mode === 'parallel'
				? { total: _context?.args?.chain?.length || _context?.args?.tasks?.length || details.plannedSteps || details.results.length, unit: details.mode === 'chain' ? '步' : '项' } : undefined);
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				if (_context?.isError && text?.type === "text" && text.text === "Subagent was aborted") {
					return toolSurface(subagentPanel(new Text(theme.fg("muted", "执行状态"), 0, 0),
						new Text(theme.fg("dim", "") + " 子任务已中止", 0, 0), theme), theme, bg);
				}
				return toolSurface(new Text(text?.type === "text" ? text.text : "(no output)", 0, 0), theme, bg);
			}

			const mdTheme = getMarkdownTheme();

			if (details.mode === "single" || details.mode === "chain" || details.mode === "parallel") {
				return renderChainCards(details.results.map((r, index) => ({
					agent: r.agent, step: r.step ?? index + 1, task: r.task,
					status: r.exitCode === -1 ? "running" : isFailedResult(r) ? "failed" : "completed",
					output: r.finalOutput || getFinalOutput(r.messages),
					error: r.errorMessage || r.stderr || (r.stopReason === "aborted" ? "任务已中断" : r.stopReason === "error" ? "模型运行错误，未提供具体原因" : undefined),
					tools: getDisplayItems(r.messages).filter((item): item is Extract<DisplayItem, { type: "toolCall" }> => item.type === "toolCall")
						.map(item => formatToolCall(item.name, item.args, theme.fg.bind(theme))),
					usage: r.usageReported === false ? "词元未上报" : formatUsageStats(r.usage, r.model),
				})), details.plannedSteps ?? details.results.length, '', expanded, theme, mdTheme, details.mode, bg);
			}

			const text = result.content[0];
			return toolSurface(new Text(text?.type === "text" ? text.text : "(no output)", 0, 0), theme, bg);
		},
	});
}
