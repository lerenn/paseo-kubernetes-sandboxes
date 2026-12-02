import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
