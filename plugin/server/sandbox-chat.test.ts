import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { PaseoApi } from "@getpaseo/client";
import { createSandboxChats, sandboxChatLabel } from "./sandbox-chat.js";

const workspaceId = "wks_test";
type Create = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];

async function eventually<T>(check: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check();
    if (result !== undefined) return result;
    await sleep(10);
  }
  throw new Error("Chat did not reach the expected state.");
}

test("a saved chat waits for readiness, resumes after reload, and sends the first message once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sandbox-chat-"));
  const calls: Create[] = [];
  const paseo = {
    workspaces: { ref: () => ({ agents: { create: async (input: Create) => {
      calls.push(input);
      return { id: input.agentId };
    } } }) },
  } as unknown as PaseoApi;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const first = createSandboxChats(directory, () => { enter(); return gate; });
  const resumed = createSandboxChats(directory, async () => undefined);
  try {
    const accepted = await first.submit(workspaceId, { prompt: "Inspect this checkout" }, paseo);
    assert.equal(accepted?.state, "waiting");
    await entered;
    assert.equal(calls.length, 0);
    assert.equal((await first.submit(workspaceId, { prompt: "Second submission" }, paseo))?.id, accepted?.id);
    first.dispose();
    await resumed.resume(paseo);
    const ready = await eventually(async () => {
      const current = await resumed.status(workspaceId, paseo);
      return current?.state === "ready" ? current : undefined;
    });
    release();
    assert.equal(ready.agentId, accepted?.id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.prompt, "Inspect this checkout");
    assert.equal(calls[0]?.clientMessageId, accepted?.id);
  } finally {
    release();
    first.dispose();
    resumed.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an ambiguous create returns the original conversation and never replays the message", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sandbox-chat-"));
  const calls: Create[] = [];
  const paseo = {
    workspaces: { ref: () => ({ agents: { create: async (input: Create) => {
      calls.push(input);
      throw new Error("response lost");
    } } }) },
    agents: { ref: (id: string) => ({ refresh: async () => ({
      agent: { workspaceId, labels: { [sandboxChatLabel]: id }, archivedAt: null },
    }) }) },
  } as unknown as PaseoApi;
  const chats = createSandboxChats(directory, async () => undefined);
  try {
    const started = await chats.submit(workspaceId, { prompt: "First message" }, paseo);
    const uncertain = await eventually(async () => {
      const current = await chats.status(workspaceId, paseo);
      return current?.state === "uncertain" ? current : undefined;
    });
    assert.equal(uncertain.agentId, started?.id);
    await assert.rejects(chats.submit(workspaceId, { retryId: started!.id }, paseo), /cannot be retried/);
    assert.equal(calls.length, 1);
  } finally {
    chats.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("retry keeps the saved message and ID when readiness fails before dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sandbox-chat-"));
  const calls: Create[] = [];
  let fail = true;
  const paseo = {
    workspaces: { ref: () => ({ agents: { create: async (input: Create) => {
      calls.push(input);
      return { id: input.agentId };
    } } }) },
  } as unknown as PaseoApi;
  const chats = createSandboxChats(directory, async () => {
    if (fail) throw new Error("Workspace setup failed");
  });
  async function waitFor(state: "failed" | "ready") {
    return eventually(async () => {
      const current = await chats.status(workspaceId, paseo);
      return current?.state === state ? current : undefined;
    });
  }
  try {
    const accepted = await chats.submit(workspaceId, { prompt: "Keep this message" }, paseo);
    assert.equal((await waitFor("failed")).error, "Workspace setup failed");
    assert.equal(calls.length, 0);
    fail = false;
    assert.equal((await chats.submit(workspaceId, { retryId: accepted!.id }, paseo))?.id, accepted?.id);
    assert.equal((await waitFor("ready")).agentId, accepted?.id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.prompt, "Keep this message");
  } finally {
    chats.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
