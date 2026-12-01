import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { providerFiles } from "./provider-files.js";

// Sandboxes never mount the daemon's provider files directly. The plugin keeps a mirror of them under
// the daemon's home, on the same shared-home volume, and the chart mounts each mirror file read-only
// into the sandbox's main container. The daemon stays the only process that refreshes credentials:
// mapped files lose their refresh tokens, so a sandbox can use the current access token but can never
// rotate the shared refresh token and revoke the daemon's credentials.
export const mirrorRoot = ".paseo-sandbox/credentials";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// Per-harness redaction of the refresh token, applied to the parsed file. Files without an entry are
// copied verbatim. Each entry must leave a file the harness still loads:
// - Claude treats credentials without a refresh token as inference-only and never refreshes them.
// - Codex requires the refresh_token field, so it is emptied; a refresh attempt is rejected without
//   touching the daemon's token.
export const redactions: Readonly<Record<string, (value: Json) => Json>> = Object.freeze({
  ".claude/.credentials.json": (value) => {
    if (!isObject(value.claudeAiOauth)) return value;
    const { refreshToken: _refresh, refreshTokenExpiresAt: _expiry, ...oauth } = value.claudeAiOauth;
    return { ...value, claudeAiOauth: oauth };
  },
  ".codex/auth.json": (value) => {
    if (!isObject(value.tokens)) return value;
    return { ...value, tokens: { ...value.tokens, refresh_token: "" } };
  },
});

export type MirrorResult = { file: string; state: "written" | "unchanged" | "absent" | "refused" };

async function entry(path: string) {
  try { return await lstat(path); } catch { return undefined; }
}

// The mirror content for one provider file, or undefined when it must not be written. The redacted
// content is built in memory: a mapped file that fails to parse is never copied verbatim.
export function mirrorContent(file: string, source: Buffer, log: (message: string) => void): Buffer | undefined {
  const redact = redactions[file];
  if (!redact) return source;
  let parsed: unknown;
  try { parsed = JSON.parse(source.toString("utf8")); } catch {
    log(`Kubernetes Sandbox did not mirror ${file}: it is not valid JSON, and a mapped credentials file is never copied with its refresh token.`);
    return undefined;
  }
  if (!isObject(parsed)) {
    log(`Kubernetes Sandbox did not mirror ${file}: expected a JSON object.`);
    return undefined;
  }
  return Buffer.from(JSON.stringify(redact(parsed)));
}

async function mirrorFile(home: string, file: string, log: (message: string) => void): Promise<MirrorResult> {
  const source = join(home, file);
  const sourceEntry = await entry(source);
  if (!sourceEntry?.isFile()) return { file, state: "absent" };
  const content = mirrorContent(file, await readFile(source), log);
  if (!content) return { file, state: "refused" };
  const target = join(home, mirrorRoot, file);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const existing = await entry(target);
  if (existing?.isSymbolicLink()) {
    log(`Kubernetes Sandbox did not mirror ${file}: ${target} is a symlink.`);
    return { file, state: "refused" };
  }
  if (existing?.isDirectory()) {
    // kubelet creates a directory for a missing subPath. Replace that empty placeholder.
    if ((await readdir(target)).length) {
      log(`Kubernetes Sandbox did not mirror ${file}: ${target} is a non-empty directory.`);
      return { file, state: "refused" };
    }
    await rmdir(target);
  } else if (existing?.isFile() && content.equals(await readFile(target))) {
    return { file, state: "unchanged" };
  }
  // In place, so the inode that running sandboxes have mounted stays the same, and in one write.
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    sourceEntry.mode & 0o777);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return { file, state: "written" };
}

let pending: Promise<unknown> = Promise.resolve();

// Brings every provider file's mirror up to date. Calls are serialized.
export function syncCredentialMirror(home = homedir(), log: (message: string) => void = console.error): Promise<MirrorResult[]> {
  const run = pending.then(async () => {
    let root: string;
    try { root = await realpath(home); } catch { return []; }
    const results: MirrorResult[] = [];
    for (const file of providerFiles) {
      try {
        results.push(await mirrorFile(root, file, log));
      } catch (error) {
        log(`Kubernetes Sandbox could not mirror ${file}: ${error instanceof Error ? error.message : String(error)}`);
        results.push({ file, state: "refused" });
      }
    }
    return results;
  });
  pending = run.catch(() => undefined);
  return run;
}
