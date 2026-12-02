import assert from "node:assert/strict";
import test from "node:test";
import { buildPod } from "./pod.mjs";
import { createPolicy } from "./policy.mjs";
import { parseSshFiles, sandboxGitConfig, sshMounts, validateSsh } from "./ssh.mjs";

const sharedHome = { claimName: "home", mounts: [{ subPath: ".gitconfig", mountPath: "/home/paseo/.gitconfig", access: "ro" }] };
const ssh = { path: ".ssh", hosts: ["github.com"], gitConfigMap: "standard-sandbox-git" };
const profile = {
  image: "i", worktree: { claimName: "wt", basePath: "/w", pathDepth: 1 }, sharedHome, ssh,
  docker: undefined,
};
const keys = ["config", "id_ed25519", "id_ed25519.pub", "known_hosts"];
const build = (files, spec = profile) => buildPod("sbx-a", "p", "standard", spec,
  { root: "/w/a", git: { layout: "none" }, ssh: files }, { name: "o", uid: "u" });

test("SSH files are mounted read-only from the shared home in main only, with the generated Git config", () => {
  const pod = build(keys);
  const [main, ...others] = pod.spec.containers;
  assert.deepEqual(main.volumeMounts.filter(({ mountPath }) => mountPath.startsWith("/home/paseo/.ssh/")), keys.map((name) => ({
    name: "shared-home", mountPath: `/home/paseo/.ssh/${name}`, subPath: `.ssh/${name}`, readOnly: true,
  })));
  assert.deepEqual(main.volumeMounts.find(({ name }) => name === "sandbox-git"),
    { name: "sandbox-git", mountPath: "/etc/paseo/gitconfig", subPath: "gitconfig", readOnly: true });
  assert.deepEqual(pod.spec.volumes.find(({ name }) => name === "sandbox-git"),
    { name: "sandbox-git", configMap: { name: "standard-sandbox-git", items: [{ key: "gitconfig", path: "gitconfig" }] } });
  assert.deepEqual(main.env.filter(({ name }) => name === "GIT_CONFIG_SYSTEM"), [{ name: "GIT_CONFIG_SYSTEM", value: "/etc/paseo/gitconfig" }]);
  assert.equal(pod.metadata.annotations["paseo.dev/ssh-files"], keys.join(","));
  for (const container of others) {
    assert.ok(!container.volumeMounts?.some(({ name, mountPath }) => name === "sandbox-git" || mountPath.startsWith("/home/paseo/.ssh")));
  }
});

test("no SSH mounts or Git config without a private key, without the profile setting, or with no list", () => {
  for (const pod of [build(["id_ed25519.pub", "known_hosts"]), build(keys, { ...profile, ssh: undefined }), build(undefined)]) {
    const main = pod.spec.containers[0];
    assert.ok(!main.volumeMounts.some(({ mountPath }) => mountPath.startsWith("/home/paseo/.ssh") || mountPath === "/etc/paseo/gitconfig"));
    assert.ok(!pod.spec.volumes.some(({ name }) => name === "sandbox-git"));
    assert.ok(!(main.env ?? []).some(({ name }) => name === "GIT_CONFIG_SYSTEM"));
    assert.equal(pod.metadata.annotations["paseo.dev/ssh-files"], "");
  }
});

test("SSH file names are validated: no sockets, directories, traversal or other files", () => {
  assert.deepEqual(parseSshFiles(["known_hosts", "id_rsa"]), ["id_rsa", "known_hosts"]);
  for (const files of [["../id_rsa"], ["agent.sock"], ["authorized_keys"], ["id_rsa/x"], ["id_"], ["id_rsa", "id_rsa"],
    Array.from({ length: 17 }, (_, i) => `id_k${i}`), "id_rsa", [7]]) {
    assert.throws(() => parseSshFiles(files), /Invalid SSH file list/);
  }
  assert.throws(() => build(["agent.sock"]), /Invalid SSH file list/);
  assert.deepEqual(sshMounts(profile, ["id_rsa.pub"]), []);
});

test("the SSH profile setting needs the shared home, a relative path and host names", () => {
  assert.doesNotThrow(() => validateSsh(profile));
  for (const bad of [{ ...ssh, path: "/abs" }, { ...ssh, path: "../x" }, { ...ssh, hosts: [] }, { ...ssh, hosts: ["bad host"] },
    { ...ssh, gitConfigMap: "Bad" }, { ...ssh, extra: 1 }]) {
    assert.throws(() => validateSsh({ ...profile, ssh: bad }), /sandbox\.ssh/);
  }
  assert.throws(() => validateSsh({ ...profile, sharedHome: undefined }), /shared home/);
  // The SSH directory can't be reachable through any other mount, or overlap Paseo's state.
  for (const bad of [
    { sharedHome: { ...sharedHome, mounts: [{ subPath: ".ssh", mountPath: "/home/paseo/.ssh-rw", access: "rw" }] } },
    { sharedHome: { ...sharedHome, mounts: [{ subPath: ".config", mountPath: "/home/paseo/.config", access: "rw" }] }, ssh: { ...ssh, path: ".config/ssh" } },
    { ssh: { ...ssh, path: ".paseo/keys" } },
    { ssh: { ...ssh, path: ".claude" } },
    { worktree: { claimName: "home", basePath: "/w" } },
    { sharedHome: { ...sharedHome, mounts: [{ subPath: "keys", mountPath: "/home/paseo/.ssh/extra", access: "ro" }] } },
    { container: { volumeMounts: [{ name: "x", mountPath: "/etc/paseo" }] } },
  ]) {
    assert.throws(() => validateSsh({ ...profile, ...bad }), /must not overlap|must stay clear/);
  }
  const policy = createPolicy({
    profiles: { standard: profile }, principals: { p: { gatewayIdentity: "gateway.test", profiles: ["standard"] } },
  });
  assert.deepEqual(policy.profilesFor("p")[0].ssh, { path: ".ssh", hosts: ["github.com"] });
});

