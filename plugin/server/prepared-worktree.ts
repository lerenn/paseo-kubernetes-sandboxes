import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { PluginWorktreeCreateInput } from "@getpaseo/plugin/server";

// Prepared checkouts for New workspace.
//
// Each reservation is a detached linked worktree at its final path, P = <worktrees>/<project hash>/<id>,
// the same layout Paseo uses for native worktrees. A warm pod can therefore mount P exactly before any
// workspace exists. While reserved, its Git admin directory is parked outside `<common>/worktrees`, so
// `git worktree list` (and Paseo's pre-creation snapshot) does not report it. The worktree manager
// claims it in place: it restores the admin directory, checks the checkout is untouched, creates the
// requested branch and returns P. Path, inode and index stay the same; Paseo then adopts the worktree
// and runs native setup. Any failed check falls back to Paseo's normal checkout.

const exec = promisify(execFile);
const id = /^[0-9a-f]{32}$/;
const parkDirectory = "paseo-sandbox-reserved";

export type PoolKey = { connectionId: string; profile: string };
export type Phase = "preparing" | "ready" | "claiming" | "claimed" | "retiring" | "retained";
export type Reservation = {
  id: string;
  projectId: string;
  repo: string;
  commonDir: string;
  ref: string;
  commit: string;
  path: string;
  pool: PoolKey | null;
  phase: Phase;
  created: number;
  claimedAt?: number;
  // Claimed by a workspace whose Execution is not this reservation's pool: its warm pod is not wanted.
  released?: boolean;
};

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    timeout: 10 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout.trim();
}

const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

// Paseo 0.18 places a project's worktrees under the first 8 base-36 digits of sha256(repository root).
export function projectHash(repoRoot: string) {
  const digest = createHash("sha256").update(repoRoot).digest();
  let value = 0n;
  for (let index = 0; index < 8; index++) value = (value << 8n) | BigInt(digest[index] ?? 0);
  return value.toString(36).padStart(13, "0").slice(0, 8);
}

