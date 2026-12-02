import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

// A launcher started by Paseo without the launch hook (a harness respawned with its saved wrap) finds
// no sandbox: it asks here, and the plugin runs the same launch as the hook, with all its checks.
// The socket lives in a directory only the daemon user can enter.
export async function serveEnsureSocket(
  directory: string,
  ensure: (request: { workspaceId: string; cwd: string }) => Promise<void>,
  log: (message: string) => void = (message) => console.error(message),
): Promise<{ path: string; close(): Promise<void> } | undefined> {
  // Each plugin instance has its own socket, so a reload never removes the new instance's.
  const path = join(directory, `ensure-${randomBytes(6).toString("hex")}.sock`);
  // Unix socket paths are limited to about 104 bytes.
  if (Buffer.byteLength(path) > 100) {
    log(`Kubernetes Sandbox: ${path} is too long for a socket; respawned agents won't restart a missing sandbox.`);
    return undefined;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await rm(path, { force: true });
  const server: Server = createServer((socket) => {
    let input = "";
    socket.setEncoding("utf8");
    socket.setTimeout(150_000, () => socket.destroy());
    socket.on("error", () => {});
    const read = (chunk: string) => {
      input += chunk;
      if (input.length > 4096) return void socket.destroy();
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      // One request per connection.
      socket.off("data", read);
      let request: { workspaceId?: unknown; cwd?: unknown };
      try { request = JSON.parse(input.slice(0, newline)); } catch { return void socket.end(JSON.stringify({ error: "Invalid request." })); }
      const { workspaceId, cwd } = request;
      if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 200 || typeof cwd !== "string" || !cwd.startsWith("/")) {
        return void socket.end(JSON.stringify({ error: "Invalid request." }));
      }
      ensure({ workspaceId, cwd }).then(
        () => socket.end(JSON.stringify({ ok: true })),
        (error: unknown) => socket.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
      );
    };
    socket.on("data", read);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  await chmod(path, 0o600);
  return {
    path,
    close: () => new Promise<void>((resolve) => server.close(() => void rm(path, { force: true }).finally(resolve))),
  };
}