test("the generated Git config keeps the image's own and rewrites only the configured hosts", () => {
  assert.equal(sandboxGitConfig(["github.com", "gitlab.example.com/group/sub"]), [
    '[url "git@github.com:"]', "\tinsteadOf = https://github.com/", "\tinsteadOf = ssh://git@github.com/", "\tinsteadOf = git@github.com:",
    "\tpushInsteadOf = https://github.com/", "\tpushInsteadOf = ssh://git@github.com/", "\tpushInsteadOf = git@github.com:",
    '[url "git@gitlab.example.com:group/sub/"]', "\tinsteadOf = https://gitlab.example.com/group/sub/",
    "\tinsteadOf = ssh://git@gitlab.example.com/group/sub/", "\tinsteadOf = git@gitlab.example.com:group/sub/",
    "\tpushInsteadOf = https://gitlab.example.com/group/sub/", "\tpushInsteadOf = ssh://git@gitlab.example.com/group/sub/",
    "\tpushInsteadOf = git@gitlab.example.com:group/sub/",
    "[include]", "\tpath = /etc/gitconfig",
    "[core]", "\tsshCommand = ssh -o StrictHostKeyChecking=yes -o BatchMode=yes", "",
  ].join("\n"));
});

// Git itself decides: the image's opposite rewrite (Lab #1388) must not send SSH URLs back to https.
test("the generated Git config wins over an image config that rewrites SSH to https", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ssh-gitconfig-"));
  try {
    writeFileSync(join(dir, "image"), '[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n' +
      '\tpushInsteadOf = git@github.com:\n\tpushInsteadOf = ssh://git@github.com/\n');
    const env = { ...process.env, GIT_CONFIG_SYSTEM: join(dir, "system"), GIT_CONFIG_GLOBAL: "/dev/null" };
    execFileSync("git", ["init", "-q", join(dir, "repo")], { env });
    const setScopes = (scopes) => writeFileSync(join(dir, "system"), sandboxGitConfig(scopes).replace("/etc/gitconfig", join(dir, "image")));
    const url = (scopes, input) => {
      setScopes(scopes);
      return execFileSync("git", ["ls-remote", "--get-url", input], { cwd: join(dir, "repo"), encoding: "utf8", env }).trim();
    };
    // Where a push to a remote with this URL goes: pushInsteadOf applies first.
    const pushUrl = (scopes, input) => {
      setScopes(scopes);
      execFileSync("git", ["-C", join(dir, "repo"), "remote", "add", "o", input], { env });
      try {
        return execFileSync("git", ["-C", join(dir, "repo"), "remote", "get-url", "--push", "o"], { encoding: "utf8", env }).trim();
      } finally {
        execFileSync("git", ["-C", join(dir, "repo"), "remote", "remove", "o"], { env });
      }
    };
    for (const input of ["git@github.com:anyshift-io/x", "https://github.com/anyshift-io/x", "ssh://git@github.com/anyshift-io/x"]) {
      for (const scopes of [["github.com"], ["github.com/anyshift-io", "github.com/anyshift-engineering"]]) {
        assert.equal(url(scopes, input), "git@github.com:anyshift-io/x", input);
        assert.equal(pushUrl(scopes, input), "git@github.com:anyshift-io/x", `push ${input}`);
      }
    }
    // Outside the configured owners, the image's own rules still apply.
    assert.equal(url(["github.com/anyshift-io"], "git@github.com:other/y"), "https://github.com/other/y");
    assert.equal(url(["github.com/anyshift-io"], "https://github.com/anyshift-iox/y"), "https://github.com/anyshift-iox/y");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the profile's mounts table lists the SSH files and Git settings with a key placeholder", async () => {
  const { requiredProfileMounts } = await import("./pod.mjs");
  const rows = requiredProfileMounts(profile).filter(({ group }) => group === "SSH");
  assert.ok(rows.some(({ name, access }) => name === "SSH key (id_*)" && access === "ro"), JSON.stringify(rows));
  assert.ok(rows.some(({ name }) => name === "SSH known hosts"));
  assert.ok(rows.some(({ name }) => name === "SSH git settings"));
  assert.ok(rows.every(({ container }) => container === "main"));
  assert.deepEqual(requiredProfileMounts({ ...profile, ssh: undefined }).filter(({ group }) => group === "SSH"), []);
});
