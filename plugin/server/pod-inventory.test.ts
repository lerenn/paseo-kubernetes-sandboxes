import assert from "node:assert/strict";
import { test } from "node:test";
import { executionKey } from "../shared/execution.js";
import { settingsSchema } from "../shared/settings.js";
import { ControllerError, type call } from "./controller.js";
import { listPods } from "./pods.js";

test("pod inventory links only authorized workspace assignments and keeps pre-claim setup separate", async () => {
  const config = settingsSchema.parse({
    connections: [{ id: "lab", name: "Lab", gateway: true, controllerUrl: "https://gateway", tokenFile: "/token" }],
    localWorkspaces: ["disabled"],
  });
  const metadata = { [executionKey]: { connectionId: "lab", profile: "standard", privileged: false } };
  const entries = [
    { id: "linked", name: "branch", title: "Assigned workspace", metadata },
    { id: "pending", name: "test", metadata },
    { id: "disabled", name: "Local override", metadata },
    { id: "daemon", name: "PPM" },
  ];
  const inventory = { pods: [
    { name: "claimed", workspaceId: "linked", warmPool: false },
    { name: "standby", workspaceId: "pending", warmPool: true },
    { name: "unmatched", workspaceId: "disabled", warmPool: false },
  ].map((pod) => ({ ...pod, namespace: "sandbox", controller: "backend", profile: "standard", state: "ready", phase: "Running" })),
  unavailable: [] };
  const setup = async (id: string) => ({
    state: id === "linked" ? "done" as const : "pending" as const, startedAt: "now",
  });
  const request: typeof call = async <T>(_connection: Parameters<typeof call>[0], method: string, path: string, body?: unknown) => {
    assert.equal(method, "POST");
    assert.equal(path, "/v1/pods");
    assert.deepEqual(body, { workspaceIds: ["linked", "pending"] });
    return inventory as T;
  };
  const result = await listPods(config, entries, setup, [], request);
  assert.deepEqual(result.pods.map(({ workspace }) => workspace), [{ name: "Assigned workspace", setup: "done" }, undefined, undefined]);
  assert.deepEqual(result.waiting, [{ id: "pending", name: "test", profile: "standard", setup: "pending" }]);

  const methods: string[] = [];
  const fallback: typeof call = async <T>(_connection: Parameters<typeof call>[0], method: string) => {
    methods.push(method);
    if (method === "POST") throw new ControllerError(404, "Unknown endpoint.");
    return { ...inventory, pods: inventory.pods.map(({ workspaceId: _, ...pod }) => pod) } as T;
  };
  const older = await listPods(config, entries, setup, [], fallback);
  assert.deepEqual(methods, ["POST", "GET"]);
  assert.deepEqual(older.waiting, result.waiting);
  assert.ok(older.pods.every((pod) => !pod.workspace));
});

test("pre-pod inventory shows only authorized warm slots and replaces exact reservation matches", async () => {
  const config = settingsSchema.parse({
    connections: [{ id: "lab", name: "Lab", gateway: true, controllerUrl: "https://gateway", tokenFile: "/token" }],
  });
  const preparations = [
    { reservationId: "a".repeat(32), connectionId: "lab", profile: "standard", status: "checkout" },
    { reservationId: "b".repeat(32), connectionId: "lab", profile: "standard", status: "submodules" },
    { reservationId: "c".repeat(32), connectionId: "lab", profile: "denied", status: "checkout" },
    { reservationId: "d".repeat(32), connectionId: "gone", profile: "standard", status: "checkout" },
  ] as const;
  let withPod = true;
  let profilesAvailable = true;
  const request: typeof call = async <T>(_connection: Parameters<typeof call>[0], method: string, path: string) => {
    assert.equal(method, "GET");
    if (path === "/v1/profiles") {
      if (!profilesAvailable) throw new ControllerError(403, "Forbidden");
      return { profiles: [{ id: "standard", label: "Standard", privileged: false, warmPoolCount: 1 }] } as T;
    }
    assert.equal(path, "/v1/pods");
    return { unavailable: [], pods: withPod ? [{
      name: "real-pod", namespace: "sandbox", controller: "backend", profile: "standard", warmPool: true,
      state: "starting", phase: "Pending", reservationId: "a".repeat(32),
    }] : [] } as T;
  };
  const load = () => listPods(config, [], async () => undefined, preparations, request);
  const started = await load();
  assert.equal(started.pods[0]?.name, "real-pod");
  assert.deepEqual(started.preparations, [{ ...preparations[1], connectionName: "Lab" }]);
  withPod = false;
  assert.deepEqual((await load()).preparations.map(({ reservationId }) => reservationId), ["a".repeat(32), "b".repeat(32)]);
  profilesAvailable = false;
  assert.deepEqual((await load()).preparations, []);
});
