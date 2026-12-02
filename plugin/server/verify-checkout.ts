import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runSafeGit } from "./safe-git.js";

// Before daemon-side setup runs repository code in a new worktree, prove that the worktree holds exactly
// the content of `commit`: sandboxes of the same repository can write its objects, so an object's ID
// doesn't prove its content when Git reads it back (it doesn't re-hash on read). Every object of the
// commit (the commit, its trees and blobs, not its history) is re-hashed here, and the checkout compared
// with that tree. Replace refs are ignored by runSafeGit.

export type VerifyResult = { objects: number; bytes: number; ms: number };

// Parses `git cat-file --batch` output incrementally and checks each object's ID against its content.
function batchVerifier(algorithm: "sha1" | "sha256") {
  let buffer: Buffer = Buffer.alloc(0);
  let current: { oid: string; type: string; size: number; hash: ReturnType<typeof createHash>; left: number } | undefined;
  let objects = 0;
  let bytes = 0;
  const failures: string[] = [];
  function feed(chunk: Buffer) {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    for (;;) {
      if (!current) {
        const end = buffer.indexOf(0x0a);
        if (end < 0) return;
        const header = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 1);
        const [oid, type, size] = header.split(" ");
        if (type === "missing" || !oid || !type || size === undefined || !/^\d+$/.test(size)) {
          failures.push(`${oid ?? header}: ${type === "missing" ? "missing" : "unreadable"}`);
          continue;
        }
        const hash = createHash(algorithm).update(`${type} ${size}\0`, "latin1");
        current = { oid, type, size: Number(size), hash, left: Number(size) };
      }
      // Content, then a newline.
      if (current.left > 0) {
        const take = Math.min(current.left, buffer.length);
        current.hash.update(buffer.subarray(0, take));
        buffer = buffer.subarray(take);
        current.left -= take;
        if (current.left > 0) return;
      }
      if (buffer.length < 1) return;
      buffer = buffer.subarray(1);
      if (current.hash.digest("hex") !== current.oid) failures.push(`${current.oid}: content doesn't match its ID`);
      objects++;
      bytes += current.size;
      current = undefined;
    }
  }
  return { feed, done: () => ({ objects, bytes, failures, incomplete: current !== undefined || buffer.length > 0 }) };
}

