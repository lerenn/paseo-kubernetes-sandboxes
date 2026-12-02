import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { runSafeGit } from "./safe-git.js";

// Daemon-side worktree setup: a command the user configured in the plugin's settings for a repository,
// such as `asdev worktree adopt`, run once in a new workspace's worktree before any sandbox process runs
// there. It does on the daemon what a sandbox can't: create submodule worktrees in the read-only
// .git/modules. It runs repository code on the daemon, with the daemon's own Git and credentials, like
// Paseo's setup on a local workspace. That is only safe while the worktree holds nothing but committed
// content: once any sandbox process has run against it, setup never runs again automatically.
//
// The command comes only from the user's plugin settings, never from a backend or from committed files.

export type WorktreeSetupEntry = {
  repository: string;
  profiles?: readonly string[];
  command: readonly string[];
  timeoutSeconds: number;
};
export type SetupState = {
  state: "pending" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  message?: string;
  // A sandbox process has run against the worktree: its content is no longer only committed content.
  touched?: boolean;
};

// "github.com/org/repo" from https, ssh and scp-style Git URLs.
export function repositorySlug(url: string): string | undefined {
  const trimmed = url.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp) return `${scp[1]!.toLowerCase()}/${scp[2]}`;
  try {
    const parsed = new URL(trimmed);
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
    return `${parsed.hostname.toLowerCase()}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

// The configured setup for a repository and profile, matched on the source checkout's origin (from its
// Git config, which sandboxes can't write) or on the checkout path itself.
export async function setupFor(entries: readonly WorktreeSetupEntry[], { sourceCheckout, profile }:
  { sourceCheckout: string; profile: string }): Promise<WorktreeSetupEntry | undefined> {
  if (!entries.length) return undefined;
  const origin = await runSafeGit(sourceCheckout, ["config", "--get", "remote.origin.url"], { timeoutMs: 10_000 }).catch(() => "");
  const slug = origin ? repositorySlug(origin) : undefined;
  return entries.find((entry) => (entry.profiles === undefined || entry.profiles.includes(profile)) &&
    (isAbsolute(entry.repository) ? entry.repository === sourceCheckout
      : slug !== undefined && repositorySlug(`https://${entry.repository}`) === slug));
}

export function setupStateFile(workspaceId: string, home = homedir()) {
  return join(home, ".paseo-sandbox", "worktree-setup", `${createHash("sha256").update(workspaceId).digest("hex")}.json`);
}

export async function readSetupState(file: string): Promise<SetupState | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as SetupState; } catch { return undefined; }
}

async function writeSetupState(file: string, state: SetupState) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

export async function markTouched(file: string) {
  const current = await readSetupState(file);
  if (current && !current.touched) await writeSetupState(file, { ...current, touched: true });
}

export const forgetSetup = (file: string) => rm(file, { force: true });

// The last lines of the command's error output, with values that look like credentials masked.
export function errorTail(stderr: string, lines = 20) {
  return stderr.split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-lines)
    .map((line) => line.replace(/((?:token|password|passwd|secret|authorization|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1***")
      .replace(/(https?:\/\/)[^/@\s]+@/g, "$1***@"))
    .join("\n");
}

const running = new Map<string, Promise<SetupState>>();

// Runs the setup once for a workspace, or returns its recorded or in-flight result. A failure stays
// failed until `retry`; a workspace any sandbox process has touched is never set up automatically.
export function runWorktreeSetup(
  { workspaceId, worktree, sourceCheckout, entry, retry = false, home = homedir() }:
  { workspaceId: string; worktree: string; sourceCheckout: string; entry: WorktreeSetupEntry; retry?: boolean; home?: string },
): Promise<SetupState> {
  const file = setupStateFile(workspaceId, home);
  const inFlight = running.get(file);
  if (inFlight) return inFlight;
  const run = (async (): Promise<SetupState> => {
    const recorded = await readSetupState(file);
    if (recorded?.state === "done") return recorded;
    if (recorded?.state === "failed" && !retry) return recorded;
    if (recorded?.touched) {
      const state: SetupState = { ...recorded, state: "failed", finishedAt: new Date().toISOString(),
        message: "Workspace setup did not finish before a sandbox used this worktree, so it can't run again automatically. " +
          "Run it on the daemon yourself, or create a new workspace." };
      await writeSetupState(file, state);
      return state;
    }
    const startedAt = new Date().toISOString();
    await writeSetupState(file, { state: "pending", startedAt });
    const result = await new Promise<SetupState>((resolve) => {
      const [executable, ...args] = entry.command;
      const child = spawn(executable!, args, {
        cwd: worktree, detached: true, stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, PASEO_SOURCE_CHECKOUT_PATH: sourceCheckout, PASEO_WORKTREE_PATH: worktree },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-64 * 1024); });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
      }, entry.timeoutSeconds * 1000);
      const finish = (message?: string) => {
        clearTimeout(timer);
        resolve({ state: message === undefined ? "done" : "failed", startedAt, finishedAt: new Date().toISOString(),
          ...(message !== undefined && { message }) });
      };
      child.on("error", (error) => finish(`Workspace setup could not start ${executable}: ${error.message}`));
      child.on("close", (code, signal) => {
        if (code === 0 && !timedOut) return finish();
        const tail = errorTail(stderr);
        finish(`${timedOut ? `Workspace setup timed out after ${entry.timeoutSeconds} s` : `Workspace setup failed (${signal ?? `exit ${code}`})`}` +
          `${tail ? `:\n${tail}` : "."} Fix it, then retry from Kubernetes Sandbox → Workspaces.`);
      });
    });
    // A launch may have marked the worktree touched meanwhile; keep that.
    const latest = await readSetupState(file);
    const state = latest?.touched ? { ...result, touched: true } : result;
    await writeSetupState(file, state);
    return state;
  })();
  running.set(file, run);
  void run.finally(() => running.delete(file));
  return run;
}

// After a daemon restart, a workspace whose setup was in flight has no process any more: fail it closed.
export async function settleInterrupted(file: string) {
  const recorded = await readSetupState(file);
  if (recorded?.state === "pending" && !running.has(file)) {
    await writeSetupState(file, { ...recorded, state: "failed", finishedAt: new Date().toISOString(),
      message: "Workspace setup was interrupted (the daemon restarted). Retry it from Kubernetes Sandbox → Workspaces." });
  }
}
