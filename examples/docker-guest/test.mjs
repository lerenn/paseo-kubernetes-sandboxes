// Run against a disposable cluster using an administrator kubeconfig.
// The test installs admission policy and RBAC. Every Pod request is a dry-run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildPod } from "../../controller/pod.mjs";
import { createPolicy } from "../../controller/policy.mjs";

const [kubeconfig, mode] = process.argv.slice(2);
const generated = mode === "--chart";
if (!kubeconfig) throw new Error("Pass the kubeconfig for a disposable Kubernetes cluster.");

const guest = generated ? "paseo-chart-guest" : "paseo-docker-guest";
const standard = guest + "-standard";
const release = generated ? "guest-fixture" : "paseo-docker";
const controller = release + "-sandbox-controller";
const identity = `system:serviceaccount:${guest}:${controller}`;
const replicasetController = "system:serviceaccount:kube-system:replicaset-controller";

function kubectl(args, { input, denied } = {}) {
  const result = spawnSync("kubectl", ["--kubeconfig", kubeconfig, "--request-timeout=10s", ...args], { input, encoding: "utf8" });
  if (result.error) throw result.error;
  if (denied) {
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, denied);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
  return result.stdout;
}

// Applying and deleting admission resources can return before the evaluator sees the change.
async function eventually(check) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await setTimeout(250);
    }
  }
}

const image = (name, digit) => `registry.example.invalid/${name}@sha256:${digit.repeat(64)}`;
const profile = {
  image: image("paseo-workspace", "2"),
  worktree: { claimName: "docker-worktrees", basePath: "/shared/worktrees", subPath: "worktrees" },
  repository: { claimName: "docker-repositories", basePath: "/shared/repositories", subPath: "repositories" },
  docker: { enabled: true, image: image("docker-dind", "3"), sizeLimit: "10Gi" },
  podSpec: { serviceAccountName: "default" },
};
const profileName = generated ? "guest" : "docker";
if (generated) {
  Object.assign(profile.worktree, { claimName: "fixture-worktree", basePath: "/fixture/trees", subPath: "nested/worktrees" });
  Object.assign(profile.repository, { claimName: "fixture-repository", basePath: "/fixture/repos", subPath: "nested/repos" });
  Object.assign(profile.docker, { socketGroup: 1000, storageDriver: "overlay2", sizeLimit: "5Gi" });
}
const gitPath = profile.repository.basePath + "/example/.git";
const pod = (gitDir, spec = profile) => buildPod("sbx-" + "0".repeat(32), "testing", profileName, spec,
  { root: profile.worktree.basePath + "/example", gitDir },
  { apiVersion: "v1", kind: "Service", name: controller, uid: "00000000-0000-4000-a000-000000000000" });