export async function verifyCheckout({ worktree, commit, timeoutMs = 10 * 60_000 }:
  { worktree: string; commit: string; timeoutMs?: number }): Promise<VerifyResult> {
  const started = Date.now();
  const git = (args: string[], options: Parameters<typeof runSafeGit>[2] = {}) => runSafeGit(worktree, args, { timeoutMs, ...options });
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`${commit} is not a full commit ID.`);
  const format = await git(["rev-parse", "--show-object-format"]);
  if (format !== "sha1" && format !== "sha256") throw new Error(`Unsupported object format ${format}.`);
  // The commit and every tree and blob it holds. Gitlinks (submodule commits) live in other repositories.
  const list = await git(["rev-list", "--objects", "--no-walk", commit], { maxBuffer: 1024 * 1024 * 1024 });
  const ids = list.split("\n").filter(Boolean).map((line) => line.slice(0, line.indexOf(" ") < 0 ? undefined : line.indexOf(" ")));
  const verifier = batchVerifier(format);
  await git(["cat-file", "--batch"], { input: ids.join("\n") + "\n", onData: (chunk) => verifier.feed(chunk) });
  const { objects, bytes, failures, incomplete } = verifier.done();
  if (failures.length || incomplete || objects !== ids.length) {
    throw new Error(`The objects of ${commit} don't match their IDs (${failures.slice(0, 3).join("; ") || "incomplete read"}). ` +
      "A sandbox may have tampered with the repository's objects; setup did not run.");
  }
  // The checkout: HEAD is the commit, and the files are its tree, compared through a scratch index
  // (the worktree's own index could say anything). No other files.
  const head = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head !== commit) throw new Error(`The worktree is at ${head}, not at the verified base ${commit}; setup did not run.`);
  const scratch = await mkdtemp(join(tmpdir(), "paseo-verify-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    await git(["read-tree", commit], { env });
    await git(["update-index", "-q", "--really-refresh"], { env }).catch(() => undefined);
    // Submodule checkouts are other repositories (setup creates them); untracked files include ignored ones.
    const changed = await git(["diff-files", "--name-only", "--ignore-submodules=all"], { env, maxBuffer: 1024 * 1024 });
    const extra = await git(["ls-files", "--others"], { env, maxBuffer: 1024 * 1024 });
    if (changed || extra) {
      const files = [...changed.split("\n"), ...extra.split("\n")].filter(Boolean);
      throw new Error(`The worktree differs from ${commit} (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}); setup did not run.`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return { objects, bytes, ms: Date.now() - started };
}

// The worktree's base must be a commit its origin publishes: refs and objects in the shared repository
// are writable by sandboxes, the remote isn't. The commit is fetched by ID into a throwaway repository,
// without trees or blobs (one small object), with the daemon's credentials; a remote that doesn't have
// it, or doesn't let it be fetched, fails. Its content is then proven by verifyCheckout's re-hashing.
export async function pinToOrigin({ sourceCheckout, commit, timeoutMs = 120_000, allowProtocols }:
  { sourceCheckout: string; commit: string; timeoutMs?: number; allowProtocols?: readonly string[] }) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`${commit} is not a full commit ID.`);
  const origin = await runSafeGit(sourceCheckout, ["config", "--get", "remote.origin.url"], { timeoutMs: 10_000 }).catch(() => "");
  if (!origin) throw new Error(`${sourceCheckout} has no origin remote, so the workspace's base can't be verified; setup did not run.`);
  const scratch = await mkdtemp(join(tmpdir(), "paseo-pin-"));
  try {
    await runSafeGit(scratch, ["init", "-q"], { timeoutMs: 10_000 });
    // A named remote, so the filtered fetch makes the scratch repository a partial clone of it.
    await runSafeGit(scratch, ["remote", "add", "origin", origin], { timeoutMs: 10_000 });
    await runSafeGit(scratch, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--depth=1", "--filter=tree:0", "origin", commit],
      { timeoutMs, ...(allowProtocols && { allowProtocols }) });
    await runSafeGit(scratch, ["cat-file", "-e", `${commit}^{commit}`], { timeoutMs: 10_000 });
  } catch (error) {
    throw new Error(`The workspace's base ${commit} could not be fetched from origin (${error instanceof Error ? error.message : "unknown error"}). ` +
      "Either it isn't published there, or origin is unreachable; setup only runs on published commits. Retry once origin is reachable.");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Stronger than pinToOrigin: anyone who can push (a sandbox holding a push-capable key, or a fork on
// GitHub) can make a commit fetchable from origin. Here the base must be in the history of one of
// `branches` on origin (default: origin's default branch), whose protection is then the trust anchor.
// The history comes from a daemon-private, commit-only mirror (no trees or blobs), fetched only from
// origin and never mounted in sandboxes; "*" in `branches` accepts any commit origin serves.
const mirrorLocks = new Map<string, Promise<unknown>>();
export async function verifyBaseOnOrigin({ sourceCheckout, commit, branches, home = homedir(), timeoutMs = 300_000, allowProtocols }:
  { sourceCheckout: string; commit: string; branches?: readonly string[]; home?: string; timeoutMs?: number; allowProtocols?: readonly string[] }) {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`${commit} is not a full commit ID.`);
  if (branches?.includes("*")) return pinToOrigin({ sourceCheckout, commit, timeoutMs, ...(allowProtocols && { allowProtocols }) });
  const origin = await runSafeGit(sourceCheckout, ["config", "--get", "remote.origin.url"], { timeoutMs: 10_000 }).catch(() => "");
  if (!origin) throw new Error(`${sourceCheckout} has no origin remote, so the workspace's base can't be verified; setup did not run.`);
  const mirror = join(home, ".paseo-sandbox", "verified", createHash("sha256").update(origin).digest("hex"));
  const options = { timeoutMs, ...(allowProtocols && { allowProtocols }) };
  const previous = mirrorLocks.get(mirror) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    await mkdir(mirror, { recursive: true, mode: 0o700 });
    if (!await runSafeGit(mirror, ["rev-parse", "--git-dir"], { timeoutMs: 10_000 }).then(() => true, () => false) ||
        await runSafeGit(mirror, ["config", "--get", "remote.origin.url"], { timeoutMs: 10_000 }).catch(() => "") !== origin) {
      await rm(mirror, { recursive: true, force: true });
      await mkdir(mirror, { recursive: true, mode: 0o700 });
      await runSafeGit(mirror, ["init", "-q"], { timeoutMs: 10_000 });
      await runSafeGit(mirror, ["remote", "add", "origin", origin], { timeoutMs: 10_000 });
    }
    let names = branches ?? [];
    if (!names.length) {
      const symref = await runSafeGit(mirror, ["ls-remote", "--symref", "origin", "HEAD"], options).catch((error: unknown) => {
        throw new Error(`origin's default branch could not be read (${error instanceof Error ? error.message : "unknown error"}); setup did not run.`);
      });
      const match = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(symref);
      if (!match) throw new Error("origin doesn't name a default branch; list the trusted branches in the setup's baseBranches.");
      names = [match[1]!];
    }
    for (const name of names) {
      if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) {
        throw new Error(`${name} is not a branch name.`);
      }
    }
    try {
      await runSafeGit(mirror, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--filter=tree:0", "origin",
        ...names.map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`)], options);
    } catch (error) {
      throw new Error(`origin's ${names.join(", ")} could not be fetched (${error instanceof Error ? error.message : "unknown error"}); ` +
        "setup did not run. Retry once origin is reachable.");
    }
    for (const name of names) {
      const onBranch = await runSafeGit(mirror, ["merge-base", "--is-ancestor", commit, `refs/remotes/origin/${name}`], { timeoutMs: 60_000 })
        .then(() => true, () => false);
      if (onBranch) return name;
    }
    throw new Error(`The workspace's base ${commit} isn't in the history of origin's ${names.join(", ")}, so setup did not run ` +
      "(a sandbox can push other commits). Base the workspace on that branch, or add its branch to the setup's base branches.");
  });
  mirrorLocks.set(mirror, run);
  try { return await run; } finally { if (mirrorLocks.get(mirror) === run) mirrorLocks.delete(mirror); }
}
