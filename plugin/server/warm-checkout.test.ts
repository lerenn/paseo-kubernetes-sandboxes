import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createReservationStore } from "./prepared-worktree.js";
import { warmSubmodulePolicy } from "./warm-checkout.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test",
  "-c", "user.email=test@example.test", ...args], { stdio: "pipe" }).toString().trim();

test("Git initializes an unrelated project's nested modules and fails cold on unsafe or mismatched plans", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-audio-"));
  const previous = process.env.GIT_SSH_COMMAND;
  const pool = { connectionId: "test", profile: "standard" };
  const host = "git@audio.example.test";
  async function repository(name: string) {
    const path = join(root, name);
    await mkdir(path);
    git(path, "init", "-qb", "main");
    git(path, "remote", "add", "origin", `${host}:audio/${name}`);
    await writeFile(join(path, "README"), name);
    git(path, "add", "README");
    git(path, "commit", "-qm", "initial");
    return path;
  }
  async function addLink(repo: string, module: string, path: string, commit: string, url: string) {
    await writeFile(join(repo, ".gitmodules"), `[submodule "${module}"]\npath = ${path}\nurl = ${url}\n`);
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},${path}`);
    git(repo, "commit", "-qm", "gitlink");
  }
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (r) => warmSubmodulePolicy(undefined, r),
    // Serve origin through the actual verifier using the private SSH transport fixture.
    verifyOrigin: async (args) => {
      const { verifyBaseOnOrigin } = await import("./verify-checkout.js");
      return verifyBaseOnOrigin({ ...args, home: root });
    },
  });
  try {
    const leaf = await repository("samples");
    const child = await repository("codecs");
    const repo = await repository("recorder");
    const empty = await store.prepare("audio", repo, "main", pool);
    assert.ok(empty);
    assert.equal(empty.submodules, undefined);

    const ssh = join(root, "ssh");
    await writeFile(ssh, `#!/bin/sh
for arg do last=$arg; done
case "$last" in
  "git-upload-pack 'audio/recorder'") exec git-upload-pack '${repo}';;
  "git-upload-pack 'audio/codecs'") exec git-upload-pack '${child}';;
  "git-upload-pack 'audio/samples'") exec git-upload-pack '${leaf}';;
  *) exit 2;;
