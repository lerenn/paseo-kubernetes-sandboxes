import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { Reservation } from "./prepared-worktree.js";
import type { PreparedSubmodule } from "./warm-checkout.js";

test("adoption bounds independent submodule checks and drains them on failure or cancellation", async (t) => {
  const reservation: Reservation = {
    id: "fixture", projectId: "fixture", repo: "/fixture", commonDir: "/fixture/.git",
    ref: "refs/heads/main", commit: "a".repeat(40), path: "/fixture/standby", pool: null,
    phase: "claiming", created: 0,
  };
  const modules: PreparedSubmodule[] = Array.from({ length: 8 }, (_, index) => ({
    module: `module-${index}`, checkout: `/fixture/standby/module-${index}`, admin: "standby",
    commit: index.toString(16).repeat(40),
  }));
  let verifyStatus: (cwd: string) => Promise<string>;
  t.mock.module(new URL("./git.ts", import.meta.url).href, {
    namedExports: { discoverSubmodules: async () => modules, prepareGitProtection: () => undefined },
  });
  t.mock.module(new URL("./safe-git.ts", import.meta.url).href, {
    namedExports: {
      daemonGitConfigValues: async () => [],
      localGitConfig: async () => [],
      runSafeGit: async (cwd: string, [command]: string[]) => {
        if (command === "rev-parse") return modules.find((entry) => entry.checkout === cwd)!.commit;
        if (command === "status") return verifyStatus(cwd);
        assert.ok(command === "symbolic-ref" || command === "diff");
        return "";
      },
    },
  });
  const { checkPreparedSubmodules } = await import("./warm-checkout.js");

  for (const outcome of ["success", "dirty", "aborted"] as const) {
    await t.test(outcome, async () => {
      const started: string[] = [];
      const active = new Map<string, (status: string) => void>();
      const controller = new AbortController();
      verifyStatus = (cwd) => new Promise((resolve) => {
        started.push(cwd);
        active.set(cwd, resolve);
      });
      const run = checkPreparedSubmodules(reservation, modules, true, { parallel: true, signal: controller.signal });
      let settled = false;
      void run.then(() => { settled = true; }, () => { settled = true; });

      await setImmediate();
      assert.equal(started.length, 4);
      const first = started[0]!;
      if (outcome === "dirty") {
        active.get(first)!("?? unexpected-file");
        active.delete(first);
      }
      if (outcome === "aborted") controller.abort();
      await setImmediate();
      assert.equal(settled, false);
      assert.equal(started.length, 4);

      for (const finish of active.values()) finish("");
      active.clear();
      if (outcome === "success") {
        await setImmediate();
        assert.equal(started.length, modules.length);
        for (const finish of active.values()) finish("");
        await run;
      } else {
        await assert.rejects(run, outcome === "dirty"
          ? /A prepared submodule changed/
          : { name: "AbortError" });
        assert.equal(started.length, 4);
      }
    });
  }
});
