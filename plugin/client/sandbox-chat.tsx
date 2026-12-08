import { useState } from "react";
import { Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { readSandboxChat, submitSandboxChat } from "../shared/contracts.js";
import { Button, Card } from "./components.js";

export function SandboxChat({ workspaceId, title, host, theme, navigation, onClose }: Pick<PluginScreenProps, "host" | "theme" | "navigation"> & {
  workspaceId: string;
  title: string;
  onClose(): void;
}) {
  const read = useRpc(readSandboxChat);
  const submit = useRpc(submitSandboxChat);
  const [prompt, setPrompt] = useState("");
  const [newChat, setNewChat] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const status = useQuery({
    queryKey: ["kubernetes-sandbox", "sandbox-chat", host.id, workspaceId],
    queryFn: () => read({ workspaceId }),
    refetchInterval: (query) => ["waiting", "starting"].some((state) => state === query.state.data?.state) ? 2_000 : false,
  });
  const job = status.data;
  const editing = status.isSuccess && (!job || ((job.state === "ready" || (job.state === "uncertain" && job.agentId)) && newChat));
  async function send(request: { prompt: string; previousId?: string } | { retryId: string }) {
    setBusy(true);
    setError(undefined);
    try {
      await submit({ workspaceId, request });
      setPrompt("");
      setNewChat(false);
      await status.refetch();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The launch could not be saved.");
      await status.refetch();
    } finally { setBusy(false); }
  }
  return <Card theme={theme} icon="MessageSquare" title="Start sandboxed chat" description={title}>
    {editing && <TextInput value={prompt} onChangeText={setPrompt} placeholder="First message to Codex" accessibilityLabel="First message to Codex"
      multiline maxLength={64_000} editable={!busy} style={{ minHeight: 96, textAlignVertical: "top" }} />}
    {!editing && job?.state === "waiting" && <Text style={{ color: theme.colors.foreground }}>Waiting for workspace</Text>}
    {job?.state === "starting" && <Text style={{ color: theme.colors.foreground }}>Starting Codex</Text>}
    {status.isPending && <Text style={{ color: theme.colors.foreground }}>Checking launch status…</Text>}
    {(error || job?.error || status.error) && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>
      {error || job?.error || status.error?.message}
    </Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {editing && <Button theme={theme} label="Start chat" primary disabled={busy || !prompt.trim()}
        onPress={() => void send({ prompt, previousId: job?.id })} />}
      {job?.state === "failed" && <Button theme={theme} label="Retry launch" disabled={busy} onPress={() => void send({ retryId: job.id })} />}
      {!editing && job?.agentId && navigation && <Button theme={theme} label="Open chat" primary
        onPress={() => navigation.openAgent({ serverId: host.id, agentId: job.agentId! })} />}
      {!editing && (job?.state === "ready" || (job?.state === "uncertain" && job.agentId)) && <Button theme={theme} label="New chat" onPress={() => setNewChat(true)} />}
      {job?.state === "uncertain" && !job.agentId && <Button theme={theme} label="Check for chat" onPress={() => void status.refetch()} />}
      {job?.state === "uncertain" && !job.agentId && navigation && <Button theme={theme} label="Open workspace"
        onPress={() => navigation.openWorkspace({ serverId: host.id, workspaceId })} />}
      <Button theme={theme} label="Close" disabled={busy} onPress={onClose} />
    </View>
  </Card>;
}