esac
`, { mode: 0o700 });
    process.env.GIT_SSH_COMMAND = ssh;
    await addLink(child, ".samples (+)", "data/audio samples", git(leaf, "rev-parse", "HEAD"), "../samples");
    const commit = git(child, "rev-parse", "HEAD");
    await addLink(repo, "v2/audio codec (+)", "vendor/audio codec", commit, "../codecs");

    const request = { kind: "branch-off", repoRoot: repo, sourceCheckout: repo, baseRef: "refs/heads/main",
      branch: "recording", slug: "recording", path: join(root, "recording"), untrusted: false } as const;
    store.setPodReady(empty.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a zero-mount standby cannot follow a base that adds gitlinks");
    await store.refresh(empty.id);

    const reservation = await store.prepare("audio", repo, "main", pool);
    assert.deepEqual(reservation?.submodules?.map(({ module }) => module), ["v2/audio codec (+)", "v2/audio codec (+)/modules/.samples (+)"]);
    const cached = await store.prepare("audio", repo, "main", pool);
    assert.deepEqual(cached?.submodules?.map(({ commit }) => commit), [commit, git(leaf, "rev-parse", "HEAD")]);

    assert.ok(reservation?.submodules);
    assert.ok(cached?.submodules);
    await store.retire(cached.id);
    git(reservation.submodules[0]!.checkout, "symbolic-ref", "HEAD", "refs/heads/mismatched");
    store.setPodReady(reservation.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a changed module checkout cannot claim its ready pod");

    git(child, "commit", "-qm", "new codec release", "--allow-empty");
    const updated = git(child, "rev-parse", "HEAD");
    await addLink(repo, "v2/audio codec (+)", "vendor/audio codec", updated, "../codecs");
    const refreshed = await store.prepare("audio", repo, "main", pool);
    assert.ok(refreshed);
    assert.equal(refreshed.submodules?.[0]?.commit, updated);

    git(repo, "config", "submodule.v2/audio codec (+).url", "git@audio.example.test:audio/wrong");
    store.setPodReady(refreshed.id, true);
    assert.equal(await store.claim(request, pool), undefined, "a URL override invalidates a prepared claim");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined);
    git(repo, "config", "--unset", "submodule.v2/audio codec (+).url");
    await addLink(repo, "v2/audio codec (+)", "vendor/audio codec", commit, "file:///tmp/other");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined);
    const cold = await store.prepare("audio", repo, "main", null);
    assert.ok(cold);
    assert.equal(cold.submodules, undefined);
    await writeFile(join(child, ".gitattributes"), "README text eol=crlf\n");
    await writeFile(join(child, "README"), "line one\nline two\n");
    git(child, "add", ".gitattributes", "README");
    git(child, "commit", "-qm", "converted checkout");
    await addLink(repo, "v2/audio codec (+)", "vendor/audio codec", git(child, "rev-parse", "HEAD"), "../codecs");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined,
      "content requiring a newline conversion must still fall back to cold");

  } finally {
    if (previous === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = previous;
    await rm(root, { force: true, recursive: true });
  }
});

test("a many-file cached submodule is checked out in bounded batches and a failed batch never becomes claimable", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-many-files-"));
  const path = process.env.PATH;
  const pool = { connectionId: "test", profile: "standard" };
  const repo = join(root, "repo");
  const source = join(root, "source");
  const cache = join(repo, ".git", "modules", "samples");
  const bin = join(root, "bin");
  const counts = join(root, "counts");
  const trace = join(root, "trace.jsonl");
  const interrupt = join(root, "interrupt");
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (r) => warmSubmodulePolicy(undefined, r),
    verifyOrigin: async () => "main",
  });
  const fileCount = 4574;
  const sample = "cached sample".repeat(215);
  try {
    await mkdir(repo);
    await mkdir(source);
    await mkdir(bin);
    git(repo, "init", "-qb", "main");
    git(source, "init", "-qb", "main");
    git(repo, "remote", "add", "origin", "git@local.example.test:audio/repo");
    for (let offset = 0; offset < fileCount - 1; offset += 128) {
      await Promise.all(Array.from({ length: Math.min(128, fileCount - 1 - offset) }, (_, index) =>
        writeFile(join(source, `sample-${String(offset + index).padStart(4, "0")}`), sample)));
    }
    await writeFile(join(source, " leading and trailing "), "keep the Git path unchanged");
    git(source, "add", ".");
    git(source, "commit", "-qm", "cached module");
    const commit = git(source, "rev-parse", "HEAD");
    await mkdir(join(repo, ".git", "modules"));
    git(root, "clone", "-q", "--bare", "--no-hardlinks", source, cache);
    git(cache, "remote", "set-url", "origin", "git@local.example.test:audio/samples");
    await writeFile(join(repo, ".gitmodules"),
      '[submodule "samples"]\npath = samples\nurl = git@local.example.test:audio/samples\n');
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${commit},samples`);
    git(repo, "commit", "-qm", "superproject");

    // Model the Lab checkout stalling if Git has to write the whole module in one invocation.
    // The real Git binary still materializes and verifies every file for each bounded batch.
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await writeFile(join(bin, "git"), `#!${process.execPath}
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const worktree = args.indexOf("worktree");
const cachedModule = args.includes(${JSON.stringify(cache)});
if (cachedModule && worktree >= 0 && args[worktree + 1] === "add" && !args.includes("--no-checkout")) {
  console.error("fatal: fixture checkout exceeded the storage write budget");
  process.exit(124);
}
let input, env = process.env, stdio = "inherit";
if (args.includes("checkout-index")) {
  input = fs.readFileSync(0);
  const paths = input.toString("utf8").split("\\0").filter(Boolean);
  if (!paths.length || paths.length > 256) process.exit(124);
  const log = ${JSON.stringify(counts)};
  if (fs.existsSync(${JSON.stringify(interrupt)}) && fs.readFileSync(log, "utf8") !== "") {
    console.error("fatal: fixture interrupted a later checkout batch");
    process.exit(124);
  }
  fs.appendFileSync(log, paths.length + "\\n");
  env = { ...env, GIT_TRACE2_EVENT: ${JSON.stringify(trace)} };
  stdio = ["pipe", "inherit", "inherit"];
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { input, stdio, env });
process.exit(result.status ?? 1);
`, { mode: 0o700 });
    process.env.PATH = `${bin}:${path}`;
    await writeFile(counts, "");

    const reservation = await store.prepare("audio", repo, "main", pool);
    assert.ok(reservation?.submodules);
    assert.equal(reservation.phase, "ready");
    assert.equal(reservation.submodules[0]?.commit, commit);
    assert.equal(await readFile(join(reservation.path, "samples", " leading and trailing "), "utf8"), "keep the Git path unchanged");
    const batches = (await readFile(counts, "utf8")).trim().split("\n").map(Number);
    assert.ok(batches.length > 1);
    assert.equal(batches.reduce((total, count) => total + count, 0), fileCount);
    const events = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(events.some(({ event, argv }) => event === "child_start" && argv.includes("checkout--worker")));
    await store.retire(reservation.id);

    await writeFile(counts, "");
    await writeFile(interrupt, "");
    assert.equal(await store.prepare("audio", repo, "main", pool), undefined);
    assert.ok(store.list().every((r) => r.phase !== "ready"));
    assert.deepEqual((await readFile(counts, "utf8")).trim().split("\n").map(Number), [256]);
    assert.equal(await store.claim({
      kind: "branch-off", repoRoot: repo, sourceCheckout: repo, baseRef: "refs/heads/main",
      branch: "feature", slug: "feature", path: join(root, "feature"), untrusted: false,
    }, pool), undefined);
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await rm(root, { force: true, recursive: true });
  }
});

