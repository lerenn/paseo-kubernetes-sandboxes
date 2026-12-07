import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

test("Pods shows standby, assignments and setup, lifecycle state, and partial inventory", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button" } });
  t.mock.module("@getpaseo/plugin/client/ui", {
    namedExports: { Icon: "icon", TextInput: "input", ScrollView: "scroll" },
  });
  const result = {
    pods: [
      { name: "warm-pod", namespace: "standard-ns", connectionId: "lab", connectionName: "Lab",
        controller: "standard", profile: "standard", warmPool: true, state: "starting", phase: "Pending", reason: "ContainerCreating" },
      { name: "ready-pod", namespace: "standard-ns", connectionId: "lab", connectionName: "Lab",
        controller: "standard", profile: "standard", warmPool: true, state: "ready", phase: "Running" },
      { name: "used-pod", namespace: "docker-ns", connectionId: "lab", connectionName: "Lab",
        controller: "docker", profile: "docker", warmPool: false, state: "terminated", phase: "Failed",
        workspace: { name: "Docker workspace", setup: "done" } },
    ],
    preparations: [{
      reservationId: "a".repeat(32), connectionId: "lab", connectionName: "Lab",
      profile: "standard", status: "submodules",
    }],
    waiting: [{ id: "test-id", name: "test", profile: "standard", setup: "pending" }],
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
    for (const label of ["Preparing submodules", "Unassigned warm slot", "warm-pod", "standard-ns", "Standby", "Starting", "ContainerCreating",
      "used-pod", "docker-ns", "Assigned", "Terminated", "Workspace", "Docker workspace", "Setup complete", "Workspace setup · no linked pod",
      "test · standard", "Setup pending", "Pod inventory unavailable for Lab · alternate."]) {
      assert.ok(display.includes(label), label);
    }
    for (const [badge, phase] of [["Ready", "Running"], ["Starting", "Pending · ContainerCreating"], ["Terminated", "Failed"]]) {
      const cell = view.root.findAllByProps({ role: "cell" }).find((node) =>
        node.findAllByType("text" as ElementType).some(({ children }) => children.includes(phase)));
      assert.ok(cell, phase);
      assert.equal(cell.props.style.flexDirection, "row");
      assert.ok(cell.props.style.gap > 0);
      assert.deepEqual(cell.findAllByType("text" as ElementType).map(({ children }) => children.join("")), [badge, phase]);
    }
    const rows = view.root.findAllByProps({ role: "row" }).map((row) => JSON.stringify(
      row.findAllByType("text" as ElementType).map(({ children }) => children),
    ));
    const standby = rows.find((row) => row.includes("warm-pod"));
    assert.ok(standby);
    assert.doesNotMatch(standby, /Assigned|Docker workspace|Setup pending/);
    const preparing = rows.find((row) => row.includes("Unassigned warm slot"));
    assert.ok(preparing);
    assert.doesNotMatch(preparing, /warm-pod|standard-ns|Docker workspace/);
    assert.doesNotMatch(display, /a{32}/);
  } finally {
    await act(async () => { view.unmount(); });
    client.clear();
  }
});
