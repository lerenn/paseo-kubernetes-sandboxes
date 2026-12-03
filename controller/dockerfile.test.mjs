import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the production image packages the Go executables without a Node runtime", () => {
  const definition = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
  const runtime = definition.slice(definition.indexOf("FROM scratch"));
  assert.match(runtime, /^FROM scratch$/m);
  assert.doesNotMatch(runtime, /node|npm|\.mjs/);
  for (const command of ["controller", "gateway", "mcp-relay", "session-bootstrap", "retire-fenced"]) {
    assert.ok(definition.includes(`./cmd/${command}`), `missing build target: ${command}`);
    assert.ok(runtime.includes(`/out/${command} /paseo-${command}`), `missing executable: ${command}`);
  }
  assert.match(runtime, /^ENTRYPOINT \["\/paseo-controller"\]$/m);
});
