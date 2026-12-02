import { spawn } from "node:child_process";

// Keeps the base refs of reserved checkouts current, so the checkout a workspace claims is
// already on the latest base and the claim-time update is usually a no-op.
//
// Only a remote-tracking base (refs/remotes/<remote>/<branch>) is fetched, with an explicit
// one-ref refspec, so nothing else in the repository changes: no local branch, no tag, no other
// remote ref, no FETCH_HEAD and no worktree. The daemon user's own Git configuration and
// credential helpers are used; nothing interactive can prompt. Failures back off and are never
// fatal; the reserved checkout is then moved by the planner's locked, parked refresh.


export type FetchTarget = { repo: string; ref: string };
type RunGit = (repo: string, args: string[], timeoutMs: number) => Promise<string>;

// Options given as configuration so that older Git, which ignores unknown keys, still fetches.
const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "fetch.recurseSubmodules=false",
  "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "credential.interactive=false"];

// Git runs in its own session, without a controlling terminal, so neither it nor ssh nor a
// credential helper can prompt on the daemon's terminal; a timeout ends the whole process group.
const runGit: RunGit = (repo, args, timeoutMs) => new Promise((resolve, reject) => {
  const child = spawn("git", ["-C", repo, ...quiet, ...args], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    // Never prompt, while keeping the user's own SSH and credential configuration.
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { if (stdout.length < 4 * 1024 * 1024) stdout += chunk; });
  child.stderr.on("data", (chunk) => { if (stderr.length < 64 * 1024) stderr += chunk; });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
  }, timeoutMs);
  child.on("error", (error) => { clearTimeout(timer); reject(error); });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (code === 0) return resolve(stdout.trim());
    // Keep Git's own reason: its fatal or error lines, else its first line.
    const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
    const reason = lines.filter((line) => /^(fatal|error):/.test(line)).join(" ") || lines[0];
    reject(new Error(timedOut ? `git ${args[0]} timed out after ${timeoutMs / 1000} s` : reason || `git ${args[0]} exited with ${code}`));
  });
});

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
  // `--no-write-fetch-head` needs Git 2.29; older Git rejects it, and then writes FETCH_HEAD.
  let noWriteFetchHead = true;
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
    if (!remote || remote.startsWith("-") || !branch || branch === "HEAD") return;
    await git(target.repo, ["check-ref-format", `refs/heads/${branch}`], timeoutMs);
    // A symbolic ref would let the fetch write through to whatever it points at, such as a local branch.
    if (await git(target.repo, ["symbolic-ref", "-q", target.ref], timeoutMs).then(() => true, () => false)) return;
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
      // `--refmap=` stops the remote's configured fetch mappings (or mirror setting) from also
      // updating other refs from the fetched branch.
      const fetch = () => git(target.repo, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--refmap=",
        ...(noWriteFetchHead ? ["--no-write-fetch-head"] : []), parts.remote, `+refs/heads/${parts.branch}:${target.ref}`], timeoutMs);
      await fetch().catch(async (error) => {
        if (!noWriteFetchHead || !/unknown option|no-write-fetch-head/i.test(String(error))) throw error;
        noWriteFetchHead = false;
        await fetch();
      });
      const after = await git(target.repo, ["rev-parse", "--verify", "--quiet", target.ref], timeoutMs).catch(() => "");
      if (entry.failures) log(`Kubernetes Sandbox can fetch ${target.ref} in ${target.repo} again.`);
      entry.failures = 0;
      entry.next = now() + jittered(intervalMs);
      if (after && after !== before) options.onMoved?.(target);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/\.lock'?: File exists/i.test(message)) {
        // Someone else is updating the ref right now; try again at the normal interval.
        entry.next = now() + jittered(intervalMs);
        return;
      }
      if (!entry.failures) {
        log(`Kubernetes Sandbox could not fetch ${target.ref} in ${target.repo}; prepared checkouts keep the last fetched base: ${message}`);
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
