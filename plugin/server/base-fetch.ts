import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Keeps the base refs of reserved checkouts current, so the checkout a workspace claims is
// already on the latest base and the claim-time update is usually a no-op.
//
// Only a remote-tracking base (refs/remotes/<remote>/<branch>) is fetched, with an explicit
// one-ref refspec, so nothing else in the repository changes: no local branch, no tag, no other
// remote ref, no FETCH_HEAD and no worktree. The daemon user's own Git configuration and
// credential helpers are used; nothing interactive can prompt. Failures back off and are never
// fatal; the reserved checkout is then moved by the planner's locked, parked refresh.

const exec = promisify(execFile);

export type FetchTarget = { repo: string; ref: string };
type RunGit = (repo: string, args: string[], timeoutMs: number) => Promise<string>;

const runGit: RunGit = async (repo, args, timeoutMs) => {
  const { stdout } = await exec("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "fetch.recurseSubmodules=false", ...args], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" },
  });
  return stdout.trim();
};

export function createBaseFetcher(options: {
  intervalMs?: number;
  jitterMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
  now?: () => number;
  random?: () => number;
  git?: RunGit;
  log?: (message: string) => void;
  onMoved?: (target: FetchTarget) => void;
} = {}) {
  const intervalMs = options.intervalMs ?? 3 * 60_000;
  const jitterMs = options.jitterMs ?? 60_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30 * 60_000;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const git = options.git ?? runGit;
  const log = options.log ?? ((message) => console.error(message));
  const state = new Map<string, { next: number; failures: number }>();
  const repos = new Map<string, Promise<unknown>>();
  let stopped = false;

  const key = ({ repo, ref }: FetchTarget) => JSON.stringify([repo, ref]);
  const jittered = (base: number) => base + (random() * 2 - 1) * jitterMs;

  // The remote and branch of a remote-tracking ref, using the repository's configured remotes.
  async function split(target: FetchTarget) {
    if (!target.ref.startsWith("refs/remotes/")) return;
    const remotes = (await git(target.repo, ["remote"], timeoutMs)).split("\n").filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const rest = target.ref.slice("refs/remotes/".length);
    const remote = remotes.find((name) => rest.startsWith(name + "/"));
    const branch = remote && rest.slice(remote.length + 1);
    if (!remote || !branch || branch === "HEAD") return;
    await git(target.repo, ["check-ref-format", `refs/heads/${branch}`], timeoutMs);
    return { remote, branch };
  }

  async function fetchOne(target: FetchTarget) {
    const entry = state.get(key(target)) ?? { next: 0, failures: 0 };
    state.set(key(target), entry);
    try {
      const parts = await split(target);
      if (!parts) {
        // Not a remote-tracking base: never fetched.
        entry.next = Number.POSITIVE_INFINITY;
        return;
      }
      const before = await git(target.repo, ["rev-parse", "--verify", "--quiet", target.ref], timeoutMs).catch(() => "");
      await git(target.repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
        "--no-auto-maintenance", parts.remote, `+refs/heads/${parts.branch}:${target.ref}`], timeoutMs);
      const after = await git(target.repo, ["rev-parse", "--verify", "--quiet", target.ref], timeoutMs).catch(() => "");
      if (entry.failures) log(`Kubernetes Sandbox can fetch ${target.ref} in ${target.repo} again.`);
      entry.failures = 0;
      entry.next = now() + jittered(intervalMs);
      if (after && after !== before) options.onMoved?.(target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/cannot lock ref|unable to update local ref|\.lock': File exists/i.test(message)) {
        // Someone else is updating the ref right now; try again at the normal interval.
        entry.next = now() + jittered(intervalMs);
        return;
      }
      if (!entry.failures) {
        log(`Kubernetes Sandbox could not fetch ${target.ref} in ${target.repo}; prepared checkouts keep the last fetched base. ${message.split("\n")[0]}`);
      }
      entry.failures++;
      entry.next = now() + Math.min(maxBackoffMs, intervalMs * 2 ** entry.failures);
    }
  }

  return {
    // Starts the fetches that are due for the given targets; at most one at a time per repository.
    tick(targets: readonly FetchTarget[]) {
      if (stopped) return Promise.resolve();
      const wanted = new Map(targets.map((target) => [key(target), target]));
      for (const id of state.keys()) if (!wanted.has(id)) state.delete(id);
      const started: Promise<unknown>[] = [];
      for (const target of wanted.values()) {
        const entry = state.get(key(target));
        if (entry && entry.next > now()) continue;
        if (!entry) state.set(key(target), { next: now(), failures: 0 });
        state.get(key(target))!.next = Number.POSITIVE_INFINITY; // running
        const previous = repos.get(target.repo) ?? Promise.resolve();
        const current = previous.then(() => stopped ? undefined : fetchOne(target));
        repos.set(target.repo, current);
        void current.finally(() => { if (repos.get(target.repo) === current) repos.delete(target.repo); });
        started.push(current);
      }
      return Promise.all(started).then(() => undefined);
    },
    status: (target: FetchTarget) => ({ ...state.get(key(target)) }),
    stop() {
      stopped = true;
    },
  };
}

export type BaseFetcher = ReturnType<typeof createBaseFetcher>;
