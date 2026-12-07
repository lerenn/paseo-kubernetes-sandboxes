import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReservationStore } from "./prepared-worktree.js";
import { warmSubmodulePolicy } from "./warm-checkout.js";

test("reports an unverifiable warm conversion without exposing its paths or blocking cold checkout", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-eligibility-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test",
    "-c", "user.email=test@example.test", ...args], { encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  git("remote", "add", "origin", "git@example.test:project/repo");
  await writeFile(join(repo, ".gitattributes"), "private-name ident\n");
  await writeFile(join(repo, "private-name"), "$Id$\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},module`);
  git("commit", "-qm", "gitlink");

  const log = t.mock.method(console, "log", () => {});
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (reservation) => warmSubmodulePolicy(undefined, reservation),
    verifyOrigin: async () => "main",
  });
  const pool = { connectionId: "test", profile: "standard" };
  assert.equal(await store.prepare("project", repo, "main", pool), undefined);
  const events = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(String(line)));
  const rejected = events.find(({ phase, outcome }) => phase === "reservation" && outcome === "ineligible");
  assert.equal(rejected?.reason, "checkout-conversion");
  assert.equal(rejected?.profile, "standard");
  assert.match(rejected?.reservationId, /^[0-9a-f]{32}$/);
  assert.doesNotMatch(JSON.stringify(rejected), /private-name|example\.test/);
  assert.ok(await store.prepare("project", repo, "main", null));
});
