import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

test("one profile at a time: selector, default, overview, resources and its mounts", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button", StyleSheet: { create: (styles: unknown) => styles } } });
  t.mock.module("@getpaseo/plugin/client/ui", { namedExports: { Icon: "icon", TextInput: "input", ScrollView: "scroll", SettingsSelect: "select" } });
  const reads: unknown[] = [];
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useRpc: () => async (request: unknown) => { reads.push(request); return { required: [], optional: [], editable: false, warm: false }; },
  } });
  const { ProfilePage } = await import("../client/profile-details.js");
  const connection = { id: "lab", name: "Lab", controllerUrl: "https://g", tokenFile: "/t", gateway: true };
  const rows = [
    { connection, profile: { id: "standard", label: "Pod", privileged: false, description: "Default sandbox",
      resources: [{ kind: "main" as const, name: "main", requests: { cpu: "250m" }, limits: { cpu: "2", memory: "2Gi" } }] } },
    { connection, profile: { id: "docker", label: "Pod (+ Docker) (privileged)", privileged: true,
      resources: [{ kind: "main" as const, name: "main", requests: {}, limits: {} },
        { kind: "sidecar" as const, name: "docker", requests: { memory: "512Mi" }, limits: {} },
        { kind: "sidecar" as const, name: "mcp-relay", requests: {}, limits: {} }] } },
  ];
  let refreshes = 0;
  const config = (profile: string) => ({ connections: [connection], defaultExecution: { connectionId: "lab", profile, privileged: profile === "docker" } }) as never;
  const theme = { colors: new Proxy({}, { get: () => "#eeeeee" }) };
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  let view!: ReactTestRenderer;
  const render = (defaultProfile: string, shown = rows) => createElement(QueryClientProvider, { client }, createElement(ProfilePage as ElementType, {
    theme, rows: shown, config: config(defaultProfile), revision: "r", disabled: false,
    defaultPicker: createElement("text", {}, "Default for new workspaces"), onRefresh: () => { refreshes++; },
  }));
  // Paths carry zero-width break opportunities after each "/".
  const display = () => JSON.stringify(view.toJSON()).replace(/\u200b/g, "");
  const press = async (label: string) => {
    const button = view.root.findAllByType("button" as ElementType).find((node) =>
      JSON.stringify(node.findAllByType("text" as ElementType).map(({ children }) => children)).includes(label));
    assert.ok(button, label);
    await act(async () => { button.props.onPress(); });
  };
  await act(async () => { view = create(render("docker")); });
  t.after(async () => { await act(async () => view.unmount()); client.clear(); });

  const trigger = (label: string) => view.root.findAllByType("button" as ElementType)
    .find((node) => node.props.accessibilityLabel === `Profile, ${label}`);
  const select = trigger("Pod (+ Docker)");
  assert.ok(select);
  assert.equal(select.props.style[0].width, "100%");
  const selectedName = select.findByType("text" as ElementType);
  assert.deepEqual(selectedName.children, ["Pod (+ Docker)"]);
  assert.equal(selectedName.props.numberOfLines, undefined);
  const selectorRow = select.parent!;
  const [firstRow, secondRow] = selectorRow.parent!.children;
  assert.equal(firstRow, selectorRow);
  assert.ok(secondRow && typeof secondRow !== "string");
  assert.equal(secondRow.props.style.flexWrap, "wrap");
  assert.match(JSON.stringify(secondRow.findAllByType("text" as ElementType).map(({ children }) => children)),
    /Default for new workspaces.*Refresh/);

  assert.match(display(), /"Pod \(\+ Docker\)"/);
  assert.doesNotMatch(display(), /\(privileged\)/);
  assert.match(display(), /privileged Docker daemon/);
  assert.match(display(), /"Docker sidecar".*"512Mi \/ —"/);
  assert.match(display(), /"MCP relay"/);
  assert.doesNotMatch(display(), /Unset/);
  // Switching shows only that profile, and is remembered.
  await act(async () => select.props.onPress());
  const choices = view.root.findAllByType("button" as ElementType)
    .filter((node) => node.props.accessibilityRole === "radio");
  assert.deepEqual(choices.map((node) => node.props.accessibilityLabel), ["Pod", "Pod (+ Docker)"]);
  assert.equal(choices[1]!.props.accessibilityState.checked, true);
  await act(async () => choices[0]!.props.onPress());
  assert.equal(trigger("Pod")?.props.accessibilityState.expanded, false);
  assert.match(display(), /"Pod".*"standard".*"Default sandbox"/);
  assert.match(display(), /"Main".*"250m \/ 2"/);
  assert.doesNotMatch(display(), /Docker sidecar/);
  await act(async () => { view.update(createElement("view")); });
  await act(async () => { view.update(render("docker")); });
  assert.ok(trigger("Pod"));
  // A single profile needs no selector. Refresh still reloads its mounts.
  await act(async () => { view.update(render("standard", [rows[0]!])); });
  assert.equal(trigger("Pod"), undefined);
  assert.match(display(), /Default for new workspaces/);
  const before = reads.length;
  await press("Refresh");
  assert.equal(refreshes, 1);
  for (let i = 0; i < 10 && reads.length === before; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  assert.ok(reads.length > before, "mounts refetched");
  assert.equal(view.root.findAllByProps({ accessibilityLabel: "Refresh mounts" }).length, 0);
});
