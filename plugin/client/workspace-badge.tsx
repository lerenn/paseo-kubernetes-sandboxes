import { useEffect, useState } from "react";
import {
  usePaseo, useRpc, useSettings, type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { displayLabel, executionOptions, workspaceSetupStatus, type WorkspaceSetup } from "../shared/contracts.js";
import { setupLabels } from "./worktree-setup.js";
import { executionChoice, executionKey } from "../shared/execution.js";
import { sandboxSettings } from "../shared/settings.js";

export const kubernetesIcon = {
  svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 20 6 22 15 16.5 22h-9L2 15l2-9z"/><circle cx="12" cy="12" r="5"/><path d="M12 12V5m0 7 5.5-4.4M12 12l6.8 1.6M12 12l3 6.3M12 12l-3 6.3M12 12l-6.8 1.6M12 12 6.5 7.6"/></svg>',
};

const profileBadgeIcon = { svg: kubernetesIcon.svg.replace('stroke="currentColor"', 'stroke="#326CE5"') };

export function SandboxWorkspaceBadge({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const settings = useSettings(sandboxSettings);
  const paseo = usePaseo();
  const discover = useRpc(executionOptions);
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
  // The daemon-side setup's state, polled while it runs.
  const readSetup = useRpc(workspaceSetupStatus);
  const [setup, setSetup] = useState<{ key: string; value?: WorkspaceSetup }>();
  const setupKey = `${host.id}/${workspaceId}`;
  const setupState = setup?.key === setupKey ? setup.value?.state : undefined;
  useEffect(() => {
    if (!profileId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => void readSetup({ workspaceId }).then(({ setup: value }) => {
      if (!current) return;
      setSetup({ key: setupKey, value });
      if (value?.state === "pending") timer = setTimeout(poll, 5_000);
    }, () => {});
    poll();
    return () => { current = false; if (timer) clearTimeout(timer); };
  }, [profileId, readSetup, setupKey, workspaceId]);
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

  if (!profileId) return null;
  // Paseo keeps the badge to one line, so the privileged suffix is left to the accessibility label.
  const known = label?.key === key ? label : undefined;
  const text = known?.value ?? profileId;
  const privilegedText = (known?.privileged ?? privileged) ? ", privileged" : "";
  const setupText = setupState ? ` · ${setupLabels[setupState]}` : "";
  return <WorkspaceRowBadge icon={profileBadgeIcon} label={`${text}${setupText}`}
    accessibilityLabel={`Kubernetes profile: ${text}${privilegedText}${setupState ? `, workspace setup: ${setupLabels[setupState]}` : ""}`} />;
}
