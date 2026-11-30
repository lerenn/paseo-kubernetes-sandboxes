import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { PaseoApi } from "@getpaseo/client";
import { lstat, realpath, stat } from "node:fs/promises";
import { posix } from "node:path";
import { resolveRepo } from "./repo.js";

export type ProjectMounts = { root: string; gitDir?: string; revision: string };

async function requireCanonicalDirectory(path: string) {
  if (!posix.isAbsolute(path) || path === "/" || path.endsWith("/") ||
      posix.normalize(path) !== path || await realpath(path) !== path ||
      !(await stat(path)).isDirectory()) {
    throw new Error("Expected a canonical project directory.");
  }
}

export async function readProjectInventory(paseo: Pick<PaseoApi, "projects">): Promise<ProjectMounts[]> {
  const { projects, sync } = await paseo.projects.list();
  if (sync && sync.mode !== "snapshot") throw new Error("Paseo did not return a full project inventory.");

  return canonicalProjectMounts(projects.map(({ projectId, projectRootPath, projectKind }) => ({
    projectId, path: projectRootPath, kind: projectKind,
  })));
}

const cliProjectList = z.array(z.object({
  projectId: z.string(),
  path: z.string(),
  kind: z.enum(["directory", "git", "non_git"]),
}));

export async function readIdleProjectInventory({ executable, daemonHost }: { executable: string; daemonHost: string }) {
  if (!posix.isAbsolute(executable) || !daemonHost) {
    throw new Error("Idle project discovery requires an explicit Paseo executable path and daemon endpoint.");
  }
  let entries: z.infer<typeof cliProjectList>;
  try {
    const { stdout } = await promisify(execFile)(
      executable, ["project", "ls", "--json", "--host", daemonHost],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    entries = cliProjectList.parse(JSON.parse(stdout));
  } catch {
    throw new Error("Could not read the registered projects from the configured Paseo daemon.");
  }
  return canonicalProjectMounts(entries);
}

async function canonicalProjectMounts(projects: z.infer<typeof cliProjectList>): Promise<ProjectMounts[]> {
  const mounts = new Map<string, ProjectMounts>();
  for (const { projectId, path: root, kind } of projects) {
    try {
      await requireCanonicalDirectory(root);
      let gitDir: string | null = null;
      if (kind === "git") {
        const dotGit = await lstat(posix.join(root, ".git"));
        if (!dotGit.isFile() && !dotGit.isDirectory()) throw new Error("Invalid Git metadata.");
        const repo = await resolveRepo(root);
        if (repo.root !== root || (dotGit.isFile() && !repo.gitDir)) throw new Error("Invalid Git checkout.");
        gitDir = repo.gitDir;
        if (gitDir) await requireCanonicalDirectory(gitDir);
      }
      const ids = await Promise.all([root, ...(gitDir ? [gitDir] : [])].map(async (path) => {
        const info = await stat(path, { bigint: true });
        return [String(info.dev), String(info.ino)];
      }));
      const revision = createHash("sha256").update(JSON.stringify(ids)).digest("hex");
      mounts.set(root, { root, ...(gitDir && { gitDir }), revision });
    } catch {
      throw new Error(`Registered Paseo project ${JSON.stringify(projectId)} has an invalid or unavailable checkout path.`);
    }
  }
  return [...mounts.values()].sort((a, b) => a.root.localeCompare(b.root, "en"));
}
