import { verifyModules } from "./module-verification.js";
import { runSafeGit } from "./safe-git.js";
import { discoverSubmodules, gitLayout, prepareGitProtection, type GitLayout } from "./git.js";
import { readFile, stat } from "node:fs/promises";
import { join, isAbsolute } from "node:path";

export type RepoInfo = {
  // Top-level folder of the workspace on the daemon host.
  root: string;
  // The main repository's .git directory when `root/.git` is a pointer file (a linked worktree).
  gitDir: string | null;
  // How its Git metadata is laid out, for the pod's read-only overmounts.
  git: GitLayout;
};

// Hardened like every daemon-side Git call: the workspace's repository is writable by sandboxes.
const git = (cwd: string, args: string[]) => runSafeGit(cwd, args, { timeoutMs: 10_000 });

// `gitdir: /repo/.git/worktrees/name` -> `/repo/.git`; null when the text is not such a pointer.
export function parseGitdirPointer(text: string): string | null {
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return null;
  const target = m[1];
  const at = target.lastIndexOf("/worktrees/");
  return isAbsolute(target) && at > 0 ? target.slice(0, at) : null;
}

export async function resolveRepo(cwd: string): Promise<RepoInfo> {
  let root = cwd;
  try {
    root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    /* not a git checkout: keep cwd */
  }
  let gitDir: string | null = null;
  try {
    const dotGit = join(root, ".git");
    if ((await stat(dotGit)).isFile()) {
      gitDir = parseGitdirPointer(await readFile(dotGit, "utf8"));
      if (!gitDir) throw new Error("The workspace's .git file has an unexpected format.");
    }
  } catch (e) {
    if (e instanceof Error && /unexpected format/.test(e.message)) throw e;
  }
  // Verified against the admin directory's back-pointer: a sandbox can rewrite the .git file.
  const layout = await gitLayout(root, gitDir);
  await prepareGitProtection({
    root, commonDir: layout.layout === "standalone" ? join(root, ".git") : gitDir ?? "", layout: layout.layout,
    ...(layout.layout === "linked" && { admin: layout.admin }),
  });
  // Submodule repositories whose worktrees the daemon set up for this workspace: each gets the same checks.
  if (layout.layout === "linked" && gitDir) {
    const submodules = await discoverSubmodules(root, gitDir);
    await verifyModules(submodules, { parallel: true }, async ({ module, admin, checkout }) => {
      await prepareGitProtection({ root: checkout, commonDir: join(gitDir, "modules", module), layout: "linked", admin });
    });
    if (submodules.length) {
      return { root, gitDir, git: { ...layout, submodules: submodules.map(({ module, admin }) => ({ module, admin })) } };
    }
  }
  return { root, gitDir, git: layout };
}
