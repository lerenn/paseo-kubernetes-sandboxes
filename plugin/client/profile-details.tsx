import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { displayLabel, type SandboxProfile } from "../shared/contracts.js";
import type { Configuration, NamedConnection } from "../shared/settings.js";
import { Badge, Button, Choice, type Theme } from "./components.js";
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

const containerName = ({ kind, name }: { kind: string; name: string }) =>
  kind === "main" ? "Main" : kind === "init" ? `Init (${name})`
    : name === "docker" ? "Docker sidecar" : name === "mcp-relay" ? "MCP relay" : `Sidecar (${name})`;
const quantity = (request?: string, limit?: string) => `${request ?? "—"} / ${limit ?? "—"}`;

export function ProfilePage({ theme, rows, config, revision, disabled, defaultPicker, onRefresh }: {
  theme: Theme;
  rows: Row[];
  config: Configuration;
  revision: string | null;
  disabled: boolean;
  defaultPicker: ReactNode;
  onRefresh(): void;
}) {
  const [selection, setSelection] = useState<string | undefined>(recall);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const selected = rows.find((row) => keyOf(row) === selection) ?? rows.find((row) => isDefault(row, config)) ?? rows[0];
  if (!selected) return null;
  const { connection, profile } = selected;
  const text = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const strong = { color: theme.colors.foreground, fontSize: 13, lineHeight: 19 };
  const heading = { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const };
  const border = { borderColor: theme.colors.border };
  const optionLabel = (row: Row) =>
    `${displayLabel(row.profile)}${config.connections.length > 1 ? ` · ${row.connection.name}` : ""}`;
  const controller = profile.controller ?? connection.name;

  return (
    <View style={styles.page}>
      <View style={styles.controls}>
        {rows.length > 1 && <View style={styles.section}>
          <Text style={heading}>Profile</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Profile, ${optionLabel(selected)}`}
            accessibilityState={{ expanded: pickerOpen, disabled }}
            disabled={disabled}
            onPress={() => setPickerOpen(!pickerOpen)}
            style={[styles.profileTrigger, border, { opacity: disabled ? 0.45 : 1 }]}
          >
            <Text style={[heading, styles.profileName]}>{optionLabel(selected)}</Text>
            <Icon name="ChevronDown" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
          {pickerOpen && <View accessibilityRole="radiogroup" accessibilityLabel="Profile">
            {rows.map((row) => {
              const key = keyOf(row);
              return <Choice key={key} theme={theme} role="radio" label={optionLabel(row)}
                checked={row === selected} disabled={disabled} onChange={() => {
                  setPickerOpen(false);
                  setSelection(key);
                  remember(key);
                }} />;
            })}
          </View>}
        </View>}
        <View style={styles.toolbar}>
          <View style={styles.select}>{defaultPicker}</View>
          <View style={styles.refresh}>
            <Button theme={theme} label="Refresh" icon="RefreshCw" disabled={disabled}
              onPress={() => { onRefresh(); setRefreshToken((token) => token + 1); }} />
          </View>
        </View>
      </View>

      <View style={styles.section}>
        <View style={styles.titleRow}>
          <Text role="heading" style={[heading, { fontSize: 18 }]}>{displayLabel(profile)}</Text>
          <Text style={text}>{profile.id}</Text>
          {profile.privileged && <Badge theme={theme} label="Privileged" tone="warning" alignSelf="center" />}
        </View>
        <View style={styles.titleRow}>
          <Icon name="Server" size={14} color={theme.colors.foregroundMuted} />
          <Text style={text}>{controller === connection.name ? connection.name : `${controller} via ${connection.name}`}</Text>
        </View>
        {profile.description && profile.description !== "Kubernetes pod" && <Text style={text}>{profile.description}</Text>}
        {profile.privileged && <Text style={text}>Runs a privileged Docker daemon. Use only for trusted workspaces.</Text>}
      </View>

      <View style={styles.section}>
        <Text role="heading" style={heading}>Resources</Text>
        {profile.resources?.length ? (
          <ScrollView horizontal style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            <View role="table" accessibilityLabel={`${displayLabel(profile)} resources`} style={[styles.table, border]}>
              <View role="row" style={[styles.row, { backgroundColor: theme.colors.surface2 }]}>
                {["Container", "CPU", "RAM", "Ephemeral storage"].map((label, index) => (
                  <Text key={label} role="columnheader" style={[text, styles.header, index ? styles.resource : styles.container]}>
                    {label}{index ? " (request / limit)" : ""}
                  </Text>
                ))}
              </View>
              {profile.resources.map((container) => (
                <View key={`${container.kind}:${container.name}`} role="row" style={[styles.row, styles.divider, border]}>
                  <Text role="cell" style={[strong, styles.container]}>{containerName(container)}</Text>
                  {(["cpu", "memory", "ephemeral-storage"] as const).map((key) => (
                    <Text key={key} role="cell" style={[text, styles.resource]}>
                      {quantity(container.requests[key], container.limits[key])}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        ) : <Text style={text}>The controller reported no containers.</Text>}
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
  controls: { gap: 12 },
  profileTrigger: {
    width: "100%", minHeight: 40, flexDirection: "row", alignItems: "center",
    gap: 8, padding: 10, borderWidth: 1, borderRadius: 8,
  },
  profileName: { flex: 1, minWidth: 0 },
  toolbar: { flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: 12 },
  select: { flexBasis: 285, flexShrink: 1, minWidth: 0, maxWidth: "100%" },
  refresh: { paddingTop: 1 },
  section: { gap: 8 },
  titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  scroll: { flexGrow: 0, minWidth: 0 },
  scrollContent: { flexGrow: 1 },
  table: { flexGrow: 1, minWidth: 555, borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
  divider: { borderTopWidth: 1 },
  header: { fontWeight: "600" },
  container: { width: 140 },
  resource: { flex: 1, minWidth: 115 },
});
