import { useCallback, useEffect } from "react";
import { useNewWorkspace, useRpc, useSettings } from "@getpaseo/plugin/client";
import { Combobox } from "@getpaseo/plugin/client/ui";
import { executionOptions, prepareCheckout } from "../shared/contracts.js";
import { executionChoice, executionKey } from "../shared/execution.js";
import { sandboxSettings } from "../shared/settings.js";
import { useSelectedExecution } from "./use-selected-execution.js";

export function ExecutionField() {
  const workspace = useNewWorkspace();
  const options = useRpc(executionOptions);
  const prepare = useRpc(prepareCheckout);
  const projectId = workspace.isolation === "worktree" ? workspace.project?.id : undefined;
  const baseRef = workspace.baseRef?.type === "branch" ? workspace.baseRef.name : undefined;
  const settings = useSettings(sandboxSettings);
  const config = settings.status === "ready" ? settings.values : undefined;
  const raw = workspace.metadata[executionKey];
  const preference = raw === undefined ? config?.defaultExecution : undefined;
  const saved = executionChoice.safeParse(raw);
  const selected = saved.success ? saved.data : preference ?? undefined;
  // Tell the daemon which project, base and Execution this draft targets so a checkout (and a warm pod) is ready.
  const target = selected === "local" ? "local" : selected ? JSON.stringify([selected.connectionId, selected.profile]) : undefined;
  useEffect(() => {
    if (!projectId || !baseRef) return;
    const execution = target === "local" ? "local" as const : target
      ? (([connectionId, profile]: string[]) => ({ connectionId: connectionId!, profile: profile! }))(JSON.parse(target))
      : undefined;
    const timer = setTimeout(() => {
      void prepare({ projectId, ref: baseRef, ...(execution && { execution }) }).catch(() => undefined);
    }, 250);
    return () => clearTimeout(timer);
  }, [prepare, workspace.host.id, projectId, baseRef, target]);
  const connectionId = selected && selected !== "local" ? selected.connectionId : undefined;
  const revision = settings.status === "ready" ? settings.revision : null;
  const load = useCallback(() => options({ connectionId }), [options, connectionId, revision]);
  const { value, data } = useSelectedExecution(workspace.host.id, selected, load);
  const unavailable = preference === "local"
    ? config?.requireSandboxProfile
    : preference && data && !data.profiles.some(({ id, privileged }) =>
      data.connectionId === preference.connectionId && id === preference.profile && privileged === preference.privileged);

  const search = useCallback(async ({ query }: { query: string }) => {
    const { localAllowed, profiles, connectionId, error } = await options({});
    const items = [
      ...(localAllowed ? [{
        id: "local", label: "Local", description: `Runs on ${workspace.host.label}`, selection: "local" as const,
      }] : []),
      ...(connectionId ? profiles.map((profile) => ({
        id: `profile:${profile.id}`,
        label: profile.label,
        description: profile.description,
        selection: { connectionId, profile: profile.id, privileged: profile.privileged },
      })) : []),
    ].filter((item) => item.label.toLowerCase().includes(query.trim().toLowerCase()));
    if (error && !localAllowed) throw new Error(error);
    if (error) return [...items, { id: "unavailable", label: error, selection: null }];
    return items;
  }, [options, workspace.host.label]);

  return (
    <Combobox
      title="Execution"
      icon="Server"
      value={value && unavailable ? { ...value, label: `${value.label} (default unavailable)` } : value}
      search={search}
      onSelect={async ({ item }) => {
        if (!item.selection) throw new Error(item.label);
        await workspace.setMetadata({ [executionKey]: item.selection });
      }}
    />
  );
}
