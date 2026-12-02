import { lstat, mkdir, readFile, readdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { runSafeGit } from "./safe-git.js";

// The Git layout a launch reports, so the pod mounts the Git paths that would run code as the daemon
// read-only (controller/pod.mjs protectedGitPaths), and the checks a launch makes first. Every Git
// command here runs through runSafeGit.

export type GitLayout =
  | { layout: "none" }
  | { layout: "standalone" }
  | { layout: "linked"; admin: string };

// A linked worktree's admin directory, verified: its .git file must point directly under
// <commonDir>/worktrees, and that directory's gitdir and commondir files must point back at the checkout
// and the common directory. A sandbox can rewrite all three, so a redirection is refused, never followed.
export async function linkedWorktree(workTree: string, commonDir: string) {
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(join(workTree, ".git"), "utf8"))?.[1];
  if (!pointer || !isAbsolute(pointer)) return undefined;
  const name = basename(pointer);
  const gitDir = join(commonDir, "worktrees", name);
  if (pointer !== gitDir || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) return undefined;
  const back = (await readFile(join(gitDir, "gitdir"), "utf8").catch(() => "")).trim();
  if (back !== join(workTree, ".git")) return undefined;
  const common = (await readFile(join(gitDir, "commondir"), "utf8").catch(() => "")).trim();
  if (common && await realpath(isAbsolute(common) ? common : join(gitDir, common)).catch(() => "") !== await realpath(commonDir)) {
    return undefined;
  }
  return { gitDir, name };
}

// How a workspace's Git metadata is laid out.
export async function gitLayout(root: string, commonDir: string | null): Promise<GitLayout> {
  const entry = await stat(join(root, ".git")).catch(() => undefined);
  if (!entry) return { layout: "none" };
  if (entry.isDirectory()) return { layout: "standalone" };
  if (!commonDir) throw new Error("The workspace's .git file has an unexpected format.");
  const linked = await linkedWorktree(root, commonDir);
  if (!linked) {
    throw new Error("The workspace's .git file or its worktree metadata does not point back at this checkout. " +
      "Run `git worktree repair` on the daemon before launching a sandbox.");
  }
  return { layout: "linked", admin: linked.name };
}

// Directories the pod mounts read-only over the common Git directory. paseo-sandbox-reserved holds the
// parked admin directories of prepared checkouts (prepared-worktree.ts).
export const protectedGitDirectories = ["hooks", "info", "modules", "worktrees", "paseo-sandbox-reserved"] as const;

const inside = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

// Before a launch. Refuses what would still let a sandbox run code as the daemon, warns about what only
// Paseo's own (not yet hardened) Git could run, and creates the protected directories as the daemon
// user, so the kubelet never creates them as root.
// - extensions.worktreeConfig makes the sandbox's own config.worktree a writable config source: refused.
// - A protected path that is a symlink: the pod's read-only mount follows it, but the daemon keeps
//   following it to wherever it points, possibly somewhere a sandbox writes: refused. Likewise a hook
//   that links outside the hooks directory.
// - A core.hooksPath inside the checkout (relative, as husky's .husky, or absolute below the workspace):
//   the plugin's Git never runs hooks, and the sandbox keeps using them in the pod, but Paseo's own Git
//   would run them, so it is reported, not refused (see docs/git-hardening-proposal.md).
export async function prepareGitProtection(
  { root, commonDir, layout, admin, warn = console.error }:
  { root: string; commonDir: string; layout: GitLayout["layout"]; admin?: string; warn?: (message: string) => void },
) {
  if (layout === "none") return;
  // The repository's own config file and what it includes, not the hardened command line's pins.
  const config = (key: string, type?: string) =>
    runSafeGit(tmpdir(), ["config", "--file", join(commonDir, "config"), "--includes", ...(type ? [type] : []), "--get", key],
      { timeoutMs: 10_000 }).catch(() => "");
  if (await config("extensions.worktreeConfig", "--bool") === "true") {
    throw new Error("This repository sets extensions.worktreeConfig, which lets a sandbox write Git config the daemon " +
      "would run. Unset it (git config --unset extensions.worktreeConfig) to launch sandboxes.");
  }
  const hooksPath = await config("core.hooksPath");
  if (hooksPath && !hooksPath.startsWith("~") && (!isAbsolute(hooksPath) || inside(root, hooksPath))) {
    warn(`Kubernetes Sandbox: ${root} uses core.hooksPath "${hooksPath}", inside the checkout a sandbox can write. ` +
      "The plugin's Git never runs these hooks; Paseo's own Git still may, so review them before working in this " +
      "workspace on the daemon.");
  }
  const directories = layout === "linked" ? protectedGitDirectories : protectedGitDirectories.filter((name) => name !== "paseo-sandbox-reserved");
  for (const name of directories) await mkdir(join(commonDir, name), { recursive: true, mode: 0o700 });
  const expect = async (path: string, kind: "file" | "directory") => {
    const entry = await lstat(path).catch(() => undefined);
    if (!entry || entry.isSymbolicLink() || (kind === "file" ? !entry.isFile() : !entry.isDirectory())) {
      throw new Error(`${path} must be a real ${kind}, not a symlink, before a sandbox can use this repository. ` +
        "Check it for tampering, then restore it on the daemon.");
    }
  };
  await expect(join(commonDir, "config"), "file");
  for (const name of directories) await expect(join(commonDir, name), "directory");
  const hooks = await realpath(join(commonDir, "hooks"));
  for (const hook of await readdir(hooks)) {
    const path = join(hooks, hook);
    if ((await lstat(path)).isSymbolicLink() && dirname(await realpath(path).catch(() => "")) !== hooks) {
      throw new Error(`The hook ${path} links outside the hooks directory, where a sandbox may write it. ` +
        "Copy the hook into .git/hooks to launch sandboxes.");
    }
  }
  if (layout === "linked" && admin) {
    await expect(join(root, ".git"), "file");
    await expect(join(commonDir, "worktrees", admin), "directory");
    for (const file of ["commondir", "gitdir"]) await expect(join(commonDir, "worktrees", admin, file), "file");
  }
}
