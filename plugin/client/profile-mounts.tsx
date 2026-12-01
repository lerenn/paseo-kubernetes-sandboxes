import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readProfileMounts, setProfileMount, type SandboxProfile } from "../shared/contracts.js";
import type { NamedConnection } from "../shared/settings.js";
import { Button, type Theme } from "./components.js";

const columns = [
  ["mount", "Mount"],
  ["source", "Source"],
  ["destination", "Destination"],
  ["access", "Access"],
  ["container", "Container"],
  ["requirement", "Requirement"],
  ["actions", "Actions"],
] as const;

const accessLabel = (access: "ro" | "rw") => access === "ro" ? "Read-only" : "Read-write";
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

function MountDetails({ theme, revision, target }: {
  theme: Theme;
  revision: string | null;
  target: { connectionId: string; profile: string };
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
  const text = { color: theme.colors.foregroundMuted, fontSize: 13 };
  const border = { borderColor: theme.colors.border };

  const rows = [
    ...(mounts?.required.map((mount, index) => ({
      key: `required:${index}`,
      mount: mount.label,
      source: mount.source,
      destination: mount.mapping ? `Base: ${mount.destination}` : mount.destination,
      access: accessLabel(mount.access),
      container: mount.container,
      requirement: mount.link ? "Required · Linked" : "Required",
      actions: (
        <Button theme={theme} label="Locked" icon="Lock" disabled
          accessibilityLabel={`Mount ${mount.label} is required and locked`} onPress={() => {}} />
      ),
    })) ?? []),
    ...(mounts?.optional.map((mount) => ({
      key: `optional:${mount.id}`,
      mount: mount.id,
      source: `PVC ${mount.claimName}:/${mount.subPath}`,
      destination: mount.mountPath,
      access: accessLabel(mount.access),
      container: "main",
      requirement: mount.enabled ? "Optional · Enabled" : "Optional · Available",
      actions: mounts.editable && (
        <Button theme={theme} label={mount.enabled ? "Remove mount" : "Add mount"}
          accessibilityLabel={`${mount.enabled ? "Remove" : "Add"} mount ${mount.id}`}
          disabled={update.isPending || query.isFetching || query.isError}
          onPress={() => update.mutate({ id: mount.id, enabled: !mount.enabled, revision: mount.revision })} />
      ),
    })) ?? []),
  ];

  return (
    <View style={styles.section}>
      <View style={styles.refresh}>
        <Button theme={theme} label="Refresh mounts" disabled={query.isFetching || update.isPending}
          onPress={() => { update.reset(); void query.refetch(); }} />
      </View>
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
              {rows.map((row) => (
                <View key={row.key} role="row" style={[styles.row, styles.divider, border]}>
                  {columns.map(([key]) => key === "actions" ? (
                    <View key={key} role="cell" style={styles.actions}>{row.actions}</View>
                  ) : (
                    <Text key={key} role="cell" style={[text, styles[key], key === "mount" && { color: theme.colors.foreground }]}>
                      {row[key]}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
          {mounts.required.some(({ mapping }) => mapping) &&
            <Text style={text}>The controller resolves base destinations for each workspace or project.</Text>}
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
  mount: { flex: 1, minWidth: 100 },
  source: { flex: 1.5, minWidth: 145 },
  destination: { flex: 1.5, minWidth: 160 },
  access: { width: 82 },
  container: { flex: 1, minWidth: 76 },
  requirement: { width: 120 },
  actions: { width: 136 },
});
