import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The image copies the controller's modules by name; a module missing there only shows up as a
// controller that never starts.
test("the image contains every module the controller, Gateway and retire tool import", () => {
  const copied = new Set(readFileSync(new URL("./Dockerfile", import.meta.url), "utf8").match(/controller\/[\w-]+\.mjs/g)
    .map((path) => path.slice("controller/".length)));
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, name] of readFileSync(new URL(`./${file}`, import.meta.url), "utf8").matchAll(/from "\.\/([\w-]+\.mjs)"/g)) visit(name);
  };
  for (const entry of ["server.mjs", "gateway.mjs", "retire-fenced.mjs"]) visit(entry);
  assert.deepEqual([...seen].filter((file) => !copied.has(file)), []);
});