const controllerPod = {
  apiVersion: "v1",
  kind: "Pod",
  metadata: {
    name: controller + "-example",
    labels: { "app.kubernetes.io/name": controller },
    ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: controller + "-rs", uid: "fixture" }],
  },
  spec: {
    serviceAccountName: controller,
    containers: [{
      name: "controller",
      image: image("paseo-controller", "1"),
      env: [
        { name: "CONTROLLER_CONFIG", value: "/config/config.json" },
        { name: "CONTROLLER_SERVICE", value: controller },
        { name: "GATEWAY_CLIENT_CA_FILE", value: "/gateway-trust/ca.crt" },
        { name: "SANDBOX_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
      ],
      securityContext: {
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
        seccompProfile: { type: "RuntimeDefault" },
      },
      volumeMounts: [
        { name: "config", mountPath: "/config", readOnly: true },
        { name: "tls", mountPath: "/tls", readOnly: true },
        { name: "gateway-trust", mountPath: "/gateway-trust", readOnly: true },
        { name: "tmp", mountPath: "/tmp" },
      ],
    }],
    volumes: [
      { name: "config", configMap: { name: controller } },
      { name: "tls", secret: { secretName: "serving" } },
      { name: "gateway-trust", secret: { secretName: "client-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } },
      { name: "tmp", emptyDir: {} },
    ],
  },
};

function install(args) {
  const input = kubectl([...args, "--dry-run=client", "-o", "json"]);
  kubectl(["apply", "-f", "-"], { input });
}

for (const namespace of [guest, standard]) install(["create", "namespace", namespace]);
function helm(profile, ...args) {
  const values = {
    installation: { role: "backend" },
    image: image("paseo-controller", "1"),
    docker: { admission: { enabled: true, profile: profileName } },
    controller: {
      tlsSecretName: "serving",
      gatewayClientCASecretName: "client-ca",
      profiles: { [profileName]: profile },
      principals: { testing: { gatewayIdentity: "gateway.test", profiles: [profileName] } },
    },
  };
  const chart = fileURLToPath(new URL("../../charts/paseo-sandbox-controller", import.meta.url));
  const rendered = spawnSync("helm", ["template", release, chart, "-n", guest, "-f", "-", ...args],
    { input: JSON.stringify(values), encoding: "utf8" });
  if (rendered.error) throw rendered.error;
  return rendered;
}

function installChart(profile, ...args) {
  const rendered = helm(profile, "--show-only", "templates/docker-admission.yaml", ...args);
  assert.equal(rendered.status, 0, rendered.stderr);
  return kubectl(["apply", "-f", "-"], { input: rendered.stdout });
}

const applied = generated ? installChart(profile) :
  kubectl(["apply", "-f", fileURLToPath(new URL("./admission.yaml", import.meta.url))]);
const policyName = applied.match(/validatingadmissionpolicy.admissionregistration.k8s.io\/([^ ]+)/)[1];

for (const [namespace, username, name] of [
  [guest, identity, "docker-controller"],
  [guest, replicasetController, "replicaset-controller"],
  [guest, "test-author", "alternate-author"],
  [standard, identity, "test-author"],
]) {
  install(["-n", namespace, "create", "role", name, "--verb=create", "--resource=pods"]);
  install(["-n", namespace, "create", "rolebinding", name, "--role=" + name, "--user=" + username]);
}
install(["-n", guest, "create", "serviceaccount", controller]);
kubectl(["label", "namespace", guest, "pod-security.kubernetes.io/enforce=baseline", "--overwrite"]);
kubectl(["label", "namespace", standard, "pod-security.kubernetes.io/enforce=baseline", "--overwrite"]);

function dryRun(object, { namespace = guest, user = identity, denied } = {}) {
  return kubectl(["--as", user, "-n", namespace, "create", "--dry-run=server", "-o", "json", "-f", "-"],
    { input: JSON.stringify(object), denied });
}

const ordinary = { apiVersion: "v1", kind: "Pod", metadata: { name: "ordinary" },
  spec: { containers: [{ name: "main", image: "registry.example.invalid/ordinary:1" }] } };
const policyDenial = /The Docker guest admits only/;
dryRun(controllerPod, { user: replicasetController });
await eventually(() => dryRun(ordinary, { user: "test-author", denied: policyDenial }));
dryRun(pod(), { denied: /violates PodSecurity/ });
kubectl(["label", "namespace", guest, "pod-security.kubernetes.io/enforce=privileged", "--overwrite"]);
dryRun(pod());
dryRun(pod(gitPath));
dryRun(pod(), { user: "test-author", denied: policyDenial });
dryRun(ordinary, { user: "test-author", denied: policyDenial });
dryRun(ordinary, { namespace: standard });
dryRun(pod(), { namespace: standard, denied: /violates PodSecurity/ });

const changedImage = pod();
changedImage.spec.containers[1].image = "registry.example.invalid/docker-dind:latest";
dryRun(changedImage, { denied: policyDenial });
const changedClaim = pod();
changedClaim.spec.volumes[0].persistentVolumeClaim.claimName = "other-claim";
dryRun(changedClaim, { denied: policyDenial });
const changedMount = pod();
changedMount.spec.containers[1].volumeMounts[0].subPath = "worktrees/other";
dryRun(changedMount, { denied: policyDenial });
const extraSidecar = pod();
extraSidecar.spec.containers.push(ordinary.spec.containers[0]);
extraSidecar.spec.containers[2].name = "extra";
dryRun(extraSidecar, { denied: policyDenial });
for (const change of [
  { command: ["dockerd"] },
  { args: ["dockerd", "--version"] },
  { env: [{ name: "EXAMPLE", value: "value" }] },
  { readinessProbe: { exec: { command: ["docker", "version"] } } },
  { workingDir: "/tmp" },
]) {
  const changedExecution = pod();
  Object.assign(changedExecution.spec.containers[1], change);
  dryRun(changedExecution, { denied: policyDenial });
}
const typeChecking = JSON.parse(kubectl(["get", "validatingadmissionpolicy", policyName, "-o", "json"]));
// Standalone API servers may omit policy status when the controller manager is absent.
assert.deepEqual(typeChecking.status?.typeChecking?.expressionWarnings ?? [], []);

const sharedHome = {
  claimName: "paseo-home",
  mounts: [
    { subPath: ".codex/auth.json", mountPath: "/home/paseo/.codex/auth.json", access: "ro" },
    { subPath: "provider-fixtures/cache", mountPath: "/home/paseo/.claude/cache", access: "rw" },
  ],
};
if (generated) sharedHome.mounts.push(
  { subPath: ".codex/config.toml", mountPath: "/home/paseo/.codex/config.toml", access: "ro" },
  { subPath: ".claude/.credentials.json", mountPath: "/home/paseo/.claude/.credentials.json", access: "ro" },
  { subPath: ".claude/settings.json", mountPath: "/home/paseo/.claude/settings.json", access: "ro" },
);
const optedIn = { ...profile, worktree: { ...profile.worktree, pathDepth: 1 }, sharedHome };
const policy = createPolicy({
  profiles: { [profileName]: optedIn },
  principals: { testing: { gatewayIdentity: "gateway.test", profiles: [profileName] } },
});
const withHome = () => pod(gitPath, policy.profileFor("testing", profileName));
dryRun(withHome(), { denied: policyDenial });
const exactMounts = Object.fromEntries(sharedHome.mounts.map(({ mountPath, subPath, access }) => [mountPath, [subPath, access]]));
const admission = readFileSync(new URL("./admission.yaml", import.meta.url), "utf8")
  .replace('expression: "{}"', "expression: " + JSON.stringify(JSON.stringify(exactMounts)));
if (generated) {
  installChart({ ...optedIn, sharedHome: {
    claimName: sharedHome.claimName, providers: { codex: true, claude: true }, mounts: [sharedHome.mounts[1]],
  } });
  const invalid = helm({ ...profile, image: "registry.example.invalid/workspace:latest" });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /requires digest-pinned/);

  const storage = helm(profile, "--show-only", "templates/storage.yaml",
    "--set", "namespace.create=true,namespace.labels.pod-security\\.kubernetes\\.io/enforce=baseline",
    "--set-json", 'persistentVolumeClaims={"paseo-home":{"size":"5Gi","volumeName":"home-alias","storageClassName":"","accessModes":["ReadWriteMany"]}}');
  assert.equal(storage.status, 0, storage.stderr);
  assert.match(storage.stdout, /pod-security.kubernetes.io\/enforce: baseline/);
  assert.match(storage.stdout, /storageClassName: ""/);
  assert.match(storage.stdout, /volumeName: "home-alias"/);
  const unsafe = helm(profile, "--set", "namespace.create=true,namespace.labels.pod-security\\.kubernetes\\.io/enforce=privileged");
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /after verifying its Deny binding/);
} else {
  kubectl(["apply", "-f", "-"], { input: admission });
}
await eventually(() => dryRun(withHome()));
for (const change of [
  (p) => delete p.spec.containers[0].volumeMounts.find((m) => m.name === "shared-home").subPath,
  (p) => p.spec.containers[0].volumeMounts.find((m) => m.name === "shared-home").readOnly = false,
  (p) => p.spec.containers[0].volumeMounts.find((m) => m.name === "shared-home").mountPath = "/home/paseo",
  (p) => p.spec.volumes.find((v) => v.name === "shared-home").persistentVolumeClaim.claimName = "other",
  (p) => p.spec.containers[1].volumeMounts.push(p.spec.containers[0].volumeMounts.find((m) => m.name === "shared-home")),
]) {
  const changed = withHome();
  change(changed);
  dryRun(changed, { denied: policyDenial });
}
const standardWithHome = pod(undefined, { ...optedIn, docker: undefined });
dryRun(standardWithHome, { namespace: standard });
if (!generated) {
  const staged = installChart(optedIn);
  const newPolicy = staged.match(/validatingadmissionpolicy.admissionregistration.k8s.io\/([^ ]+)/)[1];
  const alteredController = structuredClone(controllerPod);
  alteredController.spec.containers[0].env = [];
  await eventually(() => dryRun(alteredController, { user: replicasetController, denied: new RegExp(newPolicy) }));
  dryRun(withHome());
  dryRun(controllerPod, { user: replicasetController });
  kubectl(["delete", "validatingadmissionpolicybinding", policyName]);
  await eventually(() => dryRun(ordinary, { user: "test-author", denied: new RegExp(newPolicy) }));
  dryRun(withHome());
}
if (generated) {
  const mcpRelay = {
    upstreamURL: "https://mcp.internal.example/mcp/agents", caSecretName: "paseo-mcp-ca",
    image: image("paseo-controller", "1"),
  };
  const relayArgs = ["--set", `controller.mcpRelay.upstreamURL=${mcpRelay.upstreamURL},controller.mcpRelay.caSecretName=${mcpRelay.caSecretName}`];
  const relayed = () => pod(gitPath, { ...optedIn, mcpRelay });
  dryRun(relayed(), { denied: policyDenial });
  installChart(optedIn, ...relayArgs);
  await eventually(() => dryRun(relayed()));
  dryRun(withHome(), { denied: policyDenial });
  for (const change of [
    (p) => p.spec.containers[2].image = "registry.example.invalid/relay:latest",
    (p) => p.spec.containers[2].env[0].value = "https://other.internal/mcp/agents",
    (p) => p.spec.containers[2].volumeMounts[0].readOnly = false,
    (p) => p.spec.volumes.at(-1).secret.secretName = "other-ca",
    (p) => Object.assign(p.spec.containers[2].securityContext, {
      privileged: true, allowPrivilegeEscalation: true,
    }),
    (p) => p.spec.containers[2].command = ["/bin/sh"],
  ]) {
    const altered = relayed();
    change(altered);
    dryRun(altered, { denied: policyDenial });
  }
  installChart({ ...optedIn, mcpRelayEnabled: false }, ...relayArgs);
  await eventually(() => dryRun(withHome()));
  dryRun(relayed(), { denied: policyDenial });
}
console.log("Docker guest allowed and denied admission cases passed with server-side dry-run.");
