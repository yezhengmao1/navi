import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

export interface SwarmCoordinator {
  name: "coordinator";
  terminal: string;
  sessionFile: string | null;
  cwd: string;
}

export interface SwarmMember {
  name: string;
  role: "writer" | "reader";
  brief: string;
  terminal: string;
  hcName: string;
  cwd: string;
  worktree: string | null;
  branch: string | null;
  sessionDir: string;
  model: string | null;
  status: "active" | "killed";
  createdAt: string;
}

export interface SwarmDoc {
  id: string;
  goal: string;
  createdAt: string;
  status: "active" | "ended";
  repo: string | null;
  baseBranch: string | null;
  machineHome: string;
  coordinator: SwarmCoordinator;
  members: SwarmMember[];
}

export interface BoardEntry {
  ts: string;
  from: string;
  to: string[];
  text: string;
  kind: "post" | "brief" | "system";
}

export function swarmRootDir(): string {
  return path.join(os.homedir(), ".pi", "swarm");
}

export function generateSwarmId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const hex = crypto.randomBytes(2).toString("hex");
  return `${date}-${time}-${hex}`;
}

export function swarmFilePath(dir: string): string {
  return path.join(dir, "swarm.json");
}

export function boardFilePath(dir: string): string {
  return path.join(dir, "board.jsonl");
}

export function readSwarm(dir: string): SwarmDoc | null {
  try {
    const raw = fs.readFileSync(swarmFilePath(dir), "utf-8");
    const parsed = JSON.parse(raw) as SwarmDoc;
    if (!parsed || typeof parsed !== "object" || !parsed.id) return null;
    if (!Array.isArray(parsed.members)) parsed.members = [];
    return parsed;
  } catch {
    return null;
  }
}

export function writeSwarm(dir: string, doc: SwarmDoc): void {
  fs.mkdirSync(dir, { recursive: true });
  const target = swarmFilePath(dir);
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, target);
}

export function appendBoard(dir: string, entry: Omit<BoardEntry, "ts"> & { ts?: string }): BoardEntry {
  fs.mkdirSync(dir, { recursive: true });
  const full: BoardEntry = {
    ts: entry.ts ?? new Date().toISOString(),
    from: entry.from,
    to: entry.to,
    text: entry.text,
    kind: entry.kind,
  };
  fs.appendFileSync(boardFilePath(dir), JSON.stringify(full) + "\n", "utf-8");
  return full;
}

export function readRecentBoard(dir: string, limit = 20): BoardEntry[] {
  try {
    const raw = fs.readFileSync(boardFilePath(dir), "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    const out: BoardEntry[] = [];
    for (const line of slice) {
      try {
        const obj = JSON.parse(line) as BoardEntry;
        if (obj && typeof obj.text === "string") out.push(obj);
      } catch {
        // ignore malformed partial line
      }
    }
    return out;
  } catch {
    return [];
  }
}
