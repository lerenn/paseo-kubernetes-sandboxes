// Releases one sandbox pod whose session writer Kubernetes never confirmed as stopped, for example
// after a grace-0 force delete or a lost node. Run it inside the controller pod, only after proving
// on the node that no container or sandbox remains for the pod:
//
//   kubectl -n <namespace> exec deploy/<controller> -- node /controller/retire-fenced.mjs \
//     --pod <sandbox pod> --uid <sandbox pod UID> --confirm-writer-stopped [--dry-run]
//
// It moves the workspace's session state back to workspaces/ exactly as a normal stop does, removes
// the stale binding and slot, and then releases the session-writer finalizer with UID and resource
// version preconditions. It never deletes session data. See
// docs/setup-advanced.md#recover-a-sandbox-stuck-in-terminating.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { slotWorkspace, stuckTerminatingSeconds } from "./fencing.mjs";
import { inCluster, kubeClient } from "./kubernetes.mjs";
import { label, managedBy } from "./pod.mjs";
import {
  directorySyncMode, sessionControllerUID, sessionFinalizer, sessionStorage, sessionStorageRoot, storageMount,
} from "./session-storage.mjs";

const usage = "Usage: node /controller/retire-fenced.mjs --pod <name> --uid <uid> --confirm-writer-stopped [--dry-run]";
const report = (step, data = {}) => console.log(JSON.stringify({ step, ...data }));
function fail(message) {
  console.error(`retire-fenced: ${message}`);
  process.exit(1);
}

// Every check the release depends on, applied to the pod as it is now.
function checkPod(pod, { name, uid, serviceName, owner, now }) {
  if (!pod) throw new Error(`Pod ${name} no longer exists. Nothing to release.`);
  const { metadata } = pod;
  if (metadata.uid !== uid) throw new Error(`Pod ${name} has UID ${metadata.uid}, not ${uid}. Check the pod again.`);
  if (metadata.labels?.[label.managed] !== managedBy || metadata.labels?.[label.instance] !== serviceName ||
      !metadata.ownerReferences?.some((reference) => reference.uid === owner)) {
    throw new Error(`Pod ${name} is not a sandbox of this controller.`);
  }
  if (!metadata.finalizers?.includes(sessionFinalizer)) {
    throw new Error(`Pod ${name} no longer holds the session-writer finalizer.`);
  }
  const seconds = stuckTerminatingSeconds(pod, now);
  if (seconds === undefined) {
    throw new Error(`Pod ${name} is not stuck: it isn't Terminating for 10 minutes yet, or the controller can ` +
      "confirm its writer stopped and will release it on its own.");
  }
  return seconds;
}

export async function retireFenced({ kube, storage, serviceName, pod: name, uid, dryRun, now = Date.now() }) {
  const owner = (await kube.getService(serviceName)).metadata.uid;
  const context = { name, uid, serviceName, owner, now };
  const pod = await kube.getPod(name);
  const seconds = checkPod(pod, context);
  const workspace = slotWorkspace(pod);
  const bound = await storage.boundPod(workspace);
  if (bound !== undefined && bound !== name) {
    throw new Error(`Workspace ${workspace} is bound to pod ${bound}, not ${name}. Nothing to release here.`);
  }
  report("verified", { pod: name, uid, workspace, terminatingSeconds: seconds });
  if (dryRun) {
    report("dry-run", { wouldRetire: `slots/${name}/${workspace} -> workspaces/${workspace}`, wouldRelease: sessionFinalizer });
    return;
  }
  // The same storage step as a normal stop: the slot moves back to workspaces/, then the binding and
  // the empty slot are removed. It refuses to overwrite an existing workspaces/<workspace>.
  await storage.retire(name, workspace);
  report("storage-retired", { workspace });
  const current = await kube.getPod(name);
  if (!current) {
    report("released", { note: "The pod was already removed." });
    return;
  }
  // Release only the pod that every check above approved, at the version just checked.
  checkPod(current, context);
  await kube.removeFinalizer(current, sessionFinalizer);
  report("released", { pod: name, uid, finalizer: sessionFinalizer });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      pod: { type: "string" }, uid: { type: "string" },
      "confirm-writer-stopped": { type: "boolean" }, "dry-run": { type: "boolean" },
    } }));
  } catch (error) {
    fail(`${error.message}\n${usage}`);
  }
  if (!values.pod || !values.uid) fail(usage);
  if (!values["confirm-writer-stopped"] && !values["dry-run"]) {
    fail("Pass --confirm-writer-stopped only after proving on the node that no container or sandbox remains " +
      `for this pod.\n${usage}`);
  }
  const config = JSON.parse(readFileSync(process.env.CONTROLLER_CONFIG, "utf8"));
  const [{ sessionPersistence: { gid } }] = Object.values(config.profiles);
  const mount = storageMount(readFileSync("/proc/self/mountinfo", "utf8"), sessionStorageRoot);
  const directorySync = directorySyncMode(mount, { nfsSyncExport: process.env.SESSION_STORAGE_NFS_SYNC_EXPORT === "true" });
  try {
    await retireFenced({
      kube: kubeClient({ namespace: process.env.SANDBOX_NAMESPACE, connection: inCluster() }),
      storage: await sessionStorage(sessionStorageRoot, { uid: sessionControllerUID, gid, directorySync }),
      serviceName: process.env.CONTROLLER_SERVICE, pod: values.pod, uid: values.uid, dryRun: values["dry-run"],
    });
  } catch (error) {
    fail(error.message);
  }
}
