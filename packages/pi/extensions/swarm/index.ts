import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { coordinatorPrompt, workerPrompt } from "./prompts.ts";
import {
  appendBoard,
  generateSwarmId,
  readRecentBoard,
  readSwarm,
  swarmRootDir,
  writeSwarm,
  type SwarmDoc,
  type SwarmMember,
} from "./store.ts";

const ENTRY_TYPE = "swarm";
const VALID_MEMBER_NAME = /^[a-z][a-z0-9_-]{0,15}$/;
const RESERVED_NAMES = new Set(["coordinator", "all", "user"]);

function resolveHcCommand(): string {
  const homeLocal = path.join(os.homedir(), ".local", "bin", "hc");
  if (fs.existsSync(homeLocal)) return homeLocal;
  if (fs.existsSync("/usr/local/bin/hc")) return "/usr/local/bin/hc";
  return "hc";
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
  const fallback = path.join(os.homedir(), ".pi", "agent", "bin", "pi");
  return { command: fs.existsSync(fallback) ? fallback : "pi", args };
}

function execAsync(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, timeout: opts.timeout ?? 30_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stderr?.trim() || stdout?.trim() || err.message;
          reject(new Error(`${cmd} ${args[0] ?? ""}: ${msg}`));
          return;
        }
        resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function detectGitRepo(cwd: string): Promise<{ repo: string | null; baseBranch: string | null }> {
  try {
    const top = await execAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: 10_000 });
    const repo = top.stdout.trim() || null;
    if (!repo) return { repo: null, baseBranch: null };
    try {
      const br = await execAsync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 10_000 });
      return { repo, baseBranch: br.stdout.trim() || null };
    } catch {
      return { repo, baseBranch: null };
    }
  } catch {
    return { repo: null, baseBranch: null };
  }
}

function workerEnv(): { dir: string; member: string } | null {
  const dir = process.env.PI_SWARM_DIR?.trim();
  const member = process.env.PI_SWARM_MEMBER?.trim();
  if (dir && member) return { dir, member };
  return null;
}

