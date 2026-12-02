import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSshFiles } from "./ssh-files.js";

const secret = "PRIVATE-KEY-MATERIAL-MUST-NEVER-BE-LOGGED";

function home() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ssh-files-")));
  const ssh = join(dir, ".ssh");
  mkdirSync(ssh, { mode: 0o700 });
  const write = (name: string, content: string, mode: number) => { writeFileSync(join(ssh, name), content); chmodSync(join(ssh, name), mode); };
  write("id_ed25519", secret, 0o600);
  write("id_ed25519.pub", "ssh-ed25519 AAAA test\n", 0o644);
  write("id_rsa", secret, 0o600); // no .pub: not offered
  write("config", "Host *\n", 0o644);
  write("authorized_keys", "ssh-ed25519 AAAA other\n", 0o600);
  write("agent.sock", "", 0o600);
  // A real host key, so ssh-keygen -F can find the host.
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, "hostkey")]);
  const hostKey = readFileSync(join(dir, "hostkey.pub"), "utf8").split(" ").slice(0, 2).join(" ");
  write("known_hosts", `github.com ${hostKey}\n`, 0o644);
  return { dir, ssh, hostKey };
}

test("SSH discovery offers paired keys, known_hosts and config, by name only", async () => {
  const { dir, hostKey } = home();
  try {
    const warnings: string[] = [];
    const files = await discoverSshFiles({ path: ".ssh", hosts: ["github.com", "gitlab.example.com"] },
      { home: dir, warn: (message) => warnings.push(message) });
    assert.deepEqual(files, ["config", "id_ed25519", "id_ed25519.pub", "known_hosts"]);
    // Only the missing host is named; never a fingerprint, key or file content.
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /gitlab\.example\.com is not in/);
    for (const text of [secret, hostKey, hostKey.split(" ")[1]!]) assert.ok(!warnings[0]!.includes(text));
    // No private key: nothing to offer.
    rmSync(join(dir, ".ssh", "id_ed25519"));
    assert.deepEqual(await discoverSshFiles({ path: ".ssh", hosts: ["github.com"] }, { home: dir, warn: () => undefined }), []);
    assert.deepEqual(await discoverSshFiles({ path: "missing", hosts: ["github.com"] }, { home: dir }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSH discovery refuses keys others can read, and skips other unsafe files with a warning", async () => {
  const setting = { path: ".ssh", hosts: ["github.com"] };
  for (const mode of [0o640, 0o602, 0o604]) {
    const { dir, ssh } = home();
    try {
      chmodSync(join(ssh, "id_ed25519"), mode);
      await assert.rejects(discoverSshFiles(setting, { home: dir, warn: () => undefined }), (thrown: Error) => {
        assert.match(thrown.message, /readable or writable by other users/);
        assert.ok(!thrown.message.includes(secret));
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const [change, left, reason] of [
    [(ssh: string) => chmodSync(join(ssh, "config"), 0o666), "config", /writable by other users/],
    [(ssh: string) => { rmSync(join(ssh, "config")); symlinkSync(join(ssh, "known_hosts"), join(ssh, "config")); }, "config", /not a regular file/],
    [(ssh: string) => linkSync(join(ssh, "known_hosts"), join(ssh, "..", "known_hosts-copy")), "known_hosts", /other hard links/],
    // A key without a usable public half is left out with it.
    [(ssh: string) => chmodSync(join(ssh, "id_ed25519.pub"), 0o666), "id_ed25519", /writable by other users/],
    // A stray key without a public half is never offered, whatever its mode.
    [(ssh: string) => { writeFileSync(join(ssh, "id_old"), secret); chmodSync(join(ssh, "id_old"), 0o644); }, "id_old", null],
    // A directory where a key name was, as a kubelet leaves for a missing subPath.
    [(ssh: string) => mkdirSync(join(ssh, "id_old")), "id_old", /not a regular file/],
  ] as const) {
    const { dir, ssh } = home();
    try {
      change(ssh);
      const warnings: string[] = [];
      const files = await discoverSshFiles(setting, { home: dir, warn: (message) => warnings.push(message) });
      assert.ok(!files.includes(left), `${left} is left out`);
      assert.ok(reason === null || warnings.some((message) => reason.test(message)), warnings.join("\n"));
      if (left !== "id_ed25519") assert.ok(files.includes("id_ed25519"), "the usable key is still offered");
      assert.ok(warnings.every((message) => !message.includes(secret)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const { dir, ssh } = home();
  try {
    rmSync(ssh, { recursive: true });
    mkdirSync(join(dir, "real-ssh"));
    symlinkSync(join(dir, "real-ssh"), ssh);
    await assert.rejects(discoverSshFiles(setting, { home: dir }), /must be a real directory/);
    await assert.rejects(discoverSshFiles({ path: "../etc", hosts: ["github.com"] }, { home: dir }), /not a relative path/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