test("only daemon-approved alternate and aliased endpoints can supply warm checkouts", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-endpoint-"));
  const previous = { global: process.env.GIT_CONFIG_GLOBAL, ssh: process.env.GIT_SSH_COMMAND };
  const global = join(root, "gitconfig");
  const pool = { connectionId: "test", profile: "standard" };
  const repo = join(root, "parent");
  const source = join(root, "module");
  const parent = "git@primary.example.test:project/parent";
  const alias = "https://alias.example.test/project/module";
  const approved = "ssh://git@secondary.example.test/project/module";
  const cacheAlias = "git@secondary.example.test:/project/module";
  const policyKey = `paseo.${parent}.warmSubmoduleEndpoint`;
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (r) => warmSubmodulePolicy(undefined, r),
    verifyOrigin: async () => "main",
  });
  const request = { kind: "branch-off", repoRoot: repo, sourceCheckout: repo, baseRef: "refs/heads/main",
    branch: "recording", slug: "recording", path: join(root, "recording"), untrusted: false } as const;
  try {
    await mkdir(repo);
    await mkdir(source);
    git(repo, "init", "-qb", "main");
    git(source, "init", "-qb", "main");
    git(repo, "remote", "add", "origin", parent);
    await writeFile(join(source, "sample"), "verified module");
    git(source, "add", ".");
    git(source, "commit", "-qm", "module");
    await writeFile(join(repo, ".gitmodules"), `[submodule "samples"]\npath = samples\nurl = ${alias}\n`);
    git(repo, "add", ".gitmodules");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(source, "rev-parse", "HEAD")},samples`);
    git(repo, "commit", "-qm", "superproject");

    const ssh = join(root, "ssh");
    await writeFile(ssh, `#!/bin/sh
for arg do last=$arg; done
case "$*" in *git@secondary.example.test*) ;; *) exit 2;; esac
case "$last" in
  "git-upload-pack '/project/module'") exec git-upload-pack '${source}';;
  *) exit 2;;
esac
`, { mode: 0o700 });
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.GIT_SSH_COMMAND = ssh;
    await writeFile(global, "");
    git(repo, "config", "--local", policyKey, `${alias} ${approved}`);
    assert.equal(await store.prepare("endpoints", repo, "main", pool), undefined, "a repository cannot approve its own alias");

    git(repo, "config", "--global", policyKey, `${alias} ${approved}`);
    const first = await store.prepare("endpoints", repo, "main", pool);
    assert.ok(first?.submodules?.length === 1, JSON.stringify(store.list()));
    assert.equal(await readFile(join(first.submodules[0]!.checkout, "sample"), "utf8"), "verified module");
    const cache = join(repo, ".git", "modules", "samples");
    git(cache, "remote", "set-url", "origin", cacheAlias);
    git(repo, "config", "submodule.samples.url", cacheAlias);
    store.setPodReady(first.id, true);
    assert.ok(await store.claim(request, pool), "equivalent cached SSH forms remain claimable");
    const second = await store.prepare("endpoints", repo, "main", pool);
    assert.ok(second);
    git(repo, "config", "--global", "--unset-all", policyKey);
    store.setPodReady(second.id, true);
    assert.equal(await store.claim({ ...request, path: join(root, "after-revocation") }, pool), undefined);
    assert.equal(await store.prepare("endpoints", repo, "main", pool), undefined);
    assert.ok(await store.prepare("endpoints", repo, "main", null), "the normal cold path remains available");
  } finally {
    if (previous.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous.global;
    if (previous.ssh === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = previous.ssh;
    await rm(root, { force: true, recursive: true });
  }
});

test("linked modules can warm through ten nesting levels", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "warm-deep-modules-"));
  const pool = { connectionId: "test", profile: "standard" };
  const names = Array.from({ length: 11 }, (_, i) => `level-${i}`);
  const repo = join(root, names[0]!);
  const origin = (name: string) => `git@deep.example.test:project/${name}`;
  const store = createReservationStore(join(root, "worktrees"), {
    warmSetup: (r) => warmSubmodulePolicy(undefined, r),
    verifyOrigin: async () => "main",
  });
  try {
    let child: string | undefined;
    for (const name of [...names].reverse()) {
      const current = join(root, name);
      git(root, "init", "-qb", "main", name);
      git(current, "remote", "add", "origin", origin(name));
      if (child) {
        const commit = git(join(root, child), "rev-parse", "HEAD");
        await writeFile(join(current, ".gitmodules"), `[submodule "${child}"]\npath = child\nurl = ${origin(child)}\n`);
        git(current, "add", ".gitmodules");
        git(current, "update-index", "--add", "--cacheinfo", `160000,${commit},child`);
      }
      git(current, "commit", "-qm", "module", "--allow-empty");
      child = name;
    }
    let cached = join(repo, ".git");
    for (const name of names.slice(1)) {
      await mkdir(join(cached, "modules"));
      cached = join(cached, "modules", name);
      git(root, "clone", "-q", "--bare", "--no-hardlinks", join(root, name), cached);
      git(cached, "remote", "set-url", "origin", origin(name));
    }
    const reservation = await store.prepare("deep", repo, "main", pool);
    assert.equal(reservation?.submodules?.length, 10);
    assert.equal(reservation.submodules.at(-1)?.module, names.slice(1).join("/modules/"));
    await store.retire(reservation.id);
    assert.deepEqual(store.list(), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
