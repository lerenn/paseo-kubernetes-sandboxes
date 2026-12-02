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

// The Git directory is mounted read-only in sandboxes, with objects, refs and logs mounted read-write
// over it and worktrees/ hidden behind a pod-local directory (controller/pod.mjs). These must exist
// before a launch: the kubelet would otherwise create them as root, which the daemon couldn't write later.
export const writableGitDirectories = ["objects", "refs", "logs"] as const;
const parkDirectory = "paseo-sandbox-reserved";

const inside = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

// Before a launch or a warm pod. Refuses what would still let a sandbox run code as the daemon, warns
// about what only Paseo's own (not yet hardened) Git could run, and creates the mounted directories
// as the daemon user.
// - extensions.worktreeConfig makes the sandbox's own config.worktree a writable config source.
// - A symlink or a hardlink among the protected files and directories: the pod's read-only mount
//   covers one name, but the daemon reaches the same file through another, possibly writable one.
//   Likewise a hook that links outside the hooks directory.
// - An include that resolves into sandbox-writable storage.
// - A core.hooksPath inside the checkout (relative, as husky's .husky, or absolute below the workspace)
//   is only reported: the plugin's Git never runs hooks and the sandbox keeps using them in the pod,
//   but Paseo's own Git would run them (see docs/git-hardening-proposal.md).
export async function prepareGitProtection(
  { root, commonDir, layout, admin, parked = false, warn = console.error }:
  { root: string; commonDir: string; layout: GitLayout["layout"]; admin?: string; parked?: boolean; warn?: (message: string) => void },
) {
  if (layout === "none") return;
  // The repository's own config file and what it includes, not the hardened command line's pins.
  const config = (args: string[]) =>
    runSafeGit(tmpdir(), ["config", "--file", join(commonDir, "config"), "--includes", ...args], { timeoutMs: 10_000 }).catch(() => "");
  if (await config(["--bool", "--get", "extensions.worktreeConfig"]) === "true") {
    throw new Error("This repository sets extensions.worktreeConfig, which lets a sandbox write Git config the daemon " +
      "would run. Unset it (git config --unset extensions.worktreeConfig) to launch sandboxes.");
  }
  // The checkout itself is writable from the sandbox, except a standalone checkout's read-only .git.
  const inCheckout = (path: string) => inside(root, path) && !inside(commonDir, path);
  const writable = [...writableGitDirectories, "worktrees", parkDirectory].map((name) => join(commonDir, name));
  const includes = await runSafeGit(tmpdir(), ["config", "--file", join(commonDir, "config"), "--get-regexp", "^include(if\\..*)?\\.path$"],
    { timeoutMs: 10_000 }).catch(() => "");
  for (const line of includes.split("\n").filter(Boolean)) {
    const value = line.slice(line.indexOf(" ") + 1);
    const target = isAbsolute(value) ? value : join(commonDir, value);
    if (value.startsWith("~")) continue;
    if (inCheckout(target) || writable.some((directory) => inside(directory, target))) {
      throw new Error(`This repository's config includes ${value}, which a sandbox can write. Move the included file ` +
        "out of the checkouts and the Git directory's objects, refs and logs to launch sandboxes.");
    }
  }
  const hooksPath = await config(["--get", "core.hooksPath"]);
  if (hooksPath && !hooksPath.startsWith("~") && (!isAbsolute(hooksPath) || inCheckout(hooksPath))) {
    warn(`Kubernetes Sandbox: ${root} uses core.hooksPath "${hooksPath}", inside the checkout a sandbox can write. ` +
      "The plugin's Git never runs these hooks; Paseo's own Git still may, so review them before working in this " +
      "workspace on the daemon.");
  }
  for (const name of [...writableGitDirectories, ...(layout === "linked" ? ["worktrees"] : [])]) {
    await mkdir(join(commonDir, name), { recursive: true, mode: 0o700 });
  }
  const expect = async (path: string, kind: "file" | "directory") => {
    const entry = await lstat(path).catch(() => undefined);
    if (!entry || entry.isSymbolicLink() || (kind === "file" ? !entry.isFile() : !entry.isDirectory())) {
      throw new Error(`${path} must be a real ${kind}, not a symlink, before a sandbox can use this repository. ` +
        "Check it for tampering, then restore it on the daemon.");
    }
    if (kind === "file" && entry.nlink > 1) {
      throw new Error(`${path} has other hard links, through which a sandbox could change it. Check it for tampering, ` +
        "then replace it with a single copy on the daemon.");
    }
  };
  await expect(commonDir, "directory");
  // A commondir file in the main Git directory sends every Git run in the main checkout to another
  // repository; Git never writes one there.
  if (await lstat(join(commonDir, "commondir")).catch(() => undefined)) {
    throw new Error(`${join(commonDir, "commondir")} redirects this repository's Git to another directory, as a sandbox ` +
      "from before v0.8.10 could have planted. Check it, remove it on the daemon, and launch again.");
  }
  await expect(join(commonDir, "config"), "file");
  for (const name of [...writableGitDirectories, ...(layout === "linked" ? ["worktrees"] : [])]) {
    await expect(join(commonDir, name), "directory");
  }
  // Directories Git reads programs or attributes from, or that hold other admin directories: if present,
  // real directories, not links into the writable objects, refs, logs or an admin directory.
  for (const name of ["hooks", "info", "modules", parkDirectory]) {
    if (await lstat(join(commonDir, name)).catch(() => undefined)) await expect(join(commonDir, name), "directory");
  }
  const hooks = await realpath(join(commonDir, "hooks")).catch(() => undefined);
  for (const hook of hooks ? await readdir(hooks) : []) {
    const path = join(hooks!, hook);
    const entry = await lstat(path);
    if (entry.isSymbolicLink() && dirname(await realpath(path).catch(() => "")) !== hooks) {
      throw new Error(`The hook ${path} links outside the hooks directory, where a sandbox may write it. ` +
        "Copy the hook into .git/hooks to launch sandboxes.");
    }
    if (entry.isFile() && entry.nlink > 1) {
      throw new Error(`The hook ${path} has other hard links, through which a sandbox could change it. ` +
        "Replace it with a single copy on the daemon to launch sandboxes.");
    }
  }
  if (layout === "linked" && admin) {
    const adminDir = join(commonDir, parked ? parkDirectory : "worktrees", admin);
    await expect(join(root, ".git"), "file");
    await expect(adminDir, "directory");
    for (const file of ["commondir", "gitdir"]) await expect(join(adminDir, file), "file");
  }
}
