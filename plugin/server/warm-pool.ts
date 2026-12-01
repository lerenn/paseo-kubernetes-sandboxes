import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { posix } from "node:path";
import { z } from "zod";
import { isConfigured, type Configuration, type NamedConnection } from "../shared/settings.js";
import { call, profiles } from "./controller.js";
import type { PaseoApi } from "@getpaseo/client";
import { readIdleProjectInventory, readProjectInventory } from "./project-inventory.js";

export function createWarmPoolPublisher(configuration: () => Promise<Configuration>) {
  const executable = process.env.PASEO_SANDBOX_PROJECT_CLI;
  const daemonHost = process.env.PASEO_SANDBOX_PROJECT_DAEMON;
  const providerFiles = process.env.PASEO_SANDBOX_PROVIDER_FILES;
  const gitFiles = process.env.PASEO_SANDBOX_GIT_CREDENTIAL_FILES;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: Promise<unknown> = Promise.resolve();
  const revision = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) });

  function publish(connection: NamedConnection, profile: string, paseo?: PaseoApi) {
    const result = previous.catch(() => undefined).then(async () => {
      let projects;
      let credentialRevision;
      try {
        if (!executable || !daemonHost || providerFiles === undefined) {
          throw new Error("Trusted warm pools require daemon inventory and provider revision settings.");
        }
        const files = z.array(z.string().startsWith("/")).parse(JSON.parse(providerFiles));
        const gitByConnection = z.record(z.string(), z.record(z.string(), z.array(z.string().startsWith("/"))))
          .parse(JSON.parse(gitFiles ?? "{}"));
        const trackedFiles = [...new Set([...files, ...(gitByConnection[connection.id]?.[profile] ?? [])])];
        const changed = await Promise.all(trackedFiles.map(async (path) => {
          if (posix.normalize(path) !== path || await realpath(path) !== path) throw new Error("Invalid provider path.");
          const info = await stat(path, { bigint: true });
          if (!info.isFile()) throw new Error("Invalid provider file.");
          return [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
        }));
        projects = paseo ? await readProjectInventory(paseo) : await readIdleProjectInventory({ executable, daemonHost });
        credentialRevision = createHash("sha256").update(JSON.stringify(changed)).digest("hex");
      } catch (error) {
        await call(connection, "PUT", "/v1/warm-pool", { profile }, 5_000).catch(() => undefined);
        throw error;
      }
      return revision.parse(await call(connection, "PUT", "/v1/warm-pool", {
        profile, projects, credentialRevision,
      }, 5_000)).revision;
    });
    previous = result;
    return result;
  }

  async function refresh() {
    try {
      const { connections } = await configuration();
      for (const connection of connections.filter(isConfigured)) {
        for (const profile of await profiles(connection, 5_000)) {
          if (!stopped && profile.trustedSharedProjects) await publish(connection, profile.id);
        }
      }
    } catch {
      console.error("Kubernetes Sandbox could not refresh the trusted project inventory. Check daemon inventory and provider settings.");
    } finally {
      if (!stopped) timer = setTimeout(() => void refresh(), 5_000);
    }
  }

  return {
    async forLaunch(connection: NamedConnection, profile: string, paseo: PaseoApi, root: string, gitDir: string | null) {
      for (const path of [root, ...(gitDir ? [gitDir] : [])]) {
        if (posix.normalize(path) !== path || await realpath(path) !== path) {
          throw new Error("The trusted workspace paths must be canonical on the Paseo daemon.");
        }
      }
      return publish(connection, profile, paseo);
    },
    start() {
      if (executable || daemonHost || providerFiles !== undefined) void refresh();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
