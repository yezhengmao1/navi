export function coordinatorPrompt(opts: {
  id: string;
  goal: string;
  dir: string;
  repo: string | null;
  baseBranch: string | null;
  cwd: string;
  coordinatorTerminal: string;
}): string {
  const repoInfo = opts.repo
    ? `Git 仓库：${opts.repo}（当前基准分支：${opts.baseBranch ?? "HEAD"}）`
    : `工作目录：${opts.cwd}（非 Git 仓库，worker 将共享此目录）`;

  return [
    `[swarm 启动] 你现在是本次 Swarm（ID: ${opts.id}）的协调者（@coordinator）。`,
    `总目标：${opts.goal}`,
    repoInfo,
    `协调者终端：${opts.coordinatorTerminal || "（未知）"} · 状态目录：${opts.dir}`,
    ``,
    `工作方式与要求：`,
    `1. 先快速了解任务边界，将工作拆分为 2~4 个可干净并行的写入任务（writer，如 parser、api-tests、ui-fix 等）以及 1 个只读验收角色 \`verifier\`（role: "reader"）。如果任务很小，也可以只派 1~2 个 writer + 1 个 verifier。`,
    `2. 使用 \`swarm_add\` 启动每个成员：`,
    `   - writer 会自动获得独立 git worktree（分支 \`swarm/${opts.id}/<name>\`）；请在 brief 中明确写清：负责范围、改动文件、完成标准、以及必须提交到自己的分支。`,
    `   - verifier（reader）在主目录运行，用于查看各 writer worktree 的 diff（\`git -C <worktree> diff ${opts.baseBranch ?? "HEAD"}...\`）并跑测试，发现问题通过 \`swarm_post\` 直接退回给对应 writer。`,
    `3. 当所有 worker 已部署后，请结束当前回合等待消息。worker 通过 \`swarm_post\` 发来的消息会以 \`[swarm ...\` 开头作为新消息到达，hc 子终端状态通知也可能到达。`,
    `4. 不要用 sleep 轮询；需要等待某个终端时可在 bash 中使用 \`hc wait <terminal>\`，或调用 \`swarm_status\` 查看状态与消息板。`,
    `5. 经 verifier 确认通过后，由你在主仓库把各 writer 分支 \`swarm/${opts.id}/<name>\` 合并回当前分支（${opts.baseBranch ?? "HEAD"}），解决冲突并做最终验证，调用 \`swarm_kill\` 清理已完成 worker，然后向用户汇报结果。`,
  ].join("\n");
}

export function workerPrompt(opts: {
  id: string;
  name: string;
  role: "writer" | "reader";
  goal: string;
  brief: string;
  cwd: string;
  worktree: string | null;
  branch: string | null;
  baseBranch: string | null;
  coordinatorTerminal: string;
}): string {
  const loc = opts.worktree
    ? `你的专属 worktree 目录：${opts.cwd}\n你的专属分支：${opts.branch}（基于 ${opts.baseBranch ?? "HEAD"}）`
    : `你的工作目录：${opts.cwd}（${opts.role === "reader" ? "只读验收角色，不要直接修改业务代码，除非明确要求写测试脚本" : "共享目录"}）`;

  return [
    `[swarm 成员指派] 你是 Swarm（${opts.id}）的成员 @${opts.name}（role: ${opts.role}）。`,
    `总目标：${opts.goal}`,
    `你的任务 brief：`,
    opts.brief,
    ``,
    loc,
    `协调者终端：${opts.coordinatorTerminal || "coordinator"}`,
    ``,
    `协作规范：`,
    `- 汇报进度、提问或交付结果请使用工具 \`swarm_post\`（例如 \`to: ["coordinator"]\` 或点名其他成员如 \`["verifier"]\`）。`,
    opts.role === "writer"
      ? `- 完成修改并自测后，请将改动提交（git add & git commit）到你的分支 \`${opts.branch ?? "当前分支"}\`，再用 \`swarm_post\` 向 coordinator（及 verifier）汇报结果与分支/提交信息。`
      : `- 请检查对应 writer worktree 的改动（如 \`git -C <worktree> diff ${opts.baseBranch ?? "HEAD"}...\`）并运行测试；有问题直接 \`swarm_post\` 发给对应 writer 要求修复，通过则 \`swarm_post\` 给 coordinator。`,
    `- 严禁调用 \`/swarm\` 或 \`swarm_add\` / \`swarm_kill\`。`,
    `- 完成后请用 \`swarm_post\` 发送最终总结并结束回合；如果收到 \`[swarm @...]\` 退回或追问，继续处理即可。`,
  ].join("\n");
}
