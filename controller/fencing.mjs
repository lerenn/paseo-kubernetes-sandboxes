// Sandbox pods whose session writer cannot be confirmed stopped. The controller keeps their
// session-writer finalizer, so their workspace stays bound and no replacement can write to it.
// It never releases them on its own: an administrator proves the writer is gone and runs
// retire-fenced.mjs. See docs/setup-advanced.md#recover-a-sandbox-stuck-in-terminating.
import { label } from "./pod.mjs";
import { sessionFinalizer, sessionWriterStopped } from "./session-storage.mjs";

export const stuckAfterMs = 10 * 60_000;
export const runbook = "docs/setup-advanced.md#recover-a-sandbox-stuck-in-terminating";

// The workspace whose session state a pod's slot holds: the claimed workspace of a warm pod,
// the pod itself for a cold pod, and none for an unclaimed warm pod.
export function slotWorkspace(pod) {
  const labels = pod.metadata.labels ?? {};
  return labels[label.assignment] ?? (labels[label.pool] ? undefined : pod.metadata.name);
}

// Seconds the pod has been Terminating while still holding a workspace's session writer, once that
// exceeds the threshold. Undefined otherwise, including when the controller can retire it normally.
export function stuckTerminatingSeconds(pod, now = Date.now(), threshold = stuckAfterMs) {
  const since = Date.parse(pod.metadata.deletionTimestamp ?? "");
  if (!Number.isFinite(since) || !pod.metadata.finalizers?.includes(sessionFinalizer)) return undefined;
  if (slotWorkspace(pod) === undefined || sessionWriterStopped(pod)) return undefined;
  return now - since >= threshold ? Math.floor((now - since) / 1000) : undefined;
}

export function stuckMessage(pod, seconds) {
  return `Sandbox pod ${pod.metadata.name} (UID ${pod.metadata.uid}) for workspace ${slotWorkspace(pod)} has been ` +
    `Terminating for ${Math.floor(seconds / 60)} minutes, but Kubernetes has not confirmed that its main container ` +
    `stopped. Its session storage stays bound until an administrator confirms the writer is gone. See ${runbook}.`;
}
