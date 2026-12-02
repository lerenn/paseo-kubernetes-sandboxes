import { useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readProfileMounts, setProfileMount, type SandboxProfile } from "../shared/contracts.js";
import type { NamedConnection } from "../shared/settings.js";
import { Button, type Theme } from "./components.js";

// Daemon → sandbox paths, grouped: a group with more than one mount collapses into a summary row.
type Item = {
  key: string; group: string; name: string; daemon: string; sandbox: string; readOnly: boolean; container: string;
  requirement: string; locked: boolean; actions: ReactNode;
};
const groupOrder = (group: string) => group === "Workspace" ? 0 : group === "Other" ? 2 : group === "Internal" ? 3 : 1;
export function groupMounts(items: Item[], showInternal: boolean) {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    if (item.group === "Internal" && !showInternal) continue;
    groups.set(item.group, [...groups.get(item.group) ?? [], item]);
  }
  return [...groups].sort(([a], [b]) => groupOrder(a) - groupOrder(b) || a.localeCompare(b, "en"));
}
export const summary = (items: Item[]) => {
  const readOnly = items.filter(({ readOnly }) => readOnly).length;
  return `${items.length} mounts${readOnly ? ` · ${readOnly} read-only` : ""}`;
};

const mountQueryKey = (revision: string | null, connectionId: string, profile: string) =>
  ["paseo-sandboxes.profile-mounts", revision, connectionId, profile];

export function ProfileMounts({ theme, rows, revision }: {
  theme: Theme;
  rows: { connection: NamedConnection; profile: SandboxProfile }[];
  revision: string | null;
}) {
  const [selection, setSelection] = useState<string>();
  const choices = rows.map(({ connection, profile }) => ({
    value: JSON.stringify([connection.id, profile.id]),
    label: `${profile.label} (${profile.id}) via ${connection.name}`,
    target: { connectionId: connection.id, profile: profile.id },
  }));
  const selected = choices.find(({ value }) => value === selection) ?? choices[0];

  const writing = useIsMutating({ mutationKey: ["paseo-sandboxes.profile-mounts", revision] }) > 0;

  return selected && (
    <View style={styles.section}>
      <SettingsSelect label="Profile" value={selected.value} options={choices}
        disabled={writing} onValueChange={setSelection} />
      <MountDetails key={selected.value} theme={theme} revision={revision} target={selected.target} />
    </View>
  );
}

