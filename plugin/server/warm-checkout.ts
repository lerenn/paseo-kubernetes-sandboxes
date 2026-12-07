import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSubmodules, prepareGitProtection, type Submodule } from "./git.js";
import type { Reservation } from "./prepared-worktree.js";
import { runSafeGit } from "./safe-git.js";
import { verifyCheckout, type VerifyResult } from "./verify-checkout.js";
import type { WorktreeSetupEntry } from "./worktree-setup.js";

export async function warmSetupKey(entry: WorktreeSetupEntry, r: Reservation, origin: string) {
  const argv = entry.command;
  const wrapper = join(r.repo, ".paseo", "setup-worktree.sh");
  const direct = argv.length === 3 && (argv[0] === "asdev" || (argv[0]?.startsWith("/") && argv[0].endsWith("/asdev"))) &&
    argv[1] === "worktree" && argv[2] === "adopt";
  // The Lab's existing, locally configured Anyshift wrapper selects asdev only on origin/main.
  // Read its bytes to invalidate the reservation if it changes. Never execute it from the pool.
  const anyshift = /(?:^|[/:])anyshift-io\/anyshift-monorepo(?:\.git)?$/.test(origin);
  const wrapped = anyshift && argv.length === 2 && argv[0] === "bash" && argv[1] === wrapper;
  if (!direct && !wrapped) return;
  if (await git(r.repo, "rev-parse", "--verify", "refs/remotes/origin/main").catch(() => "") !== r.commit) return;
  const hash = createHash("sha256").update(JSON.stringify([entry, origin]));
  if (wrapped) {
    const file = await lstat(wrapper);
    if (!file.isFile() || file.size > 256 * 1024 || await realpath(wrapper) !== wrapper) return;
    hash.update(await readFile(wrapper));
  }
  return hash.digest("hex");
}

export type PreparedSubmodule = Submodule & { checkout: string; commit: string };
const git = (cwd: string, ...args: string[]) => runSafeGit(cwd, args, { timeoutMs: 30_000 });
const modulePath = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

function commonDirectory(r: Reservation, module: string) {
  return join(r.commonDir, "modules", module);
}

// asdev adoption also resets branches and assigns a stack identity from the final branch name.
// Warm preparation performs only its linked-submodule checkout step, against verified gitlinks
// and existing local module repositories. The configured command still runs once after claim.
export async function prepareSubmodules(r: Reservation, gitlinks: VerifyResult["gitlinks"], prepared: PreparedSubmodule[]) {
  async function populate(root: string, prefix: string, expected: VerifyResult["gitlinks"], depth: number) {
    if (!expected.length) return;
    if (depth > 8 || prepared.length + expected.length > 128) throw new Error("Too many submodule checkouts.");
    const entries = await git(tmpdir(), "config", "--no-includes", "--null", "--file", join(root, ".gitmodules"),
      "--get-regexp", "^submodule\\..*\\.path$");
    const configured = entries.split("\0").filter(Boolean).map((record) => {
      const match = /^submodule\.(.+)\.path\n(.+)$/.exec(record);
      return { name: match?.[1], path: match?.[2] };
    });
    for (const { path, commit } of expected) {
      const matching = configured.filter((entry) => entry.path === path);
      const name = matching.length === 1 ? matching[0]?.name : undefined;
      if (!name || !modulePath.test(name) || !modulePath.test(path)) throw new Error("Ambiguous or unsupported submodule path.");
      const module = prefix + name;
      const checkout = join(root, path);
      const commonDir = commonDirectory(r, module);
      if (prepared.length >= 128 || prepared.some((entry) => entry.module === module) || await realpath(checkout) !== checkout ||
          await realpath(commonDir) !== commonDir) throw new Error("Unexpected submodule location.");
      await prepareGitProtection({ root: checkout, commonDir, layout: "linked" });
      await git(commonDir, "--git-dir", commonDir, "worktree", "add", "--detach", "--quiet", checkout, commit);
      const pointer = (await readFile(join(checkout, ".git"), "utf8")).trim();
      const admin = pointer.slice(`gitdir: ${commonDir}/worktrees/`.length);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(admin) || pointer !== `gitdir: ${commonDir}/worktrees/${admin}`) {
        throw new Error("Unexpected submodule worktree metadata.");
      }
      prepared.push({ module, admin, checkout, commit });
      await prepareGitProtection({ root: checkout, commonDir, layout: "linked", admin });
      const verified = await verifyCheckout({ worktree: checkout, commit });
      await populate(checkout, module + "/modules/", verified.gitlinks, depth + 1);
    }
  }
  await populate(r.path, "", gitlinks, 0);
  await checkPreparedSubmodules(r, prepared);
}

export async function checkPreparedSubmodules(r: Reservation, prepared: PreparedSubmodule[], checkWorktree = true) {
  const discovered = await discoverSubmodules(r.path, r.commonDir);
  if (discovered.length !== prepared.length) throw new Error("The prepared submodule mounts changed.");
  for (const { module, admin, checkout, commit } of prepared) {
    const mounted = discovered.some((entry) => entry.module === module && entry.admin === admin && entry.checkout === checkout);
    if (!mounted) throw new Error("A prepared submodule mount changed.");
    if (!checkWorktree) continue;
    if (await git(checkout, "symbolic-ref", "-q", "HEAD").catch(() => "") ||
        await git(checkout, "rev-parse", "HEAD") !== commit ||
        await git(checkout, "diff", "--cached", "--name-only", "--ignore-submodules=none") ||
        await git(checkout, "status", "--porcelain", "--untracked-files=all", "--ignored", "--ignore-submodules=all")) {
      throw new Error("A prepared submodule changed.");
    }
  }
}

export async function removePreparedSubmodules(r: Reservation, modules: PreparedSubmodule[]) {
  for (const sub of [...modules].reverse()) {
    const commonDir = commonDirectory(r, sub.module);
    // Git refuses normal removal when the index contains gitlinks, even after nested worktrees
    // are removed. The caller has checked ownership, detached HEAD and every checkout's status.
    await git(commonDir, "--git-dir", commonDir, "worktree", "remove", "--force", sub.checkout);
  }
}
