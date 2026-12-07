const demandWindow = 5 * 60_000;
const leadWindow = 30 * 60_000;
const downCooldown = 2 * 60_000;
const retryWindow = 30 * 60_000;
const maxLaunches = 4096;
const maxLeadSamples = 64;

export type WarmBounds = { min: number; max: number };
export type WarmOutcome = "hit" | "empty" | "incompatible" | "unavailable";

// Timestamps use the daemon clock, from the start of preparation through the first Ready ACK.
export function createWarmSizing(observingSince = Date.now()) {
  const launches = new Map<string, { at: number; outcome: WarmOutcome }>();
  const leads: { at: number; duration: number }[] = [];
  let target: number | undefined;
  let lowerSince: number | undefined;
  return {
    launch(id: string, outcome: WarmOutcome, now: number) {
      for (const [key, { at }] of launches) {
        if (at > now - retryWindow) break;
        launches.delete(key);
      }
      if (launches.has(id) || launches.size >= maxLaunches) return false;
      launches.set(id, { at: now, outcome });
      return true;
    },
    ready(started: number, now: number) {
      const duration = now - started;
      if (duration <= 0 || duration > leadWindow) return;
      leads.push({ at: now, duration });
      if (leads.length > maxLeadSamples) leads.shift();
    },
    size(bounds: WarmBounds, fixed: number, now: number) {
      const clamp = (value: number) => Math.min(bounds.max, Math.max(bounds.min, value));
      const durations = leads.filter(({ at }) => at > now - leadWindow).map(({ duration }) => duration).sort((a, b) => a - b);
      const p90 = durations[Math.ceil(durations.length * 0.9) - 1];
      let eligible = 0;
      for (const { at, outcome } of launches.values()) {
        if (at > now - demandWindow && (outcome === "hit" || outcome === "empty")) eligible++;
      }
      const desired = clamp(p90 === undefined ? fixed : Math.ceil(eligible * p90 / demandWindow));
      target = clamp(target ?? fixed);
      if (desired >= target) {
        target = desired;
        lowerSince = undefined;
      } else {
        lowerSince ??= now;
        if (now - lowerSince >= downCooldown) {
          target = desired;
          lowerSince = undefined;
        }
      }
      return {
        target, eligible, p90,
        demandPerMinute: now - observingSince >= demandWindow ? eligible / (demandWindow / 60_000) : undefined,
      };
    },
  };
}
