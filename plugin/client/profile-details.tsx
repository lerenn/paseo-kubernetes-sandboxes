import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Icon, SettingsSelect } from "@getpaseo/plugin/client/ui";
import type { SandboxProfile } from "../shared/contracts.js";
import type { Configuration, NamedConnection } from "../shared/settings.js";
import { Badge, Button, type Theme } from "./components.js";
import { MountDetails } from "./profile-mounts.js";

type Row = { connection: NamedConnection; profile: SandboxProfile };
const keyOf = ({ connection, profile }: Row) => JSON.stringify([connection.id, profile.id]);
const storageKey = "paseo-sandboxes.selected-profile";

// The last selected profile, kept across visits (browser storage where available, else this session).
let remembered: string | undefined;
function recall() {
  try { return globalThis.localStorage?.getItem(storageKey) ?? remembered; } catch { return remembered; }
}
function remember(value: string) {
  remembered = value;
  try { globalThis.localStorage?.setItem(storageKey, value); } catch { /* not available */ }
}

const isDefault = (row: Row, config: Configuration) => {
  const current = config.defaultExecution;
  return Boolean(current && current !== "local" && current.connectionId === row.connection.id &&
    current.profile === row.profile.id && current.privileged === row.profile.privileged);
};

// The controller may append "(privileged)" to a label; this page shows a Privileged tag instead.
const displayLabel = ({ label, privileged }: SandboxProfile) => privileged ? label.replace(/\s*\(privileged\)$/i, "") : label;
const containerName = ({ kind, name }: { kind: string; name: string }) =>
  kind === "main" ? "Main" : kind === "init" ? `Init (${name})`
    : name === "docker" ? "Docker sidecar" : name === "mcp-relay" ? "MCP relay" : `Sidecar (${name})`;
const quantity = (request?: string, limit?: string) => `${request ?? "—"} / ${limit ?? "—"}`;

// One profile at a time: a page-level selector, then its overview, resources and mounts.
export function ProfilePage({ theme, rows, config, revision, disabled, onSetDefault, onRefresh }: {
  theme: Theme;
  rows: Row[];
  config: Configuration;
  revision: string | null;
  disabled: boolean;
  onSetDefault(value: Configuration["defaultExecution"]): void;
  onRefresh(): void;
}) {
  const [selection, setSelection] = useState<string | undefined>(recall);
  const [refreshToken, setRefreshToken] = useState(0);
  const selected = rows.find((row) => keyOf(row) === selection) ?? rows.find((row) => isDefault(row, config)) ?? rows[0];
  if (!selected) return null;
  const { connection, profile } = selected;
  const text = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const strong = { color: theme.colors.foreground, fontSize: 13, lineHeight: 19 };
  const heading = { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const };
  const border = { borderColor: theme.colors.border };
  const controller = profile.controller ?? connection.name;

  return (
    <View style={styles.page}>
      <View style={styles.toolbar}>
        <View style={styles.select}>
          <SettingsSelect label="Profile" value={keyOf(selected)} disabled={disabled}
            options={rows.map((row) => ({
              value: keyOf(row),
              label: `${displayLabel(row.profile)} · via Gateway (${row.connection.name})${row.profile.privileged ? " · Privileged" : ""}${isDefault(row, config) ? " · Default" : ""}`,
            }))}
            onValueChange={(value) => { setSelection(value); remember(value); }} />
        </View>
        <Button theme={theme} label={isDefault(selected, config) ? "Default" : "Set as default"} icon="Star"
          disabled={disabled || isDefault(selected, config)}
          onPress={() => onSetDefault({ connectionId: connection.id, profile: profile.id, privileged: profile.privileged })} />
        <Button theme={theme} label="Refresh" icon="RefreshCw" disabled={disabled}
          onPress={() => { onRefresh(); setRefreshToken((token) => token + 1); }} />
      </View>

      <View style={styles.section}>
        <Text role="heading" style={heading}>Overview</Text>
        <View style={styles.overview}>
          <View style={styles.titleRow}>
            <Text style={[strong, { fontSize: 16, fontWeight: "600" }]}>{displayLabel(profile)}</Text>
            <Text style={text}>{profile.id}</Text>
            {profile.privileged && <Badge theme={theme} label="Privileged" tone="warning" alignSelf="center" />}
          </View>
          {profile.description && <Text style={text}>{profile.description}</Text>}
          <View style={styles.titleRow}>
            <Icon name="Server" size={14} color={theme.colors.foregroundMuted} />
            <Text style={strong}>{controller}</Text>
            <Text style={text}>via Gateway {connection.name} ({connection.id})</Text>
          </View>
          <Text style={text}>{profile.privileged
            ? "Privileged: its pods run a privileged Docker daemon next to the workspace. Use it only for trusted workspaces."
            : "Unprivileged: no extra capabilities and the runtime's default seccomp profile."}</Text>
        </View>
      </View>

      <View style={styles.section}>
        <Text role="heading" style={heading}>Resources</Text>
        <View role="table" accessibilityLabel={`${displayLabel(profile)} resources`} style={[styles.table, border]}>
          <View role="row" style={[styles.row, { backgroundColor: theme.colors.surface2 }]}>
            {["Container", "CPU", "RAM", "Ephemeral storage"].map((label, index) => (
              <Text key={label} role="columnheader" style={[text, styles.header, index ? styles.resource : styles.container]}>
                {label}{index ? " (request / limit)" : ""}
              </Text>
            ))}
          </View>
          {(profile.resources ?? []).map((container) => (
            <View key={`${container.kind}:${container.name}`} role="row" style={[styles.row, styles.divider, border]}>
              <Text role="cell" style={[strong, styles.container]}>{containerName(container)}</Text>
              {(["cpu", "memory", "ephemeral-storage"] as const).map((key) => (
                <Text key={key} role="cell" style={[text, styles.resource]}>
                  {quantity(container.requests[key], container.limits[key])}
                </Text>
              ))}
            </View>
          ))}
          {!profile.resources?.length && (
            <View role="row" style={[styles.row, styles.divider, border]}>
              <Text role="cell" style={text}>The controller reported no containers.</Text>
            </View>
          )}
        </View>
      </View>

      <View style={styles.section}>
        <Text role="heading" style={heading}>Mounts</Text>
        <MountDetails key={keyOf(selected)} theme={theme} revision={revision} refreshToken={refreshToken}
          target={{ connectionId: connection.id, profile: profile.id }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { gap: 22, minWidth: 0 },
  toolbar: { flexDirection: "row", alignItems: "flex-end", flexWrap: "wrap", gap: 10 },
  select: { flexGrow: 1, minWidth: 280 },
  section: { gap: 10 },
  overview: { gap: 6 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  table: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  divider: { borderTopWidth: 1 },
  header: { fontWeight: "600" },
  container: { width: 170 },
  resource: { flex: 1, minWidth: 150 },
});
