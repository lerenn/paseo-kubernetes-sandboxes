import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  usePaseo, useRpc, useSettings, type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { displayLabel, executionOptions, workspaceLaunchStatus, type WorkspaceProgress } from "../shared/contracts.js";
import { launchLabel } from "./worktree-setup.js";
import { sandboxRestarts } from "../shared/contracts.js";
import { createRestartPoller, type Restart } from "./restart-poller.js";
import { executionChoice, executionKey } from "../shared/execution.js";
import { sandboxSettings } from "../shared/settings.js";

export const kubernetesIcon = {
  svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 20 6 22 15 16.5 22h-9L2 15l2-9z"/><circle cx="12" cy="12" r="5"/><path d="M12 12V5m0 7 5.5-4.4M12 12l6.8 1.6M12 12l3 6.3M12 12l-3 6.3M12 12l-6.8 1.6M12 12 6.5 7.6"/></svg>',
};

// Shared by every badge of a host: one call to that host's daemon per interval, whatever the number
// of workspaces shown.
type HostPoller = { read?: () => Promise<Record<string, Restart>>; poller: ReturnType<typeof createRestartPoller> };
const restartPollers = new Map<string, HostPoller>();
function restartPoller(hostId: string): HostPoller {
  const existing = restartPollers.get(hostId);
  if (existing) return existing;
  const created: HostPoller = {
    poller: createRestartPoller({ fetch: () => created.read ? created.read() : Promise.resolve({}) }),
  };
  restartPollers.set(hostId, created);
  return created;
}

const profileBadgeIcon = { svg: kubernetesIcon.svg.replace('stroke="currentColor"', 'stroke="#326CE5"') };

const statusPollIntervalMs = 5_000;
type BadgeProgress = WorkspaceProgress & { reconnectUntil?: number };

export function SandboxWorkspaceBadge({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const settings = useSettings(sandboxSettings);
  const paseo = usePaseo();
  const discover = useRpc(executionOptions);
  const restartsRpc = useRpc(sandboxRestarts);
  const [restart, setRestart] = useState<Restart & { workspaceId: string }>();
  const config = settings.status === "ready" ? settings.values : undefined;
  const revision = settings.status === "ready" ? settings.revision : undefined;
  const saved = config?.workspaces.find(({ id }) => id === workspaceId);
  const useCreationChoice = Boolean(config && !saved && !config.localWorkspaces.includes(workspaceId));
  const [metadata, setMetadata] = useState<{ hostId: string; workspaceId: string; value: unknown }>();

  useEffect(() => {
    if (!useCreationChoice) return;
    let current = true;
    const workspace = paseo.workspaces.ref(workspaceId);
    const snapshot = workspace.current();
    if (snapshot) {
      setMetadata({ hostId: host.id, workspaceId, value: snapshot.metadata?.[executionKey] });
    } else {
      void workspace.refresh().then((next) => {
        if (current) setMetadata({ hostId: host.id, workspaceId, value: next?.metadata?.[executionKey] });
      }, () => {});
    }
    return () => { current = false; };
  }, [host.id, paseo, useCreationChoice, workspaceId]);

  const choice = executionChoice.safeParse(useCreationChoice && metadata?.hostId === host.id && metadata.workspaceId === workspaceId ? metadata.value : undefined);
  const route = saved ?? (choice.success && choice.data !== "local" ? choice.data : undefined);
  const connectionId = route?.connectionId;
  const profileId = route?.profile;
  const readProgress = useRpc(workspaceLaunchStatus);
  const queryClient = useQueryClient();
  const statusKey = ["sandbox-launch", host.id, workspaceId, revision, connectionId, profileId, route?.privileged];
  const progress = useQuery<BadgeProgress>({
    queryKey: statusKey,
    queryFn: async () => {
      const current = await readProgress({ workspaceId });
      const previous = queryClient.getQueryData<BadgeProgress>(statusKey);
      // The next regular poll confirms the failure. Continuing failures never renew the window.
      if (current.sandboxLookupError === "transient" && previous?.sandboxLookupError !== "transient") {
        return { ...current, reconnectUntil: Date.now() + 2 * statusPollIntervalMs };
      }
      return current;
    },
    enabled: Boolean(profileId),
    refetchInterval: statusPollIntervalMs,
    retry: false,
  });
  const reconnectUntil = progress.data?.reconnectUntil;
  const [expiredReconnect, setExpiredReconnect] = useState<number>();
  useEffect(() => {
    if (reconnectUntil === undefined || progress.isError) return;
    const timer = setTimeout(() => setExpiredReconnect(reconnectUntil), Math.max(0, reconnectUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [reconnectUntil, progress.isError]);
  const reconnecting = reconnectUntil !== undefined && reconnectUntil !== expiredReconnect && Date.now() < reconnectUntil;
  const phase = launchLabel(progress.isError ? { sandbox: "unknown" } : progress.data, reconnecting);
  const [label, setLabel] = useState<{ key: string; value: string; privileged: boolean }>();
  const key = JSON.stringify([host.id, revision, connectionId, profileId, route?.privileged]);
  const privileged = route?.privileged;

  useEffect(() => {
    if (!connectionId || !profileId) return;
    let current = true;
    void discover({ connectionId }).then((options) => {
      const profile = options.profiles.find(({ id, privileged: actual }) =>
        id === profileId && (privileged === undefined || privileged === actual));
      if (current && profile?.label.trim()) setLabel({ key, value: displayLabel(profile), privileged: profile.privileged });
    }, () => {});
    return () => { current = false; };
  }, [connectionId, discover, key, privileged, profileId]);

  // A sandbox replaced after its pod failed says so for 10 minutes, and one kept after crashing again
  // until it launches again, from the shared poller.
  useEffect(() => {
    if (!profileId) return;
    const entry = restartPoller(host.id);
    entry.read = () => restartsRpc({}).then(({ restarts }) => restarts);
    return entry.poller.subscribe((restarts) => {
      const next = restarts[workspaceId];
      setRestart(next ? { ...next, workspaceId } : undefined);
    });
  }, [host.id, profileId, restartsRpc, workspaceId]);

  if (!profileId) return null;
  // Paseo keeps the badge to one line, so the privileged suffix is left to the accessibility label.
  const known = label?.key === key ? label : undefined;
  const text = known?.value ?? profileId;
  const privilegedText = (known?.privileged ?? privileged) ? ", privileged" : "";
  const phaseText = phase && phase !== "Sandbox ready" ? ` · ${phase}` : "";
  const restarted = restart?.workspaceId === workspaceId ? restart : undefined;
  const state = restarted?.kept ? "crashed" : "restarted";
  const restartText = restarted ? ` · ${state} (${restarted.short})` : "";
  return <WorkspaceRowBadge icon={profileBadgeIcon} label={`${text}${phaseText}${restartText}`}
    accessibilityLabel={`Kubernetes profile: ${text}${privilegedText}${phase ? `, ${phase}` : ""}` +
      `${restarted ? `; sandbox ${state}: ${restarted.reason}` : ""}`} />;
}
