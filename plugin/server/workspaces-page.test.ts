import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { controllerCheck, podsList, portForwards, workspacesList, type workspaceRow } from "../shared/contracts.js";
import { settingsSchema } from "../shared/settings.js";

test("Workspaces shows sandbox assignments regardless of pod state", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: {
    Text: "text", View: "view", Pressable: "button", StyleSheet: { create: (styles: unknown) => styles },
  } });
  t.mock.module("@getpaseo/plugin/client/ui", { namedExports: {
    ExternalLink: "link", Icon: "icon", Loading: "loading", ScrollView: "scroll",
    Select: "select", SettingsSelect: "select", SettingsSwitch: "switch", TextInput: "input",
  } });
  const daemon = { id: "ppm", name: "PPM daemon", directory: "/ppm", sandbox: "absent" as const, createdWithProfile: false };
  const assigned = { assignedConnection: "lab", assignedProfile: "standard", createdWithProfile: true };
  const startedAt = "2026-12-07T10:00:00Z";
  const setup = { state: "pending" as const, startedAt };
  let workspaces: Array<typeof workspaceRow._output> = [
    daemon,
    { ...assigned, id: "pending", name: "Pending sandbox", directory: "/pending/" + "long-directory-".repeat(12), sandbox: "starting" },
    { ...assigned, id: "stopped", name: "Stopped sandbox", directory: "/stopped", sandbox: "absent" },
    { ...assigned, id: "checkout", name: "Checkout workspace", directory: "/checkout", sandbox: "running", checkout: "moving" },
    { ...assigned, id: "setup", name: "Setup workspace", directory: "/setup", sandbox: "running", setup },
    { ...assigned, id: "provisioning", name: "Provisioning workspace", directory: "/provisioning", sandbox: "absent", setup: { ...setup, provisioning: true } },
    { ...assigned, id: "failed", name: "Failed workspace", directory: "/failed", sandbox: "failed", setup: { startedAt, state: "failed", provisioning: true } },
    { ...assigned, id: "ready", name: "Ready workspace", directory: "/ready", sandbox: "running" },
    { ...assigned, id: "markdown", name: "Generated title", title: "In PR [Paseo Playbooks PR #432](https://github.com/lerenn/pa", directory: "/markdown", sandbox: "running" },
    { ...assigned, id: "stuck", name: "Stuck sandbox", directory: "/stuck", sandbox: "stuck" },
  ];
  const values = settingsSchema.parse({
    connections: [{ id: "lab", name: "Lab", gateway: true, controllerUrl: "https://gateway", tokenFile: "/token" }],
  });
  const pod = { name: "sandbox-" + "a".repeat(56), namespace: "sandbox-namespace", profile: "standard",
    controller: "backend", connectionId: "lab", connectionName: "Lab", warmPool: false, state: "ready", phase: "Running" };
  const inventory = { pods: [pod], waiting: [], unavailable: [] };
  const forwardRequests: unknown[] = [];
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useSettings: () => ({ status: "ready", revision: "r", values }),
    useRpc: (rpc: unknown) => async (input: unknown) => {
      if (rpc === portForwards) {
        forwardRequests.push(input);
        return { forwards: forwardRequests.length === 1 ? [] : [
          { host: "127.0.0.1", podPort: 3000, hostPort: 45321 },
          { host: "127.0.0.1", podPort: 8080, hostPort: 18080 },
        ] };
      }
      if (rpc === workspacesList) return { workspaces };
      if (rpc === podsList) return inventory;
      assert.equal(rpc, controllerCheck);
      return { checks: [{ id: "auth", status: "ok" }], profiles: [{ id: "standard", label: "Standard", privileged: false }] };
    },
  } });
  const { SandboxScreen } = await import("../client/screen.js");
  const theme = { colors: new Proxy({}, { get: () => "#eeeeee" }) };
  const client = new QueryClient();
  const podsKey = ["paseo-sandboxes.pods", "lab", "r"];
  client.setQueryData(podsKey, inventory);
  const screen = (compact: boolean) => createElement(QueryClientProvider, { client },
    createElement(SandboxScreen as ElementType, { theme, host: { id: "lab" }, layout: { compact } }));
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(screen(true));
  });
  t.after(async () => { await act(async () => view.unmount()); client.clear(); });

  function assertLayout(compact: boolean) {
    const frame = view.root.findAllByType("view" as ElementType).find(({ props }) =>
      Array.isArray(props.style) && props.style.some((style: { maxWidth?: number } | false) => style && style.maxWidth === 1180));
    assert.ok(frame);
    assert.deepEqual(frame.props.style[0], { width: "100%", maxWidth: 1180, minWidth: 0, alignSelf: "center", gap: 20 });
    assert.equal(frame.parent?.props.contentContainerStyle.padding, compact ? 16 : 28);
  }
  async function checkWidths(check: () => void) {
    for (const compact of [false, true]) {
      await act(async () => view.update(screen(compact)));
      assertLayout(compact);
      check();
    }
  }

  const display = () => JSON.stringify(view.toJSON());
  assert.match(display(), /Pending sandbox.*?Provisioning sandbox/);
  assert.match(display(), /Checkout workspace.*?Updating checkout/);
  assert.match(display(), /Setup workspace.*?Setting up/);
  assert.match(display(), /Provisioning workspace.*?Provisioning sandbox/);
  assert.match(display(), /Failed workspace.*?Sandbox provisioning failed.*?Retry provisioning/);
  assert.match(display(), /Ready workspace.*?Sandbox ready/);
  assert.match(display(), /In PR Paseo Playbooks PR #432/);
  assert.doesNotMatch(display(), /github\.com\/lerenn\/pa/);
  assert.match(display(), /Stopped sandbox.*No sandbox.*Change profile for Stopped sandbox/);
  assert.match(display(), /Stop sandbox for Pending sandbox/);
  assert.match(display(), /Stuck stopping, ask an administrator/);
  assert.doesNotMatch(display(), /PPM daemon|Enable sandbox|Stop sandbox for Stuck sandbox/);

  await checkWidths(() => {
    const list = view.root.findByProps({ accessibilityLabel: "Sandbox workspaces" });
    assert.equal(list.parent?.props.horizontal, undefined);
    const path = list.findAllByProps({ selectable: true }).find((cell) =>
      cell.children.includes(workspaces[1]!.directory));
    assert.ok(path);
    assert.equal(path.props.ellipsizeMode, "middle");
    assert.equal(path.props.numberOfLines, 1);
    assert.equal(path.parent?.props.style.minWidth, 0);
    assert.equal(path.parent?.parent?.props.style[0].flexWrap, "wrap");
    assert.doesNotMatch(display(), /Sandboxed chat/);
  });

  const forwardButton = view.root.findAllByType("button" as ElementType)
    .find(({ props }) => props.accessibilityLabel === "Forward ports for Ready workspace")!;
  await act(async () => forwardButton.props.onPress());
  const portsInput = view.root.findAllByType("input" as ElementType).find(({ props }) => props.placeholder === "3000, 8080:18080")!;
  await act(async () => portsInput.props.onChangeText("3000, 8080:18080"));
  const applyForwards = view.root.findAllByType("button" as ElementType).find((button) =>
    button.findAllByType("text" as ElementType).some((label) => label.children.includes("Apply forwards")))!;
  await act(async () => applyForwards.props.onPress());
  assert.deepEqual(forwardRequests, [
    { workspaceId: "ready" },
    { workspaceId: "ready", ports: [{ podPort: 3000 }, { podPort: 8080, hostPort: 18080 }] },
  ]);
  assert.match(display(), /127\.0\.0\.1:45321 on the daemon → pod port 3000/);

  workspaces = [daemon];
  const refresh = view.root.findAllByType("button" as ElementType).find((button) =>
    button.findAllByType("text" as ElementType).some((label) => label.children.includes("Refresh status")));
  assert.ok(refresh);
  await act(async () => refresh.props.onPress());
  assert.match(display(), /No sandbox workspaces on this host/);
  assert.doesNotMatch(display(), /PPM daemon|role":"table"/);
  await checkWidths(() => assert.match(display(), /No sandbox workspaces on this host/));

  const podsTab = view.root.findAllByProps({ accessibilityRole: "tab", accessibilityLabel: "Pods" })[0]!;
  await act(async () => podsTab.props.onPress());
  await checkWidths(() => {
    const table = view.root.findAllByProps({ role: "table" })[0];
    assert.equal(table.parent?.props.horizontal, true);
    assert.equal(table.props.style.minWidth, 1102);
    assert.ok(table.findAllByProps({ selectable: true }).some((cell) => cell.children.includes(pod.name)));
  });

  await act(async () => { client.setQueryData(podsKey, { ...inventory, pods: [] }); });
  await checkWidths(() => {
    assert.match(display(), /No sandbox pods/);
    assert.equal(view.root.findAllByProps({ role: "table" }).length, 0);
  });
  const profilesTab = view.root.findAllByProps({ accessibilityRole: "tab", accessibilityLabel: "Profiles" })[0]!;
  await act(async () => profilesTab.props.onPress());
  await checkWidths(() => {
    const defaultButton = view.root.findAllByType("button" as ElementType).find(({ props }) =>
      props.accessibilityLabel?.startsWith("Default for new workspaces,"));
    assert.ok(defaultButton);
    assert.equal(defaultButton.parent?.props.style.flexDirection, "row");
    assert.equal(defaultButton.parent?.props.style.flexWrap, "wrap");
    assert.equal(defaultButton.parent?.children[0] && typeof defaultButton.parent.children[0] !== "string"
      ? defaultButton.parent.children[0].children[0] : undefined, "Default for new workspaces");
  });
});
