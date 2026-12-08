import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { SandboxScreen } from "./client/screen.js";
import { ExecutionField } from "./client/execution.js";

import { kubernetesIcon, SandboxWorkspaceBadge } from "./client/workspace-badge.js";

const sandboxTitle = "Kubernetes Sandboxes";

function Sidebar(props: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Boxes"
      label={sandboxTitle}
      active={props.currentScreen?.screenId === "sandbox"}
      onPress={() => props.openScreen({ screenId: "sandbox" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const execution = client.addNewWorkspaceItem({ id: "execution", Component: ExecutionField });
  const screen = client.addScreen({ id: "sandbox", title: sandboxTitle, Component: SandboxScreen });
  const sidebar = client.addSidebarHeaderItem({ id: "sandbox", title: sandboxTitle, Component: Sidebar });
  const badge = client.addWorkspaceRowBadgeItem({
    id: "sandbox-profile", title: "Kubernetes profile", icon: kubernetesIcon, Component: SandboxWorkspaceBadge,
  });
  return () => {
    badge();
    execution();
    sidebar();
    screen();
  };
}
