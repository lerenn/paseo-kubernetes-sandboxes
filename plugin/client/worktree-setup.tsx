import { useState } from "react";
import { Text, View } from "react-native";
import type { WorkspaceSetup } from "../shared/contracts.js";
import { worktreeSetupEntry, type Configuration } from "../shared/settings.js";
import { Badge, Button, Card, Field, type Theme } from "./components.js";

type Entry = Configuration["worktreeSetup"][number];
const entrySchema = worktreeSetupEntry;

export const setupLabels: Record<WorkspaceSetup["state"], string> = {
  pending: "Setting up…",
  done: "Ready",
  failed: "Setup failed",
};

// The argv exactly as it runs: one quoted word per argument, no shell.
export const argvText = (command: readonly string[]) => command.map((word) => JSON.stringify(word)).join(" ");

function parseEntry(draft: { repository: string; command: string; profiles: string; timeout: string }) {
  let command: unknown;
  try {
    command = JSON.parse(draft.command);
  } catch {
    return { error: 'Enter the command as a JSON list of arguments, such as ["asdev", "worktree", "adopt"].' };
  }
  const profiles = draft.profiles.split(",").map((value) => value.trim()).filter(Boolean);
  const parsed = entrySchema.safeParse({
    repository: draft.repository,
    command,
    ...(profiles.length && { profiles }),
    ...(draft.timeout.trim() && { timeoutSeconds: Number(draft.timeout) }),
  });
  return parsed.success ? { entry: parsed.data } : { error: parsed.error.issues.map(({ path, message }) => `${path.join(".") || "entry"}: ${message}`).join("; ") };
}

export function WorktreeSetupCard({ theme, entries, disabled, onSave }: {
  theme: Theme;
  entries: readonly Entry[];
  disabled: boolean;
  onSave(entries: Entry[]): Promise<void>;
}) {
  const [draft, setDraft] = useState<{ repository: string; command: string; profiles: string; timeout: string } | null>(null);
  const text = { color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 21 };
  const result = draft && parseEntry(draft);
  return (
    <Card theme={theme} icon="Terminal" title="Worktree setup"
      description="A command run once in each new workspace of a repository, before anything runs in its sandbox.">
      <Text accessibilityRole="alert" style={[text, { color: theme.colors.statusWarning }]}>
        This runs repository code on the daemon, outside any sandbox, with the daemon user's Git credentials. Sandboxes of the same repository can move its branches, so it runs code they could have chosen: only add it for repositories whose sandboxes you trust like the daemon user, and prefer a command installed on the daemon over a script from the repository.
      </Text>
      {entries.length === 0 && !draft && <Text style={text}>No worktree setup is configured.</Text>}
      {entries.map((entry, index) => (
        <View key={`${entry.repository}-${index}`} style={{ gap: 6, borderTopWidth: index ? 1 : 0, borderColor: theme.colors.border, paddingTop: index ? 12 : 0 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>{entry.repository}</Text>
          <Text selectable style={[text, { fontFamily: "monospace" }]}>{argvText(entry.command)}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Badge theme={theme} label={entry.profiles?.length ? `Profiles: ${entry.profiles.join(", ")}` : "All sandbox profiles"} />
            <Badge theme={theme} label={`Times out after ${entry.timeoutSeconds} s`} />
          </View>
          <Button theme={theme} label="Remove" accessibilityLabel={`Remove the worktree setup of ${entry.repository}`} disabled={disabled}
            onPress={() => void onSave(entries.filter((_, i) => i !== index))} />
        </View>
      ))}
      {!draft && <Button theme={theme} label="Add worktree setup" disabled={disabled || entries.length >= 50}
        onPress={() => setDraft({ repository: "", command: "", profiles: "", timeout: "600" })} />}
      {draft && (
        <View style={{ gap: 12 }}>
          <Field theme={theme} label="Repository" value={draft.repository} disabled={disabled}
            placeholder="github.com/owner/repo" hint="Matched on the source checkout's origin, or its absolute path."
            onChange={(repository) => setDraft({ ...draft, repository })} />
          <Field theme={theme} label="Command" value={draft.command} disabled={disabled}
            placeholder='["asdev", "worktree", "adopt"]'
            hint="A JSON list of arguments; no shell. It runs in the new worktree with PASEO_WORKTREE_PATH and PASEO_SOURCE_CHECKOUT_PATH set."
            onChange={(command) => setDraft({ ...draft, command })} />
          <Field theme={theme} label="Profiles" value={draft.profiles} disabled={disabled}
            placeholder="standard/docker" hint="Comma-separated <connection>/<profile>; empty for every sandbox profile."
            onChange={(profiles) => setDraft({ ...draft, profiles })} />
          <Field theme={theme} label="Timeout (seconds)" value={draft.timeout} disabled={disabled}
            onChange={(timeout) => setDraft({ ...draft, timeout })} />
          {result?.entry && <Text selectable style={[text, { fontFamily: "monospace" }]}>Runs: {argvText(result.entry.command)}</Text>}
          {result?.error && draft.command && <Text style={[text, { color: theme.colors.statusDanger }]}>{result.error}</Text>}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button theme={theme} label="Cancel" disabled={disabled} onPress={() => setDraft(null)} />
            <Button theme={theme} label="Save worktree setup" primary disabled={disabled || !result?.entry}
              onPress={() => {
                if (!result?.entry) return;
                const entry = result.entry;
                void onSave([...entries, entry]).then(() => setDraft(null));
              }} />
          </View>
        </View>
      )}
    </Card>
  );
}
