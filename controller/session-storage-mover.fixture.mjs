// Test helper: move one workspace between two pod slots until killed.
import { sessionMappings, sessionStorage } from "./session-storage.mjs";

const [root, workspace, ...pods] = process.argv.slice(2);
const mappings = sessionMappings({ harnesses: { claude: { configDir: "/home/paseo/.claude" },
  codex: { configDir: "/home/paseo/.codex" } } });
const storage = await sessionStorage(root, { uid: process.getuid(), gid: process.getgid() });
process.send?.("ready");
for (let i = 0; ; i++) {
  const pod = pods[i % pods.length];
  await storage.prepareSlot(pod);
  storage.created(pod);
  await storage.activate(pod, workspace, mappings);
  await storage.retire(pod, workspace);
}
