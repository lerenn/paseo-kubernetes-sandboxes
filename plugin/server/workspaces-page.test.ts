import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { controllerCheck, workspacesList, type workspaceRow } from "../shared/contracts.js";
import { settingsSchema } from "../shared/settings.js";

test("Workspaces shows sandbox assignments regardless of pod state", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: {
    Text: "text", View: "view", Pressable: "button", StyleSheet: { create: (styles: unknown) => styles },
  } });
  t.mock.module("@getpaseo/plugin/client/ui", { namedExports: {
    ExternalLink: "link", Icon: "icon", Loading: "loading", ScrollView: "scroll",
    SettingsSelect: "select", SettingsSwitch: "switch", TextInput: "input",
  } });
  const daemon = { id: "ppm", name: "PPM daemon", directory: "/ppm", sandbox: "absent" as const, createdWithProfile: false };
  const assigned = { assignedConnection: "lab", assignedProfile: "standard", createdWithProfile: true };
  const startedAt = "2026-12-07T10:00:00Z";
  const setup = { state: "pending" as const, startedAt };
  let workspaces: Array<typeof workspaceRow._output> = [
    daemon,
    { ...assigned, id: "pending", name: "Pending sandbox", directory: "/pending", sandbox: "starting" },
    { ...assigned, id: "stopped", name: "Stopped sandbox", directory: "/stopped", sandbox: "absent" },
    { ...assigned, id: "checkout", name: "Checkout workspace", directory: "/checkout", sandbox: "running", checkout: "moving" },
    { ...assigned, id: "setup", name: "Setup workspace", directory: "/setup", sandbox: "running", setup },
    { ...assigned, id: "provisioning", name: "Provisioning workspace", directory: "/provisioning", sandbox: "absent", setup: { ...setup, provisioning: true } },
    { ...assigned, id: "failed", name: "Failed workspace", directory: "/failed", sandbox: "failed", setup: { startedAt, state: "failed", provisioning: true } },
    { ...assigned, id: "ready", name: "Ready workspace", directory: "/ready", sandbox: "running" },
    { ...assigned, id: "stuck", name: "Stuck sandbox", directory: "/stuck", sandbox: "stuck" },
  ];
  const values = settingsSchema.parse({
    connections: [{ id: "lab", name: "Lab", gateway: true, controllerUrl: "https://gateway", tokenFile: "/token" }],
  });
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useSettings: () => ({ status: "ready", revision: "r", values }),
    useRpc: (rpc: unknown) => async () => {
      if (rpc === workspacesList) return { workspaces };
      assert.equal(rpc, controllerCheck);
      return { profiles: [{ id: "standard", label: "Standard", privileged: false }] };
    },
  } });
  const { SandboxScreen } = await import("../client/screen.js");
  const theme = { colors: new Proxy({}, { get: () => "#eeeeee" }) };
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(createElement(SandboxScreen as ElementType, { theme, layout: { compact: true } }));
  });
  t.after(async () => { await act(async () => view.unmount()); });

  const display = () => JSON.stringify(view.toJSON());
  assert.match(display(), /Pending sandbox.*?Provisioning sandbox/);
  assert.match(display(), /Checkout workspace.*?Updating checkout/);
  assert.match(display(), /Setup workspace.*?Setting up/);
  assert.match(display(), /Provisioning workspace.*?Provisioning sandbox/);
  assert.match(display(), /Failed workspace.*?Sandbox provisioning failed.*?Retry provisioning/);
  assert.match(display(), /Ready workspace.*?Sandbox ready/);
  assert.match(display(), /Stopped sandbox.*No sandbox.*Change profile for Stopped sandbox/);
  assert.match(display(), /Stop sandbox for Pending sandbox/);
  assert.match(display(), /Stuck stopping, ask an administrator/);
  assert.doesNotMatch(display(), /PPM daemon|Enable sandbox|Stop sandbox for Stuck sandbox/);

  workspaces = [daemon];
  const refresh = view.root.findAllByType("button" as ElementType).find((button) =>
    button.findAllByType("text" as ElementType).some((label) => label.children.includes("Refresh status")));
  assert.ok(refresh);
  await act(async () => refresh.props.onPress());
  assert.match(display(), /No sandbox workspaces on this host/);
  assert.doesNotMatch(display(), /PPM daemon|role":"table"/);
});
