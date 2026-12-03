import { chmod, lstat, mkdir, open, readdir, readFile, readlink, rename, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";

export const sessionVolume = "session-storage";
export const sessionStorageRoot = "/sessions";
export const sessionMount = "/var/run/paseo-sessions";
export const sessionFinalizer = "paseo.dev/session-writer";
export const sessionControllerUID = 10001;

const harnessState = new Map([
  ["claude", ["projects"]],
  ["codex", ["sessions", "archived_sessions"]],
]);

export function sessionMappings({ harnesses }) {
  return Object.entries(harnesses).flatMap(([harness, { configDir }]) =>
    (harnessState.get(harness) ?? []).map((directory) => ({ harness, configDir, directory })));
}

// All session state lives in this controller-owned directory of the session PVC,
// never in the claim root. RWX provisioners may reset the export root's mode (Longhorn's
// share-manager sets it to 0777 on every start), so the root's mode is never relied on.
// The controller mounts only this directory, and each pod mounts only its own slot.
export const sessionDataDirectory = "data";

export function sessionSlotSubPath(podName) {
  return sessionDataDirectory + "/slots/" + podName;
}

export function knownSessionHarness(harness) {
  return harnessState.has(harness);
}

const sandboxID = /^sbx-[0-9a-f]{32}$/;
function sandboxDirectory(parent, name) {
  if (!sandboxID.test(name)) throw new Error("Invalid session storage identity.");
  return join(parent, name);
}

async function exists(path) {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("Expected a session storage directory.");
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// Parse /proc/self/mountinfo for the mount at exactly `path`.
export function storageMount(mountinfo, path) {
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-");
    if (separator < 0 || fields[4] !== path) continue;
    const options = new Set([...fields[5].split(","), ...(fields[separator + 3] ?? "").split(",")]);
    return { fsType: fields[separator + 1], options };
  }
  return undefined;
}

// Directory fsync makes renames and links durable. An NFS server exported with `sync`
// commits namespace operations to stable storage before it replies, and some NFS
// servers reject fsync on directories. Skip it only for a hard NFS mount whose export
// the administrator has acknowledged as sync; every other mount must pass fsync.
export function directorySyncMode(mount, { nfsSyncExport = false } = {}) {
  if (!mount) throw new Error("Mount the durable session PVC before starting the controller.");
  if (!nfsSyncExport) return "fsync";
  if (!/^nfs4?$/.test(mount.fsType)) {
    throw new Error("controller.sessionStorage.nfsSyncExport applies only to NFS session storage, but the mount is " + mount.fsType + ".");
  }
  if (mount.options.has("soft") || mount.options.has("softerr")) {
    throw new Error("controller.sessionStorage.nfsSyncExport requires a hard NFS mount. Remove the soft mount option.");
  }
  return "nfs-sync-export";
}

async function fsyncDirectory(path) {
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export async function sessionStorage(root, { uid, gid, directorySync = "fsync", initialize = true }) {
  if (!["fsync", "nfs-sync-export"].includes(directorySync)) throw new Error("Unknown session storage sync mode.");
  const syncDirectory = directorySync === "fsync" ? fsyncDirectory : async () => {};
  // The controller owns structural directories. The sandbox group can write only
  // the per-harness data directories reached through that sandbox's subPath mount.
  const info = await stat(root);
  if (info.uid !== uid || info.gid !== gid || (info.mode & 0o7777) !== 0o2700) {
    throw new Error("The session PVC's data/ directory must exist and belong to the controller UID 10001 and the sandbox GID, with mode 2700. Create it with the bootstrap step, or move a v0.7.0/v0.8.0 root into it. See docs/setup-advanced.md#workspace-session-persistence.");
  }
  async function ensureDirectory(path, mode) {
    try { await mkdir(path, { mode }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.uid !== uid || entry.gid !== gid) {
      throw new Error("Expected a controller-owned session storage directory with the sandbox GID.");
    }
    if ((entry.mode & 0o7777) !== mode) await chmod(path, mode);
  }

  const slots = join(root, "slots");
  const workspaces = join(root, "workspaces");
  const bindings = join(root, "bindings");
  const handoff = join(root, "rolling-replacement.json");
  const pendingHandoff = join(root, "rolling-replacement.tmp");
  async function initializeDirectories() {
    for (const directory of [slots, workspaces, bindings]) {
      await ensureDirectory(directory, 0o2700);
      await syncDirectory(directory);
    }
    await syncDirectory(root);
  }
  if (initialize) await initializeDirectories();

  function workspace(name) { return sandboxDirectory(workspaces, name); }
  function slot(name) { return sandboxDirectory(slots, name); }
  function binding(name) { return sandboxDirectory(bindings, name); }
  async function activeSlot(name) {
    try { return await readlink(binding(name)); }
    catch (error) {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  async function prepareWorkspace(name, mappings) {
    const parent = workspace(name);
    await ensureDirectory(parent, 0o2710);
    for (const { harness, directory } of mappings) {
      const harnessRoot = join(parent, harness);
      await ensureDirectory(harnessRoot, 0o2710);
      await ensureDirectory(join(harnessRoot, directory), 0o2770);
      await syncDirectory(harnessRoot);
    }
    await syncDirectory(parent);
    await syncDirectory(workspaces);
  }

  async function move(source, target, from, to) {
    if (await exists(target)) throw new Error("Session storage already has a destination for this workspace.");
    await rename(source, target);
    await syncDirectory(to);
    await syncDirectory(from);
  }

  async function retire(podName, name) {
    const parent = slot(podName);
    if (name && await exists(sandboxDirectory(parent, name))) {
      await move(sandboxDirectory(parent, name), workspace(name), parent, workspaces);
    }
    await syncDirectory(workspaces);
    if (name && await activeSlot(name) === podName) {
      await unlink(binding(name));
      await syncDirectory(bindings);
    }
    try { await rmdir(parent); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await syncDirectory(slots);
  }

  // Every pod, warm or cold, gets one empty pod-private slot before it is created.
  // A workspace's state lives in workspaces/<id> while no pod holds it, and in
  // slots/<pod>/<id> while that pod is bound to the workspace.
  // Slots whose pod creation is still in flight in this controller process.
  const creating = new Set();
  return {
    initialize: initializeDirectories,
    async requireUnbound(name) {
      if (await activeSlot(name)) throw new Error("Session storage is still bound to a previous sandbox pod.");
    },
    async prepareSlot(podName) {
      creating.add(podName);
      await ensureDirectory(slot(podName), 0o2710);
      await syncDirectory(slots);
    },
    created(podName) { creating.delete(podName); },
    isCreating(podName) { return creating.has(podName); },
    async activate(podName, name, mappings) {
      const parent = slot(podName);
      const target = sandboxDirectory(parent, name);
      const active = await activeSlot(name);
      if (active && active !== podName) throw new Error("Session storage is still bound to a previous sandbox pod.");
      if (!(await exists(parent))) throw new Error("Session storage has no slot for this sandbox pod.");
      // Commit the binding before moving state so a missing old Pod cannot seed empty history.
      if (!active) await symlink(podName, binding(name));
      await syncDirectory(bindings);
      if (await exists(target)) {
        await syncDirectory(parent);
        await syncDirectory(workspaces);
        return;
      }
      await prepareWorkspace(name, mappings);
      await move(workspace(name), target, workspaces, parent);
    },
    retire,
    rollingHandoff: {
      async load() {
        try { return JSON.parse(await readFile(handoff, "utf8")); }
        catch (error) {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }
      },
      async save(item) {
        const file = await open(pendingHandoff, "w", 0o600);
        try {
          await file.writeFile(JSON.stringify(item));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(pendingHandoff, handoff);
        await syncDirectory(root);
      },
      async clear() {
        try { await unlink(handoff); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        await syncDirectory(root);
      },
    },
    // The pod a workspace's session state is bound to, or undefined.
    boundPod: (name) => activeSlot(name),
    // A missing Pod object is insufficient evidence to fence a bound writer.
    async unboundOrphans(livePods) {
      const bound = new Set();
      for (const name of await readdir(bindings)) {
        if (sandboxID.test(name)) bound.add(await activeSlot(name));
      }
      return (await readdir(slots)).filter((podName) =>
        sandboxID.test(podName) && !bound.has(podName) && !livePods.has(podName) && !creating.has(podName));
    },
  };
}

export function sessionWriterStopped(pod) {
  if (!pod.metadata.deletionTimestamp) return false;
  if (!pod.spec.nodeName) return true;
  const main = pod.status?.containerStatuses?.find(({ name }) => name === "main");
  const termination = main?.state?.terminated;
  return Boolean(termination && termination.reason !== "ContainerStatusUnknown" &&
    (termination.containerID || main.containerID));
}

// Run after the launch environment takes effect. The harness keeps its effective config
// root and loads settings and credentials as usual. Bind only the session directories.
const LINK_SESSION_STATE = `
original_umask=$(umask)
umask 077
while [ "$1" != "--" ]; do
  harness=$1; config=$2; target=$3; link=$4; shift 4
  case "$harness" in
    claude) effective=\${CLAUDE_CONFIG_DIR:-\${HOME}/.claude} ;;
    codex) effective=\${CODEX_HOME:-\${HOME}/.codex} ;;
  esac
  if [ "$effective" != "$config" ]; then
    echo "Sandbox $harness config directory differs from its session persistence mapping." >&2
    exit 126
  fi
  [ -d "$target" ] && [ -w "$target" ] &&
    mkdir -p -- "$config" &&
    { ln -sT -- "$target" "$link" 2>/dev/null || [ "$(readlink -- "$link")" = "$target" ]; } ||
    { echo "Sandbox $harness session directory is unavailable or already contains other data." >&2; exit 126; }
done
shift
umask "$original_umask"
exec "$@"
`;

export function sessionCommand({ mappings, workspace }, command) {
  const root = sandboxDirectory(sessionMount, workspace);
  const args = mappings.flatMap(({ harness, configDir, directory }) => [
    harness, configDir, join(root, harness, directory), join(configDir, directory),
  ]);
  return ["sh", "-c", LINK_SESSION_STATE, "sbx-session-storage", ...args, "--", ...command];
}
