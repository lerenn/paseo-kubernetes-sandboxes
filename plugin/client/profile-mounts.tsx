import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { readProfileMounts, setProfileMount } from "../shared/contracts.js";
import { Button, type Theme } from "./components.js";

const accessLabel = (access: "ro" | "rw") => access === "ro" ? "Read-only" : "Read-write";

export function ProfileMounts({ theme, connectionId, connectionName, profile, label, revision }: {
  theme: Theme;
  connectionId: string;
  connectionName: string;
  profile: string;
  label: string;
  revision: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const read = useRpc(readProfileMounts);
  const set = useRpc(setProfileMount);
  const cache = useQueryClient();
  const target = { connectionId, profile };
  const queryKey = ["paseo-sandboxes.profile-mounts", revision, connectionId, profile];
  const query = useQuery({ queryKey, queryFn: () => read(target), enabled: expanded, retry: false });
  const update = useMutation({
    mutationFn: (change: { id: string; enabled: boolean; revision: string }) => set({ ...target, ...change }),
    onSuccess: async (mounts) => {
      await cache.cancelQueries({ queryKey, exact: true });
      cache.setQueryData(queryKey, mounts);
    },
  });
  const mounts = query.data;
  const text = { color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 21 };
  const heading = { ...text, color: theme.colors.foreground, fontWeight: "600" as const };
  const border = { borderTopWidth: 1, borderColor: theme.colors.border, paddingTop: 10, gap: 4 };
  return (
    <View style={border}>
      <Button theme={theme} label={`${expanded ? "Hide" : "Show"} mounts · ${label} via ${connectionName}`}
        disabled={update.isPending} onPress={() => setExpanded(!expanded)} />
      {expanded && (
        <View style={{ gap: 8 }}>
          {query.isPending && <Text style={text}>Loading mounts…</Text>}
          {query.isError && <Text role="alert" style={text}>{query.error.message}</Text>}
          {update.isError && <Text role="alert" style={text}>{update.error.message}</Text>}
          <Button theme={theme} label="Refresh mounts" disabled={query.isFetching || update.isPending}
            onPress={() => { update.reset(); void query.refetch(); }} />
          {mounts && (
            <>
              {mounts.required.map((mount, index) => (
                <View key={`${mount.container}:${mount.destination}:${index}`} style={border}>
                  <Text style={heading}>{mount.label} · Required · {accessLabel(mount.access)} · {mount.container}</Text>
                  <Text style={text}>Source {mount.source}</Text>
                  <Text style={text}>{mount.mapping ? "Destination base" : "Destination"} {mount.destination}</Text>
                  {mount.mapping && <Text style={text}>The controller resolves this mapping for each workspace or project.</Text>}
                </View>
              ))}
              {mounts.optional.map((mount) => (
                <View key={mount.id} style={border}>
                  <Text style={heading}>{mount.id} · {mount.enabled ? "Enabled" : "Available"} · {accessLabel(mount.access)}</Text>
                  <Text style={text}>Source PVC {mount.claimName}:/{mount.subPath}</Text>
                  <Text style={text}>Destination {mount.mountPath}</Text>
                  {mounts.editable && (
                    <Button theme={theme} label={mount.enabled ? "Remove mount" : "Add mount"}
                      accessibilityLabel={`${mount.enabled ? "Remove" : "Add"} mount ${mount.id}`}
                      disabled={update.isPending || query.isFetching || query.isError}
                      onPress={() => update.mutate({ id: mount.id, enabled: !mount.enabled, revision: mount.revision })} />
                  )}
                </View>
              ))}
              {mounts.optional.length === 0 && <Text style={text}>No optional mounts are approved for this profile.</Text>}
              {mounts.editable && <Text style={text}>Mount edits apply to new pods. Assigned pods use their current mounts until recreation.
                {mounts.warm ? " The controller replaces unclaimed standbys for this profile." : ""}</Text>}
            </>
          )}
        </View>
      )}
    </View>
  );
}
