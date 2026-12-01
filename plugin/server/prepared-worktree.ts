import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { PluginWorktreeCreateInput } from "@getpaseo/plugin/server";

const exec = promisify(execFile);
const leaseMs = 5 * 60_000;
const maxSlots = 4;
const branchRef = /^refs\/(?:heads|remotes)\//;

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    timeout: 20_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

type Slot = {
  repo: string;
  ref: string;
  path: string;
  commit: string;
  expires: number;
  phase: "preparing" | "ready" | "claimed" | "retired" | "cleaning";
};

function resolveCommit(repo: string, ref: string) {
  return git(repo, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
}

// Only remove the generated path while it is still a clean detached checkout.
async function retire(slot: Pick<Slot, "path" | "repo" | "commit">) {
  if (!slot.path) return true;
  const path = await lstat(slot.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!path) return true;
  if (!path.isDirectory() || await realpath(slot.path) !== slot.path) return false;
  if (await git(slot.path, "symbolic-ref", "-q", "HEAD").catch(() => "") ||
      await git(slot.path, "rev-parse", "HEAD") !== slot.commit ||
      await git(slot.path, "status", "--porcelain", "--untracked-files=all", "--ignored") !== "") return false;
  await git(slot.repo, "worktree", "remove", slot.path);
  return true;
}

export function createPreparedWorktreePool(root: string) {
  const slots = new Map<string, Slot>();
  let stopped = false;

  async function discard(key: string, slot: Slot) {
    slot.phase = "cleaning";
    try {
      if (await retire(slot)) {
        if (slot.path) await unlink(slot.path + ".json").catch(() => undefined);
        if (slots.get(key) === slot) slots.delete(key);
        return;
      }
    } catch {
      // Preserve entries with uncertain state or local files.
    }
    slot.phase = "retired";
  }

  async function sweepAbandoned() {
    if (await realpath(root).catch(() => undefined) !== root) return;
    const names = await readdir(root).catch(() => []);
    for (const name of names) {
      if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
      const path = join(root, name.slice(0, -5));
      if ([...slots.values()].some((slot) => slot.path === path)) continue;
      try {
        const record = JSON.parse(await readFile(path + ".json", "utf8"));
        if (!isAbsolute(record.repo) || !/^[0-9a-f]{40,64}$/.test(record.commit) ||
            !Number.isFinite(record.expires) || record.expires > Date.now()) continue;
        if (await retire({ ...record, path })) await unlink(path + ".json");
      } catch {
        // Keep unknown files and worktrees.
      }
    }
  }

  const timer = setInterval(() => {
    for (const [key, slot] of slots) {
      if (slot.expires <= Date.now() && (slot.phase === "ready" || slot.phase === "retired")) {
        void discard(key, slot);
      }
    }
    void sweepAbandoned();
  }, 30_000);
  timer.unref();
  void sweepAbandoned();

  return {
    prepare(projectId: string, repo: string, ref: string) {
      if (stopped || !branchRef.test(ref)) return;
      const key = JSON.stringify([projectId, ref]);
      const previous = slots.get(key);
      if (previous) return;
      if (slots.size >= maxSlots) return;
      const slot: Slot = { repo, ref, path: "", commit: "", expires: Date.now() + leaseMs, phase: "preparing" };
      slots.set(key, slot);
      void (async () => {
        if (await realpath(repo) !== repo || await git(repo, "rev-parse", "--show-toplevel") !== repo) return;
        await git(repo, "check-ref-format", ref);
        slot.commit = await resolveCommit(repo, ref);
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (await realpath(root) !== root) return;
        if ((await readdir(root)).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)).length >= maxSlots) return;
        slot.path = join(root, randomUUID());
        await writeFile(slot.path + ".json", JSON.stringify({
          repo, commit: slot.commit, expires: slot.expires,
        }), { flag: "wx", mode: 0o600 });
        await git(repo, "worktree", "add", "--detach", "--quiet", slot.path, slot.commit);
        if (!stopped) {
          slot.phase = "ready";
          return;
        }
      })().catch(() => undefined).finally(() => {
        if (slot.phase === "preparing") void discard(key, slot);
      });
    },

    async claim(request: PluginWorktreeCreateInput) {
      if (stopped || request.kind !== "branch-off" || request.untrusted || request.startPoint) return;
      const entry = [...slots].find(([, slot]) => slot.phase === "ready" &&
        slot.expires > Date.now() && slot.repo === request.sourceCheckout && slot.ref === request.baseRef);
      if (!entry) return;
      const [key, slot] = entry;
      slot.phase = "claimed";
      let moved = false;
      try {
        if (!isAbsolute(request.path) || await realpath(slot.path) !== slot.path ||
            await git(slot.path, "symbolic-ref", "-q", "HEAD").catch(() => "") ||
            await resolveCommit(slot.repo, slot.ref) !== slot.commit ||
            await git(slot.path, "rev-parse", "HEAD") !== slot.commit ||
            await git(slot.path, "status", "--porcelain", "--untracked-files=all", "--ignored") !== "") return;
        await mkdir(dirname(request.path), { recursive: true });
        await git(slot.repo, "worktree", "move", slot.path, request.path);
        moved = true;
        await git(request.path, "switch", "--quiet", "--no-track", "-c", request.branch);
        return { type: "created" as const, path: request.path };
      } catch (error) {
        if (moved) {
          // Restore the private checkout before falling back to native Git creation.
          await git(slot.repo, "worktree", "move", request.path, slot.path).catch(() => { throw error; });
          moved = false;
        }
      } finally {
        if (moved) {
          slots.delete(key);
          await unlink(slot.path + ".json").catch(() => undefined);
        } else if (slots.get(key) === slot) {
          void discard(key, slot);
        }
      }
    },

    stop() {
      stopped = true;
      clearInterval(timer);
      for (const [key, slot] of slots) {
        if (slot.phase === "ready" || slot.phase === "retired") void discard(key, slot);
      }
    },
  };
}
