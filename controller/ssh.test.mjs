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
  assert.equal(sandboxGitConfig(["github.com", "gitlab.example.com"]), [
    "[include]", "\tpath = /etc/gitconfig",
    '[url "git@github.com:"]', "\tinsteadOf = https://github.com/",
    '[url "git@gitlab.example.com:"]', "\tinsteadOf = https://gitlab.example.com/",
    "[core]", "\tsshCommand = ssh -o StrictHostKeyChecking=yes -o BatchMode=yes", "",
  ].join("\n"));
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
