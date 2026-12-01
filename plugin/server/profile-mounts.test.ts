import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type ElementType } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readProfileMounts, setProfileMount } from "../shared/contracts.js";

test("mounts show required paths and approved add and remove controls with recreation timing", async (t) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const required = [{ label: "Session state", source: "PVC session-state:/state",
    destination: "/home/paseo/.paseo", container: "main", access: "rw", mapping: true }];
  const optional = { id: "samples", claimName: "data", subPath: "fixtures", mountPath: "/home/paseo/mounts/fixtures",
    access: "ro", revision: "a".repeat(64) };
  const target = { connectionId: "lab", profile: "standard" };
  const secondary = { connectionId: "other", profile: "standard" };
  const third = { connectionId: "lab", profile: "large" };
  const rows = [target, secondary, third].map(({ connectionId, profile }) => ({
    connection: { id: connectionId, name: connectionId },
    profile: { id: profile, label: profile },
  }));
  let enabled = false;
  let editable = true;
  let attempted = 0;
  let fail = false;
  const snapshot = () => ({ required, optional: [{ ...optional, enabled }], editable, warm: true });
  const reads: unknown[] = [];
  let releaseSecondary!: (value: ReturnType<typeof snapshot>) => void;
  const delayedSecondary = new Promise<ReturnType<typeof snapshot>>((resolve) => { releaseSecondary = resolve; });
  t.mock.module("react-native", { namedExports: { Text: "text", View: "view", Pressable: "button", StyleSheet: { create: (styles: unknown) => styles } } });
  t.mock.module("@getpaseo/plugin/client/ui", { namedExports: { Icon: "icon", TextInput: "input", ScrollView: "scroll", SettingsSelect: "select" } });
  t.mock.module("@getpaseo/plugin/client", { namedExports: {
    useRpc: (contract: unknown) => async (request: unknown) => {
      if (contract === readProfileMounts) {
        reads.push(request);
        if ((request as typeof target).connectionId === secondary.connectionId) return delayedSecondary;
        if ((request as typeof target).profile === third.profile) {
          return { ...snapshot(), required: [{ ...required[0], label: "Large workspace" }], optional: [], editable: false };
        }
        assert.deepEqual(request, target);
      }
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
    createElement(ProfileMounts as ElementType, { key: revision, rows, theme, revision }));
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
  await settled(/Session state.*Read-write.*Required/);
  assert.deepEqual(reads, [target]);
  const locked = view.root.findAllByType("button" as ElementType).find(({ props }) =>
    props.accessibilityLabel === "Mount Session state is required and locked");
  assert.ok(locked);
  assert.equal(locked.props.disabled, true);
  const table = view.root.findByProps({ role: "table" });
  assert.equal(table.findAllByProps({ role: "row" }).length, 3);
  assert.equal(table.findAllByProps({ role: "columnheader" }).length, 7);
  const scroll = view.root.findByType("scroll" as ElementType);
  assert.equal(scroll.props.horizontal, true);
  assert.equal(scroll.props.style.minWidth, 0);
  assert.equal(scroll.props.contentContainerStyle.flexGrow, 1);
  assert.equal(scroll.findByProps({ role: "table" }), table);
  assert.equal(scroll.findAllByType("select" as ElementType).length, 0);
  assert.match(display(), /Base: \/home\/paseo\/\.paseo/);
  assert.match(display(), /Optional · Available/);
  const select = async (index: number) => {
    const picker = view.root.findByType("select" as ElementType);
    await act(async () => picker.props.onValueChange(picker.props.options[index].value));
  };
  await select(1);
  await settled(/Loading mounts/);
  assert.doesNotMatch(display(), /Session state|Add mount samples/);
  await select(2);
  await settled(/Large workspace/);
  assert.deepEqual(reads, [target, secondary, third]);
  await act(async () => releaseSecondary({
    ...snapshot(), required: [{ ...required[0], label: "Late response" }],
  }));
  assert.match(display(), /Large workspace/);
  assert.doesNotMatch(display(), /Late response|Add mount samples/);
  await select(0);
  await settled(/Session state/);
  assert.match(display(), /PVC session-state.*\/home\/paseo\/\.paseo/);
  assert.match(display(), /Read-only/);
  assert.match(display(), /Assigned pods use their current mounts until recreation/);
  assert.match(display(), /replaces unclaimed warm pods/);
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

  const previousReads = reads.length;
  await press("Refresh mounts");
  await settled(/Session state/);
  assert.deepEqual(reads.slice(previousReads), [target]);

  editable = false;
  await act(async () => view.update(render("new")));
  await settled(/Session state/);
  assert.doesNotMatch(display(), /Add mount samples|Remove mount samples/);
});
