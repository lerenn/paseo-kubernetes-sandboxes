import { executionChoice, executionKey } from "../shared/execution.js";
import { isConfigured, type Configuration } from "../shared/settings.js";
import type { profiles } from "./controller.js";

export async function workspaceCreationExecution(
  config: Configuration,
  metadata: Readonly<Record<string, unknown>> | undefined,
  discover: typeof profiles,
) {
  const explicit = metadata?.[executionKey];
  const raw = explicit === undefined ? config.defaultExecution : explicit;
  if (raw === null && explicit === undefined) return;

  const choice = executionChoice.safeParse(raw);
  if (!choice.success) throw new Error("Select a valid Execution option for this host.");
  const label = explicit === undefined ? "Default Execution" : "Selected Execution";
  if (choice.data === "local") {
    if (config.requireSandboxProfile) {
      throw new Error(`${label} cannot use Local. This host requires a sandbox profile. Select one in Execution.`);
    }
    return choice.data;
  }

  const { connectionId, profile, privileged } = choice.data;
  const gateway = config.connections.find((connection) => connection.id === connectionId && isConfigured(connection));
  if (!gateway) throw new Error(`${label} Gateway is unavailable on this host. Choose an option in Execution.`);
  const allowed = await discover(gateway, 5_000).catch(() => {
    throw new Error(`${label} profiles could not be checked. Retry or choose an option in Execution.`);
  });
  if (!allowed.some((option) => option.id === profile && option.privileged === privileged)) {
    throw new Error(`${label} profile is unavailable or its privilege changed. Choose an option in Execution.`);
  }
  return choice.data;
}