function normName(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

function formatHcStatus(info: any): string {
  if (!info || typeof info !== "object") return "unknown";
  const st = info.state ?? "unknown";
  const agentSt = info.status?.state ?? "";
  return agentSt ? `${st}/${agentSt}` : String(st);
}

export default function swarmExtension(pi: ExtensionAPI) {
  const hcBin = resolveHcCommand();
  let coordDir: string | null = null;

  function activeRole(): { role: "worker"; dir: string; name: string } | { role: "coordinator"; dir: string } | null {
    const w = workerEnv();
    if (w) return { role: "worker", dir: w.dir, name: w.member };
    if (coordDir) {
      const doc = readSwarm(coordDir);
      if (doc && doc.status === "active") return { role: "coordinator", dir: coordDir };
      coordDir = null;
    }
    return null;
  }

  function updateUiStatus(ctx: ExtensionContext): void {
    const w = workerEnv();
    if (w) {
      const doc = readSwarm(w.dir);
      ctx.ui.setStatus(ENTRY_TYPE, `Swarm ${doc?.id?.slice(-4) ?? ""} · @${w.member}`);
      return;
    }
    if (coordDir) {
      const doc = readSwarm(coordDir);
      if (doc && doc.status === "active") {
        const activeCount = doc.members.filter((m) => m.status === "active").length;
        ctx.ui.setStatus(ENTRY_TYPE, `Swarm ${doc.id.slice(-4)} · @coordinator (${activeCount})`);
        return;
      }
    }
    ctx.ui.setStatus(ENTRY_TYPE, undefined);
  }

  function restore(ctx: ExtensionContext): void {
    if (workerEnv()) {
      updateUiStatus(ctx);
      return;
    }
    const entries = ctx.sessionManager.getBranch();
    const last = entries.findLast((e: any) => e.type === "custom" && e.customType === ENTRY_TYPE) as
      | { data?: { dir?: string } | null }
      | undefined;
    const candidate = last?.data?.dir ?? null;
    if (candidate) {
      const doc = readSwarm(candidate);
      coordDir = doc && doc.status === "active" ? candidate : null;
    } else {
      coordDir = null;
    }
    updateUiStatus(ctx);
  }

  pi.on("session_start", (_e, ctx) => restore(ctx));
  pi.on("session_switch", (_e, ctx) => restore(ctx));
  pi.on("session_tree", (_e, ctx) => restore(ctx));
  pi.on("session_shutdown", (_e, ctx) => {
    coordDir = null;
    ctx.ui.setStatus(ENTRY_TYPE, undefined);
  });

  async function hcGetStatus(terminal: string): Promise<any | null> {
    if (!terminal) return null;
    try {
      const { stdout } = await execAsync(hcBin, ["get", terminal, "--json"], { timeout: 10_000 });
      return JSON.parse(stdout);
    } catch {
      return null;
    }
  }

  async function buildStatusReport(dir: string): Promise<string> {
    const doc = readSwarm(dir);
    if (!doc) return `找不到 swarm 状态：${dir}`;
    const coordInfo = await hcGetStatus(doc.coordinator.terminal);
    const memberInfos = await Promise.all(doc.members.map((m) => hcGetStatus(m.terminal)));

    const lines: string[] = [
      `Swarm ${doc.id} [${doc.status}] · 目标：${doc.goal}`,
      `仓库：${doc.repo ?? doc.coordinator.cwd}${doc.baseBranch ? ` (${doc.baseBranch})` : ""}`,
      `成员：`,
      `  - @coordinator [coordinator] · ${doc.coordinator.terminal || "(none)"} · ${formatHcStatus(coordInfo)} · ${doc.coordinator.cwd}`,
    ];
    for (let i = 0; i < doc.members.length; i++) {
      const m = doc.members[i];
      const st = m.status === "killed" ? "killed" : formatHcStatus(memberInfos[i]);
      lines.push(
        `  - @${m.name} [${m.role}] · ${m.terminal} · ${st}${m.branch ? ` · ${m.branch}` : ""} · ${m.cwd}`,
      );
    }
    const recent = readRecentBoard(dir, 20);
    lines.push("", `消息板（最近 ${recent.length} 条）：`);
    if (recent.length === 0) {
      lines.push("  （暂无消息）");
    } else {
      for (const b of recent) {
        const tm = b.ts.slice(11, 19);
        const toStr = b.to.map((x) => `@${x}`).join(",");
        lines.push(`  [${tm}] [${b.kind}] @${b.from} → ${toStr}: ${b.text}`);
      }
    }
    return lines.join("\n");
  }

  // ---- Command: /swarm ----
  pi.registerCommand("swarm", {
    description: "启动或管理 Pi Swarm：/swarm <任务> | /swarm status | /swarm end",
    handler: async (args, ctx) => {
      const input = args.trim();
      const tell = (msg: string, level: "info" | "warning" | "error" = "info") => ctx.ui.notify(msg, level);

      if (!input || input === "help") {
        tell("用法：\n  /swarm <任务目标>   创建协作团队并立刻开始\n  /swarm status       查看成员状态与消息板\n  /swarm end          结束当前 swarm 并关闭全部 worker", "info");
        return;
      }

      if (input === "status") {
        const identity = activeRole();
        if (!identity) {
          tell("当前没有活跃的 swarm。输入 /swarm <任务目标> 启动。", "info");
          return;
        }
        const report = await buildStatusReport(identity.dir);
        tell(report, "info");
        return;
      }

      if (input === "end") {
        if (workerEnv()) {
          tell("只有协调者可以执行 /swarm end。", "warning");
          return;
        }
        if (!coordDir) {
          tell("当前没有活跃的 swarm。", "info");
          return;
        }
        const dir = coordDir;
        const doc = readSwarm(dir);
        if (doc) {
          for (const m of doc.members) {
            if (m.status === "active" && m.terminal) {
              try {
                await execAsync(hcBin, ["kill", m.terminal], { timeout: 10_000 });
              } catch {
                // already stopped
              }
              m.status = "killed";
            }
          }
          doc.status = "ended";
          writeSwarm(dir, doc);
          appendBoard(dir, {
            from: "coordinator",
            to: ["all"],
            text: "swarm ended",
            kind: "system",
          });
        }
        coordDir = null;
        pi.appendEntry(ENTRY_TYPE, null);
        updateUiStatus(ctx);
        tell(`Swarm ${doc?.id ?? ""} 已结束（已保留 worktree 和分支以便检查或手动清理）。`, "info");
        return;
      }

      // /swarm <goal>
      if (workerEnv()) {
        tell("当前是 swarm worker，不能再启动嵌套 swarm。", "error");
        return;
      }
      if (coordDir) {
        const existing = readSwarm(coordDir);
        if (existing && existing.status === "active") {
          tell(`已有活跃的 swarm（${existing.id}），请先执行 /swarm end。`, "warning");
          return;
        }
        coordDir = null;
      }
      if (!ctx.isIdle()) {
        tell("请等待当前回合结束后再执行 /swarm。", "warning");
        return;
      }

      const id = generateSwarmId();
      const dir = path.join(swarmRootDir(), id);
      fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });

      const { repo, baseBranch } = await detectGitRepo(ctx.cwd);
      const coordinatorTerminal = process.env.HC_TERMINAL_ID?.trim() || "";
      const sessionFile = ctx.sessionManager.getSessionFile?.() ?? null;

      const doc: SwarmDoc = {
        id,
        goal: input,
        createdAt: new Date().toISOString(),
        status: "active",
        repo,
        baseBranch,
        machineHome: os.homedir(),
        coordinator: {
          name: "coordinator",
          terminal: coordinatorTerminal,
          sessionFile,
          cwd: ctx.cwd,
        },
        members: [],
      };
      writeSwarm(dir, doc);
      appendBoard(dir, {
        from: "coordinator",
        to: ["all"],
        text: `swarm started: ${input}`,
        kind: "system",
      });

      coordDir = dir;
      pi.appendEntry(ENTRY_TYPE, { dir });
      updateUiStatus(ctx);

      const promptText = coordinatorPrompt({
        id,
        goal: input,
        dir,
        repo,
        baseBranch,
        cwd: ctx.cwd,
        coordinatorTerminal,
      });
      try {
        pi.sendMessage({ customType: ENTRY_TYPE, content: promptText, display: true }, { triggerTurn: true });
      } catch (err) {
        coordDir = null;
        pi.appendEntry(ENTRY_TYPE, null);
        doc.status = "ended";
        writeSwarm(dir, doc);
        updateUiStatus(ctx);
        throw err;
      }
    },
  });

  // ---- Tools ----

  pi.registerTool({
    name: "swarm_add",
    label: "Swarm · Add Worker",
    description: "协调者专用：为当前 swarm 启动一个完整 Pi worker（writer 自动建独立 git worktree，reader 用主目录），并指派 brief。",
    parameters: Type.Object({
      name: Type.String({ description: "成员名称：^[a-z][a-z0-9_-]{0,15}$，如 parser、api-tests、verifier" }),
      role: Type.Union([Type.Literal("writer"), Type.Literal("reader")], {
        description: "writer 修改代码并自动获得独立 worktree；reader（如 verifier）只读检查并跑测试",
      }),
      brief: Type.String({ description: "清晰的任务边界、负责文件/模块与完成标准" }),
      model: Type.Optional(Type.String({ description: "可选：覆盖默认模型（如 openai-codex/gpt-6.2-astra）" })),
      thinking: Type.Optional(Type.String({ description: "可选：off | minimal | low | medium | high | xhigh | max" })),
    }),
    async execute(_id, params, _signal, _update, _ctx) {
      const identity = activeRole();
      if (!identity || identity.role !== "coordinator") {
        throw new Error("swarm_add 仅限拥有活跃 swarm 的协调者调用（请先由用户运行 /swarm <目标>，且 worker 禁止调用）。");
      }
      const doc = readSwarm(identity.dir);
      if (!doc || doc.status !== "active") {
        throw new Error("当前 swarm 不存在或已结束。");
      }

      const name = normName(params.name);
      if (!VALID_MEMBER_NAME.test(name) || RESERVED_NAMES.has(name)) {
        throw new Error(`非法成员名 "${params.name}"：需匹配 ^[a-z][a-z0-9_-]{0,15}$ 且不能为 coordinator/all/user`);
      }
      if (doc.members.some((m) => m.name === name)) {
        throw new Error(`成员 @${name} 已存在，不能重复创建。`);
      }

      const idLast4 = doc.id.slice(-4);
      let cwd = doc.repo || doc.coordinator.cwd;
      let worktree: string | null = null;
      let branch: string | null = doc.baseBranch;

      if (params.role === "writer" && doc.repo) {
        const repoBase = path.basename(doc.repo);
        worktree = path.join(os.homedir(), ".herdr", "worktrees", repoBase, `swarm-${idLast4}-${name}`);
        branch = `swarm/${doc.id}/${name}`;
        fs.mkdirSync(path.dirname(worktree), { recursive: true });
        await execAsync("git", ["-C", doc.repo, "worktree", "add", "-b", branch, worktree, "HEAD"], {
          timeout: 30_000,
        });
        cwd = worktree;
      }

      const sessionDir = path.join(identity.dir, "sessions", name);
      fs.mkdirSync(sessionDir, { recursive: true });
      const hcName = `sw-${idLast4}-${name}`.slice(0, 32);

      const prompt = workerPrompt({
        id: doc.id,
        name,
        role: params.role,
        goal: doc.goal,
        brief: params.brief,
        cwd,
        worktree,
        branch,
        baseBranch: doc.baseBranch,
        coordinatorTerminal: doc.coordinator.terminal,
      });

      const piArgs: string[] = [
        "--session-dir",
        sessionDir,
        "--name",
        `swarm:${name}`,
        ...(params.model ? ["--model", params.model] : []),
        ...(params.thinking ? ["--thinking", params.thinking] : []),
        prompt,
      ];
      const piInv = getPiInvocation(piArgs);

      const hcArgs: string[] = [
        "run",
        "--bg",
        "--json",
        "--name",
        hcName,
        "--cwd",
        cwd,
        "--outlive-parent",
        "--label",
        `herdr.swarm=${doc.id}`,
        "--label",
        `herdr.swarm.member=${name}`,
        "--label",
        `herdr.swarm.role=${params.role}`,
        "--",
        "env",
        `PI_SWARM_DIR=${identity.dir}`,
        `PI_SWARM_MEMBER=${name}`,
        piInv.command,
        ...piInv.args,
      ];

      const { stdout } = await execAsync(hcBin, hcArgs, { cwd, timeout: 30_000 });
      let spawned: any;
      try {
        spawned = JSON.parse(stdout);
      } catch {
        throw new Error(`解析 hc run 输出失败: ${stdout}`);
      }
      const address = String(spawned?.address || "");
      if (!address) {
        throw new Error(`hc run 未返回 terminal address: ${stdout}`);
      }

      const member: SwarmMember = {
        name,
        role: params.role,
        brief: params.brief,
        terminal: address,
        hcName,
        cwd,
        worktree,
        branch,
        sessionDir,
        model: params.model ?? null,
        status: "active",
        createdAt: new Date().toISOString(),
      };
      doc.members.push(member);
      writeSwarm(identity.dir, doc);
      appendBoard(identity.dir, {
        from: "coordinator",
        to: [name],
        text: params.brief,
        kind: "brief",
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                name,
                role: params.role,
                address,
                hcName,
                cwd,
                worktree,
                branch,
                sessionDir,
              },
              null,
              2,
            ),
          },
        ],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: "swarm_post",
    label: "Swarm · Post Message",
    description: "在 Swarm 共享消息板发消息，并通过 hc send 唤醒被 @ 的成员（coordinator、具体成员名、all 或 user）。",
    parameters: Type.Object({
      to: Type.Array(Type.String(), {
        description: "接收者列表，如 [\"coordinator\"], [\"verifier\"], [\"all\"], 或 [\"user\"]（仅写消息板不发终端）",
      }),
      text: Type.String({ description: "要发送的正文内容" }),
    }),
    async execute(_id, params, _signal, _update, _ctx) {
      const identity = activeRole();
      if (!identity) {
        throw new Error("当前会话不属于任何活跃的 swarm。");
      }
      const doc = readSwarm(identity.dir);
      if (!doc || doc.status !== "active") {
        throw new Error("当前 swarm 不存在或已结束。");
      }

      const selfName = identity.role === "coordinator" ? "coordinator" : identity.name;
      const rawTargets = (params.to ?? []).map(normName).filter(Boolean);
      const targets = rawTargets.length > 0 ? rawTargets : [selfName === "coordinator" ? "all" : "coordinator"];

      const recipientRecords: Array<{ name: string; terminal: string | null; error?: string }> = [];
      const seenNames = new Set<string>();

      const pushRecipient = (name: string, terminal: string | null, error?: string) => {
        if (seenNames.has(name)) return;
        seenNames.add(name);
        recipientRecords.push({ name, terminal, error });
      };

      for (const target of targets) {
        if (target === "all") {
          if (selfName !== "coordinator" && doc.coordinator.terminal) {
            pushRecipient("coordinator", doc.coordinator.terminal);
          }
          for (const m of doc.members) {
            if (m.name !== selfName && m.status === "active") {
              pushRecipient(m.name, m.terminal);
            }
          }
          continue;
        }
        if (target === "user") {
          pushRecipient("user", null);
          continue;
        }
        if (target === "coordinator") {
          if (selfName === "coordinator") continue;
          if (!doc.coordinator.terminal) {
            pushRecipient("coordinator", null, "协调者终端地址未知");
          } else {
            pushRecipient("coordinator", doc.coordinator.terminal);
          }
          continue;
        }
        const m = doc.members.find((x) => x.name === target);
        if (!m) {
          pushRecipient(target, null, `未知成员 @${target}`);
        } else if (m.status !== "active") {
          pushRecipient(target, null, `成员 @${target} 状态为 ${m.status}`);
        } else {
          pushRecipient(target, m.terminal);
        }
      }

      const boardTo = seenNames.size > 0 ? Array.from(seenNames) : targets;
      appendBoard(identity.dir, {
        from: selfName,
        to: boardTo,
        text: params.text,
        kind: "post",
      });

      const toTags = boardTo.map((x) => `@${x}`).join(" ");
      const wireMessage = `[swarm @${selfName} → ${toTags}] ${params.text}\n（用 swarm_post 回复）`;
      const deliveries: Array<{ to: string; terminal?: string; status: string; detail?: string }> = [];

      for (const rec of recipientRecords) {
        if (rec.error) {
          deliveries.push({ to: rec.name, status: "skipped", detail: rec.error });
          continue;
        }
        if (!rec.terminal) {
          deliveries.push({ to: rec.name, status: "board_only" });
          continue;
        }
        try {
          await execAsync(hcBin, ["send", rec.terminal, wireMessage], { timeout: 30_000 });
          deliveries.push({ to: rec.name, terminal: rec.terminal, status: "sent" });
        } catch (err: any) {
          deliveries.push({
            to: rec.name,
            terminal: rec.terminal,
            status: "send_failed",
            detail: String(err?.message ?? err),
          });
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ posted: true, from: selfName, to: boardTo, deliveries }, null, 2),
          },
        ],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: "swarm_status",
    label: "Swarm · Status",
    description: "查看当前 Swarm 全部成员的运行状态（hc get）以及消息板最近 20 条记录。",
    parameters: Type.Object({}),
    async execute() {
      const identity = activeRole();
      if (!identity) {
        throw new Error("当前会话不属于任何活跃的 swarm。");
      }
      const report = await buildStatusReport(identity.dir);
      return { content: [{ type: "text" as const, text: report }], details: undefined };
    },
  });

  pi.registerTool({
    name: "swarm_kill",
    label: "Swarm · Kill Worker",
    description: "协调者专用：终止指定 worker 终端并将其标记为 killed（保留对应 worktree 与分支）。",
    parameters: Type.Object({
      name: Type.String({ description: "要终止的成员名称，如 parser" }),
    }),
    async execute(_id, params) {
      const identity = activeRole();
      if (!identity || identity.role !== "coordinator") {
        throw new Error("swarm_kill 仅限协调者调用。");
      }
      const doc = readSwarm(identity.dir);
      if (!doc || doc.status !== "active") {
        throw new Error("当前 swarm 不存在或已结束。");
      }
      const name = normName(params.name);
      const member = doc.members.find((m) => m.name === name);
      if (!member) {
        throw new Error(`找不到成员 @${name}`);
      }
      if (member.terminal) {
        try {
          await execAsync(hcBin, ["kill", member.terminal], { timeout: 10_000 });
        } catch {
          // ignore if already dead
        }
      }
      member.status = "killed";
      writeSwarm(identity.dir, doc);
      appendBoard(identity.dir, {
        from: "coordinator",
        to: [name],
        text: `killed @${name} (${member.terminal})`,
        kind: "system",
      });
      return {
        content: [{ type: "text" as const, text: `已终止 @${name} (${member.terminal})，worktree 保留在 ${member.cwd}` }],
        details: undefined,
      };
    },
  });
}
