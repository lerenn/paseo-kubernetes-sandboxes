import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBaseFetcher } from "./base-fetch.js";
import { createReservationStore, projectHash } from "./prepared-worktree.js";
import { runSafeGit } from "./safe-git.js";

const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" }).toString().trim();

// A sandbox can write the repository's .git: everything it could plant to make the daemon's Git
// execute a command is planted here, and no daemon-side operation may ever run any of it.
test("planted hooks, fsmonitor, credential helpers, SSH commands, filters and upload-pack never run", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "safe-git-"));
  try {
    const markers = join(root, "executed");
    await mkdir(markers);
    const planted = async (name: string) => {
      const script = join(root, `${name}.sh`);
      await writeFile(script, `#!/bin/sh\ntouch ${join(markers, name)}\nexit 1\n`);
      await chmod(script, 0o755);
      return script;
    };
    const origin = join(root, "origin.git");
    const upstream = join(root, "upstream");
    const repo = join(root, "repo");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, upstream], { stdio: "pipe" });
    await writeFile(join(upstream, "f"), "one");
    await writeFile(join(upstream, ".gitattributes"), "* filter=planted\n");
    run(upstream, "add", "f", ".gitattributes");
    run(upstream, "commit", "-qm", "one");
    run(upstream, "push", "-q", "origin", "main");
    execFileSync("git", ["clone", "-q", origin, repo], { stdio: "pipe" });

    // What a sandbox could write into .git/config and .git/hooks.
    const hooks = join(root, "hooks");
    await mkdir(hooks);
    for (const hook of ["post-checkout", "reference-transaction", "post-merge", "pre-auto-gc", "post-index-change"]) {
      const script = join(hooks, hook);
      await writeFile(script, `#!/bin/sh\ntouch ${join(markers, `hook-${hook}`)}\n`);
      await chmod(script, 0o755);
    }
    const config: [string, string][] = [
      ["core.hooksPath", hooks],
      ["core.fsmonitor", await planted("fsmonitor")],
      ["core.sshCommand", await planted("ssh")],
      ["core.askPass", await planted("askpass")],
      ["core.gitProxy", await planted("proxy")],
      ["credential.helper", `!${await planted("credential")}`],
      ["credential.https://example.invalid.helper", `!${await planted("credential-url")}`],
      ["filter.planted.smudge", await planted("smudge")],
      ["filter.planted.clean", await planted("clean")],
      ["filter.planted.process", await planted("process")],
      ["remote.origin.uploadpack", await planted("uploadpack")],
      ["core.alternateRefsCommand", await planted("alternate-refs")],
    ];
    for (const [key, value] of config) run(repo, "config", key, value);
    // The same keys through an include, which the scan follows.
    const included = join(root, "included.config");
    await writeFile(included, `[filter "included"]\n\tsmudge = ${await planted("included-smudge")}\n`);
    run(repo, "config", "include.path", included);

    // Background fetch through the planted remote configuration.
    await writeFile(join(upstream, "f"), "two");
    run(upstream, "commit", "-qam", "two");
    run(upstream, "push", "-q", "origin", "main");
    const logs: string[] = [];
    const fetcher = createBaseFetcher({ log: (message) => logs.push(message) });
    await fetcher.tick([{ repo, ref: "refs/remotes/origin/main" }]);
    assert.deepEqual(logs, []);
    assert.equal(fetcher.status({ repo, ref: "refs/remotes/origin/main" }).failures, 0);
    assert.equal(run(repo, "rev-parse", "refs/remotes/origin/main"), run(upstream, "rev-parse", "HEAD"));

    // Prepare, refresh after the base moves, and claim: worktree add, checkout, status, switch.
    const store = createReservationStore(join(root, "worktrees"));
    const reserved = (await store.prepare("p", repo, "origin/main", null))!;
    assert.ok(reserved, "prepare still works");
    await writeFile(join(upstream, "f"), "three");
    run(upstream, "commit", "-qam", "three");
    run(upstream, "push", "-q", "origin", "main");
    await createBaseFetcher().tick([{ repo, ref: "refs/remotes/origin/main" }]);
    await store.refresh(reserved.id);
    assert.equal(store.list()[0]?.commit, run(upstream, "rev-parse", "HEAD"));
    const claimed = await store.claim({
      kind: "branch-off", repoRoot: repo, sourceCheckout: repo, untrusted: false, slug: "w", branch: "w",
      path: join(root, "native"), baseRef: "refs/remotes/origin/main",
    });
    assert.equal(claimed?.path, join(root, "worktrees", projectHash(repo), reserved.id));
    await runSafeGit(claimed!.path, ["status", "--porcelain"]);

    // Credential helpers: Git drops every helper listed before an empty value, so the planted
    // ones (global and per URL) come before the command-line reset and are never asked.
    for (const key of ["credential.helper", "credential.https://example.invalid.helper"]) {
      const entries = (await runSafeGit(repo, ["config", "--show-scope", "--get-all", key])).split("\n");
      const planted = entries.findIndex((line) => line.startsWith("local\t"));
      const reset = entries.findIndex((line) => line === "command\t" || line === "command");
      assert.ok(planted >= 0 && reset > planted, `${key}: ${JSON.stringify(entries)}`);
    }

    assert.deepEqual(await readdir(markers), [], "no planted command ran");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

