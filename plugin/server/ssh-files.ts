import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// SSH files a sandbox mounts read-only (controller/ssh.mjs), discovered in the daemon's home on the shared
// home: private keys named id_* that have a matching .pub, those .pub files, known_hosts and config.
// Only names and file metadata are read here, never contents: no key material is copied, logged or sent.
// Agent sockets, authorized_keys and anything else in the directory are never offered.
export const sshFileName = /^(id_[A-Za-z0-9_-]{1,64}(\.pub)?|known_hosts|config)$/;
const maxFiles = 16;

export type SshSetting = { path: string; hosts: readonly string[] };

// Whether a host has an entry in known_hosts, answered by ssh-keygen. Its output, which holds the host's
// keys, is discarded.
function knownHost(file: string, host: string) {
  return new Promise<boolean>((resolve) => {
    execFile("ssh-keygen", ["-F", host, "-f", file], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

export async function discoverSshFiles(
  { path, hosts }: SshSetting,
  { home = homedir(), warn = console.error }: { home?: string; warn?: (message: string) => void } = {},
): Promise<string[]> {
  const directory = join(home, path);
  const entry = await lstat(directory).catch(() => undefined);
  if (!entry) return [];
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`${directory} must be a real directory for sandboxes to mount SSH keys from it. ` +
      "Point sandbox.ssh.path at one, or set sandbox.ssh.enabled: false.");
  }
  const names = (await readdir(directory)).filter((name) => sshFileName.test(name)).sort();
  const uid = process.getuid?.();
  const offered: string[] = [];
  for (const name of names) {
    const file = join(directory, name);
    const stats = await lstat(file);
    const isPrivate = name.startsWith("id_") && !name.endsWith(".pub");
    if (isPrivate && !names.includes(`${name}.pub`)) continue;
    if (name.endsWith(".pub") && !names.includes(name.slice(0, -4))) continue;
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`${file} must be a regular file, not a symlink, to be mounted in sandboxes.`);
    }
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`${file} must be owned by the daemon user to be mounted in sandboxes.`);
    }
    if (isPrivate && (stats.mode & 0o077) !== 0) {
      throw new Error(`The SSH key ${file} is readable or writable by other users. Run chmod 600 on it before sandboxes mount it.`);
    }
    if (!isPrivate && (stats.mode & 0o022) !== 0) {
      throw new Error(`${file} is writable by other users. Run chmod go-w on it before sandboxes mount it.`);
    }
    // A hard link from elsewhere would let whoever writes that other name change what sandboxes, and
    // ssh on the daemon, read here.
    if (stats.nlink > 1) throw new Error(`${file} has other hard links. Replace it with a single copy before sandboxes mount it.`);
    offered.push(name);
  }
  if (!offered.some((name) => name.startsWith("id_") && !name.endsWith(".pub"))) return [];
  if (offered.length > maxFiles) {
    throw new Error(`${directory} holds more than ${maxFiles} SSH files to mount. Point sandbox.ssh.path at a directory with only the keys sandboxes need.`);
  }
  // With strict host key checking, Git over SSH fails for a host missing from known_hosts. Name the host only.
  for (const host of hosts) {
    if (!offered.includes("known_hosts") || !await knownHost(join(directory, "known_hosts"), host)) {
      warn(`Kubernetes Sandbox: ${host} is not in ${join(directory, "known_hosts")}, so Git over SSH to it fails in sandboxes.`);
    }
  }
  return offered;
}
