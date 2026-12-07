import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { executionOptions, sandboxRestarts, workspaceLaunchStatus, type WorkspaceProgress } from "../shared/contracts.js";
import { settingsSchema } from "../shared/settings.js";

test("workspace badge omits routine readiness and keeps actionable states", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button", TextInput: "input" } });
  t.mock.module("@getpaseo/plugin/client/ui", {
    namedExports: { Icon: "icon", TextInput: "input", WorkspaceRowBadge: "badge" },
  });
  const values = settingsSchema.parse({
    connections: [{ id: "lab", name: "Lab", gateway: true, controllerUrl: "https://gateway", tokenFile: "/token" }],
    workspaces: [{ id: "test", connectionId: "lab", profile: "standard", privileged: false }],
  });
  let progress: WorkspaceProgress = { sandbox: "running" };
  const discover = async () => ({ profiles: [{ id: "standard", label: "Pod", privileged: false }] });
  const restarts = async () => ({ restarts: {} });
  const getProgress = async () => progress;
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useSettings: () => ({ status: "ready", revision: "r", values }),
    usePaseo: () => ({}),
    useRpc: (rpc: unknown) => {
      if (rpc === executionOptions) return discover;
      if (rpc === sandboxRestarts) return restarts;
      assert.equal(rpc, workspaceLaunchStatus);
      return getProgress;
    },
  } });
  const { SandboxWorkspaceBadge } = await import("../client/workspace-badge.js");
  const client = new QueryClient();
  const key = ["sandbox-launch", "lab", "test", "r"];
  client.setQueryData(key, progress);
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(createElement(QueryClientProvider, { client },
      createElement(SandboxWorkspaceBadge as ElementType, { host: { id: "lab" }, workspaceId: "test" })));
  });
  t.after(async () => { await act(async () => view.unmount()); client.clear(); });
  const label = () => view.root.findByType("badge" as ElementType).props.label;
  assert.equal(label(), "Pod");
  for (const [sandbox, suffix] of [["starting", "Provisioning sandbox…"], ["failed", "Sandbox failed"]] as const) {
    progress = { sandbox };
    await act(async () => {
      client.setQueryData(key, progress);
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    assert.equal(label(), `Pod · ${suffix}`);
  }
});
