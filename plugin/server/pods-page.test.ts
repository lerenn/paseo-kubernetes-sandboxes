import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

test("Pods shows warm assignments, lifecycle state, and partial inventory", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button" } });
  t.mock.module("@getpaseo/plugin/client/ui", {
    namedExports: { Icon: "icon", TextInput: "input", ScrollView: "scroll" },
  });
  const result = {
    pods: [
      { name: "warm-pod", namespace: "standard-ns", connectionId: "lab", connectionName: "Lab",
        controller: "standard", profile: "standard", warmPool: true, state: "starting", phase: "Pending", reason: "ContainerCreating" },
      { name: "used-pod", namespace: "docker-ns", connectionId: "lab", connectionName: "Lab",
        controller: "docker", profile: "docker", warmPool: false, state: "terminated", phase: "Failed" },
    ],
    unavailable: ["Lab · alternate"],
  };
  t.mock.module("@getpaseo/plugin/client", { namedExports: { useRpc: () => async () => result } });
  const { PodsPage } = await import("../client/pods.js");
  const theme = { colors: new Proxy({}, { get: () => "#eeeeee" }) };
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  client.setQueryData(["paseo-sandboxes.pods", "lab", "r"], result);
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(createElement(QueryClientProvider, { client }, createElement(PodsPage as ElementType, {
      hostId: "lab", revision: "r", configured: true, theme,
    })));
  });
  try {
    const display = JSON.stringify(view.toJSON());
    for (const label of ["warm-pod", "standard-ns", "Warm pool", "Starting", "ContainerCreating",
      "used-pod", "docker-ns", "In use", "Terminated", "Pod inventory unavailable for Lab · alternate."]) {
      assert.ok(display.includes(label), label);
    }
  } finally {
    await act(async () => { view.unmount(); });
    client.clear();
  }
});