// Same resolution as Paseo's base branch lookup, so prepare and claim agree on the ref.
export async function qualifyBaseRef(repo: string, requested: string) {
  const name = requested.trim();
  const exact = name.startsWith("refs/") ? name : name.startsWith("origin/") ? `refs/remotes/${name}` : undefined;
  for (const candidate of exact ? [exact] : [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
    if (!/^refs\/(?:heads|remotes)\//.test(candidate)) continue;
    try {
      await git(repo, "check-ref-format", candidate);
      await git(repo, "rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`);
      return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

const resolveCommit = (repo: string, ref: string) =>
  git(repo, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);

export function createReservationStore(worktreesBase: string) {
  const recordsDirectory = join(worktreesBase, ".sandbox-reservations");
  const reservations = new Map<string, Reservation>();
  const admin = (r: Reservation) => join(r.commonDir, "worktrees", r.id);
  const parked = (r: Reservation) => join(r.commonDir, parkDirectory, r.id);

  async function save(r: Reservation) {
    await mkdir(recordsDirectory, { recursive: true, mode: 0o700 });
    const file = join(recordsDirectory, `${r.id}.json`);
    await writeFile(file + ".tmp", JSON.stringify(r), { mode: 0o600 });
    await rename(file + ".tmp", file);
  }

  async function drop(r: Reservation) {
    reservations.delete(r.id);
    await unlink(join(recordsDirectory, `${r.id}.json`)).catch(() => undefined);
  }

  // The checkout still points at this reservation's admin directory and nothing else moved in.
  async function owned(r: Reservation) {
    if (await realpath(r.path).catch(() => undefined) !== r.path) return false;
    const pointer = await readFile(join(r.path, ".git"), "utf8").catch(() => "");
    return pointer.trim() === `gitdir: ${admin(r)}`;
  }

  async function untouched(r: Reservation) {
    return !await git(r.path, "symbolic-ref", "-q", "HEAD").catch(() => "") &&
      await git(r.path, "rev-parse", "HEAD") === r.commit &&
      await git(r.path, "status", "--porcelain", "--untracked-files=all", "--ignored") === "";
  }

  async function unpark(r: Reservation) {
    if (!await exists(parked(r))) return await exists(admin(r));
    await mkdir(join(r.commonDir, "worktrees"), { recursive: true });
    // rename(2) refuses to replace a non-empty directory, so another worktree's metadata is never overwritten.
    await rename(parked(r), admin(r));
    return true;
  }

  // Removes an unclaimed checkout only while it is still exactly what was prepared.
  async function retire(r: Reservation) {
    if (r.phase === "claimed") return drop(r);
    // One retirement at a time, and claims skip a reservation being retired.
    if (r.phase === "retiring") return;
    r.phase = "retiring";
    try {
      if (!await exists(r.path)) {
        await rm(parked(r), { recursive: true, force: true });
        // Remove only this reservation's own metadata, never a repository-wide prune.
        const pointer = await readFile(join(admin(r), "gitdir"), "utf8").catch(() => "");
        if (pointer.trim() === join(r.path, ".git")) await rm(admin(r), { recursive: true, force: true });
        return drop(r);
      }
      if (await owned(r) && await unpark(r) && await untouched(r)) {
        await git(r.repo, "worktree", "remove", r.path);
        return drop(r);
      }
    } catch {
      // Keep anything whose state is uncertain.
    }
    r.phase = "retained";
    await save(r).catch(() => undefined);
  }

  // Parked admin directories without a record (a crash before the record was saved, or a lost record):
  // restore and remove them only if their checkout is still in this store's layout and untouched.
  async function sweepOrphans(commonDir: string, repo: string) {
    const names = await readdir(join(commonDir, parkDirectory)).catch(() => [] as string[]);
    for (const name of names) {
      if (!id.test(name) || reservations.has(name)) continue;
      try {
        const pointer = (await readFile(join(commonDir, parkDirectory, name, "gitdir"), "utf8")).trim();
        const path = join(worktreesBase, projectHash(dirname(commonDir)), name);
        if (pointer !== join(path, ".git")) continue;
        const commit = await git(commonDir, "--git-dir", join(commonDir, parkDirectory, name), "rev-parse", "HEAD").catch(() => "");
        const orphan: Reservation = {
          id: name, projectId: "", repo, commonDir, ref: "", commit, path, pool: null, phase: "ready", created: 0,
        };
        reservations.set(name, orphan);
        await retire(orphan);
      } catch {
        // Leave anything unexpected in place.
      }
    }
  }

  return {
    list: () => [...reservations.values()].map((r) => ({ ...r })),

    async load() {
      const names = await readdir(recordsDirectory).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith(".json") || !id.test(name.slice(0, -5))) continue;
        try {
          const r = JSON.parse(await readFile(join(recordsDirectory, name), "utf8")) as Reservation;
          if (r.id !== name.slice(0, -5) || r.path !== join(worktreesBase, projectHash(dirname(r.commonDir)), r.id)) continue;
          reservations.set(r.id, r);
          if (r.phase === "preparing") await retire(r);
          // A claim interrupted after the branch was created belongs to its workspace.
          if (r.phase === "claiming") {
            const branch = await git(r.path, "symbolic-ref", "-q", "HEAD").catch(() => "");
            if (branch) {
              r.phase = "claimed";
              r.claimedAt = Date.now();
              await save(r);
            } else {
              await retire(r);
            }
          }
        } catch {
          // Leave unreadable records and their checkouts alone.
        }
      }
      for (const [commonDir, repo] of new Map([...reservations.values()].map((r) => [r.commonDir, r.repo]))) {
        await sweepOrphans(commonDir, repo);
      }
    },

    async prepare(projectId: string, repo: string, ref: string, pool: PoolKey | null) {
      if (await realpath(repo) !== repo || await git(repo, "rev-parse", "--show-toplevel") !== repo) return;
      const commonDir = await realpath(await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"));
      if (basename(commonDir) !== ".git") return;
      await sweepOrphans(commonDir, repo);
      const qualified = await qualifyBaseRef(repo, ref);
      if (!qualified) return;
      const commit = await resolveCommit(repo, qualified);
      const projectDirectory = join(worktreesBase, projectHash(dirname(commonDir)));
      await mkdir(projectDirectory, { recursive: true, mode: 0o700 });
      if (await realpath(projectDirectory) !== projectDirectory) return;
      const reservationId = randomBytes(16).toString("hex");
      const r: Reservation = {
        id: reservationId, projectId, repo, commonDir, ref: qualified, commit, pool,
        path: join(projectDirectory, reservationId), phase: "preparing", created: Date.now(),
      };
      reservations.set(r.id, r);
      try {
        await save(r);
        await git(repo, "worktree", "add", "--detach", "--quiet", r.path, commit);
        if (!await owned(r)) throw new Error("Git chose another admin directory.");
        await mkdir(join(commonDir, parkDirectory), { recursive: true, mode: 0o700 });
        await rename(admin(r), parked(r));
        r.phase = "ready";
        await save(r);
        return { ...r };
      } catch {
        await retire(r);
      }
    },

    // Worktree manager create: adopt a reserved checkout for this project and base in place.
    async claim(request: PluginWorktreeCreateInput, prefer?: PoolKey | null) {
      if (request.kind !== "branch-off" || request.untrusted || request.startPoint) return;
      // An invalid or existing branch is Paseo's to report; leave the reservations untouched.
      try {
        await git(request.sourceCheckout, "check-ref-format", "--branch", request.branch);
      } catch {
        return;
      }
      if (await git(request.sourceCheckout, "show-ref", "--verify", "--quiet", `refs/heads/${request.branch}`)
        .then(() => true, () => false)) return;
      const candidates = [...reservations.values()].filter((r) =>
        r.phase === "ready" && r.repo === request.sourceCheckout && r.ref === request.baseRef);
      const rank = (r: Reservation) => prefer === undefined ? 0 :
        JSON.stringify(r.pool) === JSON.stringify(prefer) ? 0 : r.pool === null ? 1 : 2;
      candidates.sort((a, b) => rank(a) - rank(b) || a.created - b.created);
      for (const r of candidates) {
        if (r.phase !== "ready") continue;
        r.phase = "claiming";
        let verified = false;
        try {
          await save(r);
          if (!await owned(r) || !await unpark(r) || !await untouched(r) ||
              await resolveCommit(r.repo, r.ref) !== r.commit) throw new Error("Reservation changed.");
          verified = true;
          await git(r.path, "switch", "--quiet", "--no-track", "-c", request.branch);
          r.phase = "claimed";
          r.claimedAt = Date.now();
          r.released = prefer !== undefined && JSON.stringify(prefer) !== JSON.stringify(r.pool);
          await save(r).catch(() => undefined);
          return { type: "created" as const, path: r.path };
        } catch {
          if (verified) {
            // The branch could not be created (for example a concurrent creation); keep the reservation.
            try {
              if (!await git(r.path, "symbolic-ref", "-q", "HEAD").catch(() => "") && await untouched(r)) {
                await rename(admin(r), parked(r));
                r.phase = "ready";
                await save(r).catch(() => undefined);
                return;
              }
            } catch {
              // Fall through to retirement, which keeps anything that changed.
            }
          }
          r.phase = "ready";
          await retire(r);
        }
      }
    },

    retire: async (reservationId: string) => {
      const r = reservations.get(reservationId);
      if (r && r.phase !== "preparing" && r.phase !== "claiming") await retire(r);
    },
  };
}

export type ReservationStore = ReturnType<typeof createReservationStore>;
