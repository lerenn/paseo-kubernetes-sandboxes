import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, link, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const configSchema = z.object({
  projectId: z.string().min(1),
  repo: z.string().startsWith("/"),
  worktreeRoot: z.string().startsWith("/"),
  connectionId: z.string().min(1),
  profile: z.string().min(1),
  setup: z.object({ script: z.string().startsWith("/"), verifyFile: z.string().min(1).optional() }).optional(),
});
type Config = z.infer<typeof configSchema>;
const branchPattern = /^paseo-prepared-[0-9a-f-]{36}$/;
const slotSchema = z.object({
  commit: z.string().regex(/^[0-9a-f]{40,64}$/),
  branch: z.string().regex(branchPattern),
});
type Slot = z.infer<typeof slotSchema>;

async function readSlot(path: string): Promise<Slot | undefined> {
  try {
    return slotSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function createPreparedWorktreePool(configPath?: string) {
  let config: Config | undefined;
  let directory: string;
  let ready: Slot | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let claims = Promise.resolve<unknown>(undefined);

  async function git(...args: string[]) {
    const { stdout } = await exec("git", ["-C", config!.repo, ...args], {
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  }

  async function cleanUnused(slot: Slot, record: string) {
    const path = join(config!.worktreeRoot, slot.branch);
    const ref = `refs/heads/${slot.branch}`;
    const worktrees = async () => (await git("worktree", "list", "--porcelain", "-z"))
      .split("\0\0").map((item) => item.split("\0"));
    const entry = (await worktrees()).find((item) => item[0] === `worktree ${path}`);
    if (entry) {
      if (!entry.includes(`branch ${ref}`) || !entry.includes(`HEAD ${slot.commit}`) ||
          await realpath(path).catch(() => undefined) !== path ||
          await git("-C", path, "status", "--porcelain", "--untracked-files=all", "--ignored") !== "") return;
      await git("worktree", "remove", path);
    }
    if ((await worktrees()).some((item) => item.includes(`branch ${ref}`))) return;
    const tip = await git("rev-parse", "--verify", ref).catch(() => undefined);
    if (tip !== undefined) {
      if (tip !== slot.commit) return;
      await git("update-ref", "-d", ref, slot.commit);
    }
    await unlink(record);
    return true;
  }

  async function checkoutMatches(path: string, slot: Slot) {
    return await realpath(path).catch(() => undefined) === path &&
      await git("-C", path, "symbolic-ref", "HEAD").catch(() => undefined) === `refs/heads/${slot.branch}` &&
      await git("-C", path, "rev-parse", "HEAD").catch(() => undefined) === slot.commit;
  }

  async function checkSetupMarker(path: string, verifyFile: string) {
    const marker = await realpath(join(path, verifyFile));
    if (!marker.startsWith(path + "/") || !(await stat(marker)).isFile()) {
      throw new Error("Invalid setup marker.");
    }
  }

  async function configured() {
    try {
      await access(configPath!);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async function refresh() {
    if (stopped || !configPath) return;
    try {
      if (!await configured()) {
        ready = undefined;
        config = undefined;
        return;
      }
      if (!config) {
        const contents = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (contents === undefined) return;
        const values = configSchema.parse(JSON.parse(contents));
        if (await realpath(values.repo) !== values.repo ||
            await realpath(values.worktreeRoot) !== values.worktreeRoot ||
            values.worktreeRoot === "/" || values.worktreeRoot === values.repo) {
          throw new Error("Invalid prepared worktree directories.");
        }
        directory = join(dirname(configPath),
          ".prepared-worktree-" + createHash("sha256").update(JSON.stringify(values)).digest("hex"));
        await mkdir(directory, { recursive: true, mode: 0o700 });
        config = values;
      }
      const readyPath = join(directory, "ready.json");
      let retainedFailure = false;
      for (const name of await readdir(directory)) {
        const match = /^(?:retired|failed)-(.+)\.json$/.exec(name);
        if (!match || !branchPattern.test(match[1])) continue;
        const record = join(directory, name);
        const slot = await readSlot(record);
        if (slot?.branch !== match[1]) continue;
        const removed = await cleanUnused(slot, record).catch(() => false);
        if (!removed && name.startsWith("failed-")) retainedFailure = true;
      }
      const base = await git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
      const previous = await readSlot(readyPath);
      if (previous?.commit === base) {
        const path = join(config.worktreeRoot, previous.branch);
        const marker = config.setup?.verifyFile;
        if (await checkoutMatches(path, previous) &&
            (!marker || await checkSetupMarker(path, marker).then(() => true, () => false))) {
          ready = previous;
          return;
        }
      }

      ready = undefined;
      if (previous) {
        const record = join(directory, `retired-${previous.branch}.json`);
        await rename(readyPath, record).then(
          () => cleanUnused(previous, record).catch(() => undefined),
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          },
        );
      }
      if (retainedFailure) return;
      const branch = `paseo-prepared-${randomUUID()}`;
      const path = join(config.worktreeRoot, branch);
      const slot = { branch, commit: base };
      let stage = "worktree creation";
      try {
        await git("worktree", "add", "--quiet", "--no-track", "-b", branch, path, base);
        if (config.setup) {
          const { script, verifyFile } = config.setup;
          stage = "setup script validation";
          if (await realpath(script) !== script || !script.startsWith(config.repo + "/")) {
            throw new Error("Setup must be an approved script in the source project.");
          }
          stage = "setup script execution";
          await exec("bash", [script], {
            cwd: path,
            timeout: 300_000,
            maxBuffer: 4 * 1024 * 1024,
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: "0",
              PASEO_WORKTREE_PATH: path,
              PASEO_SOURCE_CHECKOUT_PATH: config.repo,
            },
          });
          if (verifyFile) {
            stage = "setup marker verification";
            await checkSetupMarker(path, verifyFile);
          }
          stage = "checkout base verification";
          if (!await checkoutMatches(path, slot)) {
            throw new Error("Setup changed the prepared checkout base.");
          }
        }
      } catch (error) {
        const { code, signal } = error as NodeJS.ErrnoException & { signal?: string };
        const status = typeof code === "number" ? ` (exit ${code})` : signal === "SIGTERM" ? " (terminated)" : "";
        console.error(`Kubernetes Sandbox standby checkout failed during ${stage}${status}.`);
        const record = join(directory, `failed-${branch}.json`);
        await writeFile(record, JSON.stringify(slot), { flag: "wx", mode: 0o600 });
        await cleanUnused(slot, record).catch(() => undefined);
        return;
      }
      const candidate = join(directory, `${branch}.json`);
      await writeFile(candidate, JSON.stringify(slot), { flag: "wx", mode: 0o600 });
      try {
        await link(candidate, readyPath);
        ready = slot;
      } catch (error) {
        const record = join(directory, `retired-${branch}.json`);
        await link(candidate, record);
        await cleanUnused(slot, record).catch(() => undefined);
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        await unlink(candidate);
      }
    } catch {
      ready = undefined;
      console.error("Kubernetes Sandbox could not prepare the configured standby checkout.");
    } finally {
      if (!stopped) {
        timer = setTimeout(() => void refresh(), 5_000);
        timer.unref();
      }
    }
  }

  return {
    start() { void refresh(); },
    stop() { stopped = true; clearTimeout(timer); },
    async claim(input: {
      projectId?: string; cwd?: string; baseBranch?: string;
      connectionId: string; profile: string; key?: string;
    }) {
      const values = config;
      if (!values || !input.key || input.projectId !== values.projectId ||
          (input.cwd !== undefined && input.cwd !== values.repo) ||
          !["origin/main", "refs/remotes/origin/main"].includes(input.baseBranch ?? "") ||
          input.connectionId !== values.connectionId || input.profile !== values.profile) return;

      const key = createHash("sha256").update(input.key).digest("hex");
      const receipt = join(directory, `claimed-${key}.json`);
      const result = claims.then(async () => {
        if (stopped || !await configured()) return;
        const prior = await readSlot(receipt);
        if (prior) return join(values.worktreeRoot, prior.branch);
        if (!ready) return;
        ready = undefined;
        try {
          await rename(join(directory, "ready.json"), receipt);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        const slot = await readSlot(receipt);
        if (!slot) throw new Error("The prepared checkout reservation was lost.");
        return join(values.worktreeRoot, slot.branch);
      });
      claims = result.catch(() => undefined);
      return result;
    },
  };
}
