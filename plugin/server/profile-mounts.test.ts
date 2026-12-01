import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readProfileMounts, setProfileMount } from "../shared/contracts.js";

test("mounts show required paths and approved add and remove controls with recreation timing", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const required = [{ label: "Session state", source: "PVC session-state:/state",
    destination: "/home/paseo/.paseo", container: "main", access: "rw" }];
  const optional = { id: "samples", claimName: "data", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures",
    access: "ro", revision: "a".repeat(64) };
  const target = { connectionId: "lab", profile: "standard" };
  let enabled = false;
  let editable = true;
  let attempted = 0;
  let fail = false;
  const snapshot = () => ({ required, optional: [{ ...optional, enabled }], editable, warm: true });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button" } });
  t.mock.module("@getpaseo/plugin/client/ui", { namedExports: { Icon: "icon", TextInput: "input" } });
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useRpc: (contract: unknown) => async (request: unknown) => {
      if (contract === readProfileMounts) assert.deepEqual(request, target);
      if (contract === setProfileMount) {
        attempted++;
        assert.deepEqual(request, { ...target, id: optional.id, enabled: !enabled, revision: optional.revision });
        if (fail) throw new Error("Mount changed. Refresh.");
        enabled = !enabled;
      }
      return snapshot();
    },
  } });
  const { ProfileMounts } = await import("../client/profile-mounts.js");
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  const theme = { colors: new Proxy({}, { get: () => "#eeeeee" }) };
  let view!: ReactTestRenderer;
  const render = (revision: string) => createElement(QueryClientProvider, { client },
    createElement(ProfileMounts as ElementType, { ...target, connectionName: "Lab", label: "Standard", theme, revision }));
  const press = async (label: string) => {
    const button = view.root.findAllByType("button" as ElementType).find(({ props, children }) =>
      props.accessibilityLabel === label || JSON.stringify(children.map((child) =>
        typeof child === "string" ? child : child.props.children)).includes(label));
    assert.ok(button, label);
    await act(async () => { button.props.onPress(); });
  };
  const display = () => JSON.stringify(view.toJSON());
  const settled = async (pattern: RegExp) => {
    for (let attempt = 0; attempt < 30 && !pattern.test(display()); attempt++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
    }
    assert.match(display(), pattern);
  };
  await act(async () => { view = create(render("initial")); });
  t.after(async () => { await act(async () => view.unmount()); client.clear(); });
  await press("Show mounts");
  await settled(/Session state.*Required.*Read-write/);
  assert.match(display(), /PVC session-state.*\/home\/paseo\/\.paseo/);
  assert.match(display(), /Read-only/);
  assert.match(display(), /Assigned pods use their current mounts until recreation/);
  assert.match(display(), /replaces unclaimed standbys/);
  assert.doesNotMatch(display(), /Remove mount Session state/);

  await press("Add mount samples");
  await settled(/Remove mount samples/);
  assert.equal(attempted, 1);
  fail = true;
  await press("Remove mount samples");
  await settled(/Mount changed\. Refresh/);
  assert.match(display(), /Remove mount samples/);
  fail = false;
  await press("Remove mount samples");
  await settled(/Add mount samples/);

  editable = false;
  await act(async () => view.update(render("new")));
  await settled(/Session state/);
  assert.doesNotMatch(display(), /Add mount samples|Remove mount samples/);
});
