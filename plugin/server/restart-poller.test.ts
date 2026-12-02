import assert from "node:assert/strict";
import { test } from "node:test";
import { createRestartPoller } from "../client/restart-poller.js";

// A manual clock: timers run only when the test advances it.
function clock() {
  let now = 0;
  const timers: { at: number; run: () => void }[] = [];
  return {
    setTimer: (run: () => void, ms: number) => { const timer = { at: now + ms, run }; timers.push(timer); return timer; },
    clearTimer: (timer: unknown) => { timers.splice(timers.indexOf(timer as never), 1); },
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.filter(({ at }) => at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        due.run();
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    pending: () => timers.length,
  };
}

test("any number of badges share one daemon call per interval, back off while idle, and stop when none is shown", async () => {
  const time = clock();
  let calls = 0;
  let restarts: Record<string, { reason: string; short: string; at: string; kept: boolean }> = {};
  const poller = createRestartPoller({ fetch: async () => { calls++; return restarts; }, ...time });
  const seen = new Map<string, unknown>();
  const unsubscribe = Array.from({ length: 1_090 }, (_, i) =>
    poller.subscribe((all) => seen.set(`ws-${i}`, all[`ws-${i}`])));
  await time.advance(0);
  assert.equal(calls, 1, "1,090 badges, one call");

  // Idle: 2, 4 minutes, then at most 5.
  await time.advance(120_000);
  assert.equal(calls, 2);
  await time.advance(240_000);
  assert.equal(calls, 3);
  await time.advance(300_000);
  assert.equal(calls, 4);
  await time.advance(300_000);
  assert.equal(calls, 5);

  // A restart appears: every badge gets it from the same call, and polling returns to every minute.
  restarts = { "ws-7": { reason: "OOMKilled in main (limit 6Gi)", short: "OOMKilled", at: "t", kept: false } };
  await time.advance(300_000);
  assert.equal(calls, 6);
  assert.deepEqual(seen.get("ws-7"), restarts["ws-7"]);
  assert.equal(seen.get("ws-8"), undefined);
  await time.advance(60_000);
  assert.equal(calls, 7);

  // No badge shown: no more calls.
  for (const stop of unsubscribe) stop();
  assert.equal(time.pending(), 0);
  await time.advance(3_600_000);
  assert.equal(calls, 7);
});
