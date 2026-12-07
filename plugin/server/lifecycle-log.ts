import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

type Phase = "checkout" | "reservation" | "setup" | "launch" | "provision" | "warm-claim" | "pool" | "stop" | "cleanup";
type Outcome = "updated" | "eligible" | "ineligible" | "starting" | "wrapped" | "start" | "ready" | "failed" | "timeout" | "retry" | "deferred" | "hit" | "miss" | "assigned" | "requested" | "retained" | "removed";
type Reason = "empty" | "incompatible" | "unavailable" | "other" | "pod-starting" | "checkout-mismatch" | "checkout-conversion" | "revision-mismatch" | "base-changed" | "readiness-timeout" | "pod-create-failed" | "pod-not-live" | "no-inventory" | "stale-inventory" | "restart" | "archive";
export type Identity = { workspaceId?: string; launchId?: string; reservationId?: string; podUid?: string; connectionId?: string; profile?: string };

const validId = (value?: string) => value && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value) ? value : undefined;

export function lifecycle(phase: Phase, outcome: Outcome, identity: Identity,
  options: { since?: number; reason?: Reason; write?: (line: string) => void } = {}) {
  const { since, reason, write = console.log } = options;
  // Copy only typed identifiers. Never serialize requests, exception strings or command output.
  write(JSON.stringify({
    event: "sandbox.lifecycle", version: 1, time: new Date().toISOString(), phase, outcome,
    workspaceId: validId(identity.workspaceId),
    workspaceKey: identity.workspaceId ? createHash("sha256").update(identity.workspaceId).digest("hex") : undefined,
    launchId: validId(identity.launchId),
    reservationId: validId(identity.reservationId), podUid: validId(identity.podUid),
    connectionId: validId(identity.connectionId), profile: validId(identity.profile),
    elapsedMs: since === undefined ? undefined : Math.max(0, Math.round(performance.now() - since)),
    reason,
  }));
}

export function warmMissReason(text: string | undefined, outcome?: string): Reason {
  if (text === "the matching warm pod is still starting") return "pod-starting";
  if (text === "no warm pod was built for this checkout") return "checkout-mismatch";
  if (text === "the Paseo daemon has not published a warm pool since the controller started") return "no-inventory";
  if (text === "the Paseo daemon has not refreshed its warm pool recently") return "stale-inventory";
  if (text?.startsWith("the warm pod was built before its ")) return "revision-mismatch";
  if (outcome === "empty" || outcome === "incompatible" || outcome === "unavailable") return outcome;
  return text === "no warm pod was available for this profile" ? "empty" : "other";
}