// The selected profile's mounts. Embedded in the profile page (refreshToken given), it has no
// refresh button of its own and refetches when the page refreshes.
export function MountDetails({ theme, revision, target, refreshToken }: {
  theme: Theme;
  revision: string | null;
  target: { connectionId: string; profile: string };
  refreshToken?: number;
}) {
  const read = useRpc(readProfileMounts);
  const set = useRpc(setProfileMount);
  const cache = useQueryClient();
  const queryKey = mountQueryKey(revision, target.connectionId, target.profile);
  const query = useQuery({ queryKey, queryFn: () => read(target), retry: false });
  const update = useMutation({
    mutationKey: queryKey,
    mutationFn: (change: { id: string; enabled: boolean; revision: string }) => set({ ...target, ...change }),
    onSuccess: async (mounts) => {
      await cache.cancelQueries({ queryKey, exact: true });
      cache.setQueryData(queryKey, mounts);
    },
  });
  const mounts = query.data;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (refreshToken) { update.reset(); void query.refetch(); }
  }, [refreshToken]);
  const [showInternal, setShowInternal] = useState(false);
  const text = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const border = { borderColor: theme.colors.border };

  const items: Item[] = [
    ...(mounts?.required.map((mount, index) => ({
      key: `required:${index}`,
      group: mount.group ?? "Other",
      name: mount.name ?? mount.label,
      // Older controllers only send backend details.
      daemon: mount.daemon ?? (mount.kind ? "" : mount.source),
      sandbox: mount.sandbox ?? mount.destination,
      readOnly: mount.access === "ro",
      container: mount.container,
      requirement: mount.link ? "Required · Linked" : "Required",
      locked: true,
      actions: (
        <Button theme={theme} label="Locked" icon="Lock" disabled
          accessibilityLabel={`Mount ${mount.label} is required and locked`} onPress={() => {}} />
      ),
    })) ?? []),
    ...(mounts?.optional.map((mount) => ({
      key: `optional:${mount.id}`,
      group: mount.group ?? "Other",
      name: mount.id,
      daemon: "(cluster storage)",
      sandbox: mount.mountPath,
      readOnly: mount.access === "ro",
      container: "main",
      requirement: mount.enabled ? "Optional · Enabled" : "Optional · Available",
      locked: false,
      actions: mounts.editable && (
        <Button theme={theme} label={mount.enabled ? "Remove mount" : "Add mount"}
          accessibilityLabel={`${mount.enabled ? "Remove" : "Add"} mount ${mount.id}`}
          disabled={update.isPending || query.isFetching || query.isError}
          onPress={() => update.mutate({ id: mount.id, enabled: !mount.enabled, revision: mount.revision })} />
      ),
    })) ?? []),
  ];
  const groups = groupMounts(items, showInternal);
  const showContainer = groups.some(([, members]) => members.some(({ container }) => container !== "main"));
  // Actions only when some mount can be added or removed; locked mounts show the lock in Requirement.
  const showActions = groups.some(([, members]) => members.some(({ locked, actions }) => !locked && actions));
  const columns = [["group", "Group"], ["name", "Mount"], ["daemon", "Daemon"], ["sandbox", "Sandbox"],
    ...(showContainer ? [["container", "Container"] as const] : []), ["requirement", "Requirement"],
    ...(showActions ? [["actions", "Actions"] as const] : [])] as const;
  // In a group mixing read-only and writable mounts, writable ones are tagged too.
  const mixed = new Set(groups.filter(([, members]) => members.some(({ readOnly }) => readOnly) &&
    members.some(({ readOnly }) => !readOnly)).map(([group]) => group));
  const path = (value: string, readOnly: boolean, key: string, group = "") => (
    <View key={key} role="cell" style={[styles.pathCell, styles[key as "daemon"]]}>
      {/* Wrap long paths only after a separator. */}
      <Text style={[text, styles.path, { color: theme.colors.foreground }]}>{value.replace(/\//g, "/\u200b")}</Text>
      {key === "sandbox" && (readOnly || mixed.has(group)) &&
        <Text style={[styles.tag, { color: theme.colors.foregroundMuted, borderColor: theme.colors.border }]}>{readOnly ? "read-only" : "writable"}</Text>}
    </View>
  );
  // In a group whose summary already says "Required" (locked), a member repeats only what differs.
  const row = (item: Item, label: string, underLockedGroup = false) => (
    <View key={item.key} role="row" style={[styles.row, styles.divider, border]}>
      {columns.map(([key]) => key === "actions" ? (
        <View key={key} role="cell" style={styles.actions}>{underLockedGroup && item.locked ? null : item.actions}</View>
      ) : key === "requirement" && underLockedGroup && item.locked ? (
        <Text key={key} role="cell" style={[text, styles[key]]}>{item.requirement.replace(/^Required( · )?/, "")}</Text>
      ) : key === "requirement" && item.locked ? (
        <View key={key} role="cell" style={[styles.requirement, styles.lock]}>
          <Icon name="Lock" size={13} color={theme.colors.foregroundMuted} />
          <Text style={text}>{item.requirement}</Text>
        </View>
      ) : key === "daemon" || key === "sandbox" ? path(item[key], item.readOnly, key, item.group) : (
        <Text key={key} role="cell" style={[text, styles[key], key === "name" && { color: theme.colors.foreground }]}>
          {key === "group" ? label : item[key]}
        </Text>
      ))}
    </View>
  );

  return (
    <View style={styles.section}>
      {refreshToken === undefined && <View style={styles.refresh}>
        <Button theme={theme} label="Refresh mounts" disabled={query.isFetching || update.isPending}
          onPress={() => { update.reset(); void query.refetch(); }} />
      </View>}
      {query.isPending && <Text style={text}>Loading mounts…</Text>}
      {query.isError && <Text role="alert" style={text}>{query.error.message}</Text>}
      {update.isError && <Text role="alert" style={text}>{update.error.message}</Text>}
      {mounts && (
        <>
          <ScrollView horizontal style={styles.scroll} contentContainerStyle={styles.content}>
            <View role="table" accessibilityLabel="Profile mounts" style={[styles.frame, border]}>
              <View role="row" style={[styles.row, { backgroundColor: theme.colors.surface2 }]}>
                {columns.map(([key, label]) => (
                  <Text key={key} role="columnheader" style={[text, styles.heading, styles[key]]}>{label}</Text>
                ))}
              </View>
              {groups.map(([group, members]) => {
                if (members.length === 1) return row(members[0]!, group);
                const open = expanded.has(group);
                const locked = members.every(({ locked }) => locked);
                const toggle = () => setExpanded((current) => {
                  const next = new Set(current);
                  if (open) next.delete(group); else next.add(group);
                  return next;
                });
                return [
                  <Pressable key={`group:${group}`} role="row" accessibilityRole="button" accessibilityState={{ expanded: open }}
                    accessibilityLabel={`${open ? "Collapse" : "Expand"} ${group} mounts`} onPress={toggle}
                    style={[styles.row, styles.divider, border, { backgroundColor: theme.colors.surface1 }]}>
                    {columns.map(([key]) => key === "actions" ? (
                      <View key={key} role="cell" style={styles.actions} />
                    ) : key === "requirement" && locked ? (
                      <View key={key} role="cell" style={[styles.requirement, styles.lock]} accessibilityLabel={`${group} mounts are required and locked`}>
                        <Icon name="Lock" size={13} color={theme.colors.foregroundMuted} />
                        <Text style={text}>Required</Text>
                      </View>
                    ) : (
                      <Text key={key} role="cell" style={[text, styles[key], key === "group" && { color: theme.colors.foreground, fontWeight: "600" }]}>
                        {key === "group" ? `${open ? "▾" : "▸"} ${group}` : key === "daemon" ? summary(members)
                          : key === "requirement" ? `${members.filter(({ locked }) => locked).length} required · ${members.filter(({ locked }) => !locked).length} optional` : ""}
                      </Text>
                    ))}
                  </Pressable>,
                  ...(open ? members.map((member) => row(member, "", locked)) : []),
                ];
              })}
            </View>
          </ScrollView>
          {items.some(({ group }) => group === "Internal") && (
            <View style={styles.refresh}>
              <Button theme={theme} label={showInternal ? "Hide internal mounts" : "Show internal mounts"}
                onPress={() => setShowInternal(!showInternal)} />
            </View>
          )}
          <Text style={text}>Daemon paths are on the Paseo host, sandbox paths in the workspace&apos;s pod. Placeholders such as &lt;worktree&gt; or &lt;repository&gt; stand for each workspace&apos;s own directory.</Text>
          {mounts.optional.length === 0 && <Text style={text}>No optional mounts are approved for this profile.</Text>}
          {mounts.editable && <Text style={text}>Mount edits apply to new pods. Assigned pods use their current mounts until recreation.
            {mounts.warm ? " The controller replaces unclaimed warm pods for this profile." : ""}</Text>}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { gap: 8, minWidth: 0 },
  refresh: { alignSelf: "flex-start" },
  scroll: { flexGrow: 0, minWidth: 0 },
  content: { flexGrow: 1 },
  frame: { flexGrow: 1, minWidth: 920, borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  divider: { borderTopWidth: 1 },
  heading: { fontWeight: "600" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  group: { width: 110 },
  name: { width: 170 },
  daemon: { flex: 1.6, minWidth: 180 },
  sandbox: { flex: 1.6, minWidth: 180 },
  lock: { flexDirection: "row", alignItems: "center", gap: 5 },
  pathCell: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 },
  // Paths have no spaces: let them wrap anywhere instead of overflowing the next column.
  path: { flexShrink: 1, minWidth: 0 },
  tag: { fontSize: 11, borderWidth: 1, borderRadius: 4, paddingHorizontal: 4 },
  container: { width: 110 },
  requirement: { width: 120 },
  actions: { width: 136 },
});
