import { executionChoice, type Configuration } from "./settings.js";

export { executionChoice };
export const executionKey = "kubernetes-sandbox.execution";

// Host settings retain precedence so existing controls can reassign or disable a created route.
export function withWorkspaceExecution(
  config: Configuration,
  entries: readonly { id: string; metadata?: Readonly<Record<string, unknown>> | null }[],
): Configuration {
  const assigned = new Set([...config.workspaces.map(({ id }) => id), ...config.localWorkspaces]);
  const workspaces = [...config.workspaces];
  for (const { id, metadata } of entries) {
    const choice = metadata?.[executionKey];
    if (assigned.has(id) || choice === undefined) continue;
    const route = executionChoice.parse(choice);
    if (route !== "local") workspaces.push({ id, ...route });
  }
  return { ...config, workspaces };
}

export function executionProfiles(
  profiles: readonly { id: string; label: string; privileged: boolean; clusterDisplayName?: string }[],
) {
  return profiles.map(({ id, label, privileged, clusterDisplayName }) => ({
    id,
    label: id === "docker" ? label.replace(/\s*\(privileged\)$/i, "") : label,
    privileged,
    description: clusterDisplayName
      ? `Runs on ${clusterDisplayName} Kubernetes cluster`
      : "Runs on a Kubernetes cluster",
  }));
}
