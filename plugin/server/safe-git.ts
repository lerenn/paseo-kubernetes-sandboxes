import { spawn } from "node:child_process";

// Git run by the daemon in repositories a sandbox can write.
//
// A sandbox pod mounts the repository's common Git directory read-write, so it can plant
// configuration that makes Git execute commands: hooks, fsmonitor, credential helpers, SSH and
// proxy commands, filter drivers, upload-pack overrides, `ext::` transports. Git reads command-line
// configuration (`-c`) after every configuration file, so each such key is pinned here: to a
// harmless value, or to the daemon's own global or system value. Keys the repository may define
// per URL or per driver are enumerated and blanked. This is defence in depth: the repository
// configuration can change between the enumeration and the run, so the sandbox's read-only mount
// of .git/config and hooks remains the primary protection.

type Options = { timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv };

const executingKey = [
  /^credential\..+\.helper$/,
  /^filter\..+\.(clean|smudge|process)$/,
  /^merge\..+\.driver$/,
  /^diff\..+\.(command|textconv)$/,
  /^remote\..+\.(uploadpack|receivepack|vcs)$/,
  /^core\.(hookspath|fsmonitor|sshcommand|askpass|gitproxy|editor|pager|alternaterefscommand)$/,
  /^(sequence\.editor|diff\.external|gpg\..*program|uploadpack\.packobjectshook)$/,
];

function run(cwd: string, args: string[], { timeoutMs = 60_000, maxBuffer = 16 * 1024 * 1024, env }: Options = {}) {
  return new Promise<string>((resolve, reject) => {
    // Its own session, so no prompt can reach the daemon's terminal; a timeout ends the group.
    const child = spawn("git", ["-C", cwd, ...args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never",
        GCM_INTERACTIVE: "never", GIT_PROTOCOL_FROM_USER: "0", GIT_OPTIONAL_LOCKS: "0", ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { if (stdout.length < maxBuffer) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < 64 * 1024) stderr += chunk; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(stdout.trim());
      // Keep Git's own reason: its fatal or error lines, else its first line.
      const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
      const reason = lines.filter((line) => /^(fatal|error):/.test(line)).join(" ") || lines[0];
      reject(new Error(timedOut ? `git ${args.find((arg) => !arg.startsWith("-")) ?? ""} timed out after ${timeoutMs / 1000} s`
        : reason || `git exited with ${code}`));
    });
  });
}

// The daemon's own SSH command and credential helpers, from its global and system configuration.
let trusted: { at: number; args: Promise<string[]> } | undefined;
function trustedArgs() {
  if (trusted && trusted.at > Date.now() - 60_000) return trusted.args;
  const read = (scope: string, key: string) =>
    run("/", ["config", `--${scope}`, "--get-all", key], { timeoutMs: 10_000 }).then((out) => out.split("\n").filter(Boolean), () => []);
  const args = (async () => {
    const helpers = [...await read("system", "credential.helper"), ...await read("global", "credential.helper")];
    const ssh = (await read("global", "core.sshCommand")).at(-1) ?? (await read("system", "core.sshCommand")).at(-1) ??
      process.env.GIT_SSH ?? "ssh";
    return [
      "-c", `core.sshCommand=${ssh}`,
      "-c", "credential.helper=", ...helpers.flatMap((helper) => ["-c", `credential.helper=${helper}`]),
    ];
  })();
  trusted = { at: Date.now(), args };
  return args;
}

// Tests change the daemon's global configuration between cases.
export function forgetTrustedGitConfig() {
  trusted = undefined;
}

const fixed = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.askPass=", "-c", "core.gitProxy=",
  "-c", "core.alternateRefsCommand=", "-c", "credential.interactive=false",
  "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always",
  "-c", "protocol.git.allow=always", "-c", "protocol.file.allow=always", "-c", "protocol.ext.allow=never",
  "-c", "protocol.fd.allow=never", "-c", "fetch.recurseSubmodules=false", "-c", "submodule.recurse=false",
  "-c", "maintenance.auto=false", "-c", "gc.auto=0",
];

// Blank every executing key the repository itself (local or worktree scope, includes followed) sets.
async function repositoryOverrides(cwd: string, location: string[]) {
  const listing = await run(cwd, [...fixed, ...location, "config", "--list", "--show-scope", "--includes"], { timeoutMs: 10_000 }).catch(() => "");
  const overrides: string[] = [];
  for (const line of listing.split("\n")) {
    const [scope, entry] = [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)];
    if (scope !== "local" && scope !== "worktree") continue;
    const key = entry.slice(0, entry.includes("=") ? entry.indexOf("=") : entry.length);
    const lower = key.toLowerCase();
    if (!executingKey.some((pattern) => pattern.test(lower))) continue;
    // Multi-valued keys keep their first value, so these are also pinned on the command line
    // (`git fetch --upload-pack`); the override still covers single-value readers.
    if (/^remote\..+\.uploadpack$/.test(lower)) overrides.push("-c", `${key}=git-upload-pack`);
    else if (/^remote\..+\.receivepack$/.test(lower)) overrides.push("-c", `${key}=git-receive-pack`);
    else overrides.push("-c", `${key}=`);
    if (/^filter\./.test(lower)) overrides.push("-c", `${key.slice(0, key.lastIndexOf("."))}.required=false`);
  }
  return overrides;
}

export async function runSafeGit(cwd: string, args: string[], options: Options = {}) {
  // Leading --git-dir/--work-tree options select the repository; the configuration scan uses them too.
  let split = 0;
  while (["--git-dir", "--work-tree"].includes(args[split] ?? "")) split += 2;
  const location = args.slice(0, split);
  // Pinned values come last, so they win over the blanking of the same keys.
  return run(cwd, [...await repositoryOverrides(cwd, location), ...fixed, ...await trustedArgs(), ...location, ...args.slice(split)], options);
}
