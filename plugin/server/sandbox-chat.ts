import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { sandboxChatStatus, type SandboxChatStatus } from "../shared/contracts.js";

export const sandboxChatLabel = "kubernetes-sandbox.chat";

const jobSchema = sandboxChatStatus.extend({
  workspaceId: z.string().min(1),
  prompt: z.string().max(64_000).optional(),
});
type Job = z.infer<typeof jobSchema>;

export function createSandboxChats(directory: string, prepare: (workspaceId: string, paseo: PaseoApi, signal: AbortSignal) => Promise<void>) {
  const running = new Set<string>();
  const submitting = new Set<string>();
  const shutdown = new AbortController();
  const file = (workspaceId: string) => join(directory, createHash("sha256").update(workspaceId).digest("hex") + ".json");
  async function read(filename: string): Promise<Job | null> {
    const data = await readFile(filename, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    return data === null ? null : jobSchema.parse(JSON.parse(data));
  }

  async function save(job: Job) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const target = file(job.workspaceId);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(job), { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, target);
  }

  const summary = (job: Job | null): SandboxChatStatus | null => job && sandboxChatStatus.parse(job);
  const message = (error: unknown) => error instanceof Error ? error.message.slice(0, 1000) : "Unknown startup error.";

  async function reconcile(job: Job, paseo: PaseoApi) {
    const found = await paseo.agents.ref(job.id).refresh().catch(() => null);
    if (shutdown.signal.aborted) return;
    if (found?.agent.workspaceId === job.workspaceId && found.agent.labels?.[sandboxChatLabel] === job.id && !found.agent.archivedAt) {
      // The create may have reached Paseo. Expose that conversation without replaying its first message.
      await save({ ...job, state: "uncertain", agentId: job.id, prompt: undefined,
        error: "The conversation exists, but its first message could not be confirmed. Open it to check before resending." });
    } else {
      await save({ ...job, state: "uncertain",
        error: "Paseo did not confirm the launch. Check the workspace for the original conversation before starting another." });
    }
  }

  async function start(job: Job, paseo: PaseoApi) {
    if (job.state === "starting") return reconcile(job, paseo);
    if (!job.prompt) throw new Error("The queued message is missing.");
    try {
      await prepare(job.workspaceId, paseo, shutdown.signal);
      shutdown.signal.throwIfAborted();
    } catch (error) {
      if (!shutdown.signal.aborted) await save({ ...job, state: "failed", error: message(error) });
      return;
    }
    await save({ ...job, state: "starting" });
    if (shutdown.signal.aborted) return;
    try {
      const agent = await paseo.workspaces.ref(job.workspaceId).agents.create({
        agentId: job.id,
        idempotencyKey: `kubernetes-sandbox:chat:${job.id}`,
        clientMessageId: job.id,
        labels: { [sandboxChatLabel]: job.id },
        config: { provider: "codex" },
        prompt: job.prompt,
      });
      if (!shutdown.signal.aborted) await save({ ...job, state: "ready", agentId: agent.id, prompt: undefined });
    } catch {
      if (!shutdown.signal.aborted) await reconcile(job, paseo);
    }
  }

  function run(job: Job, paseo: PaseoApi) {
    if (shutdown.signal.aborted || running.has(job.workspaceId) || !["waiting", "starting"].includes(job.state)) return;
    running.add(job.workspaceId);
    void read(file(job.workspaceId)).then((current) => {
      if (!shutdown.signal.aborted && current?.id === job.id && ["waiting", "starting"].includes(current.state)) {
        return start(current, paseo);
      }
    }).catch(() => console.error(`Kubernetes Sandbox could not update queued chat ${job.id}.`))
      .finally(() => running.delete(job.workspaceId));
  }

  let restoring: Promise<void> | undefined;
  return {
    resume(paseo: PaseoApi) {
      return restoring ??= (async () => {
        const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return [];
        });
        for (const name of names) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
          try {
            const job = await read(join(directory, name));
            if (job) run(job, paseo);
          } catch {
            console.error(`Kubernetes Sandbox could not restore queued chat file ${name}.`);
          }
        }
      })().catch(() => {
        restoring = undefined;
        console.error("Kubernetes Sandbox could not restore queued chats.");
      });
    },
    async status(workspaceId: string, paseo: PaseoApi) {
      const job = await read(file(workspaceId));
      if (job?.state === "uncertain" && !job.agentId && !running.has(workspaceId)) {
        running.add(workspaceId);
        try {
          await reconcile(job, paseo);
          return summary(await read(file(workspaceId)));
        } finally {
          running.delete(workspaceId);
        }
      }
      if (job) run(job, paseo);
      return summary(job);
    },
    async submit(workspaceId: string, input: { prompt: string; previousId?: string } | { retryId: string }, paseo: PaseoApi) {
      if (submitting.has(workspaceId)) throw new Error("This workspace already has a chat submission in progress.");
      submitting.add(workspaceId);
      try {
        const existing = await read(file(workspaceId));
        let next: Job;
        if ("retryId" in input) {
          if (existing?.id !== input.retryId || existing.state !== "failed" || !existing.prompt) throw new Error("This launch cannot be retried.");
          next = { ...existing, state: "waiting", error: undefined };
        } else {
          if (existing && (existing.id !== input.previousId || !(existing.state === "ready" || existing.state === "uncertain" && existing.agentId))) return summary(existing);
          next = { id: randomUUID(), workspaceId, state: "waiting", prompt: input.prompt };
        }
        await save(next);
        run(next, paseo);
        return summary(next);
      } finally {
        submitting.delete(workspaceId);
      }
    },
    dispose() { shutdown.abort(); },
  };
}
