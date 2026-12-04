import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
let builder;

function fixture(input) {
  if (!builder) {
    const directory = mkdtempSync(join(tmpdir(), "paseo-test-fixture-"));
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
    builder = join(directory, "testfixture");
    execFileSync("go", ["build", "-o", builder, "./internal/testfixture"], { cwd: root, stdio: "inherit" });
  }
  return JSON.parse(execFileSync(builder, { input: JSON.stringify(input), encoding: "utf8" }));
}

export function buildPod(name, principal, profileName, profile, request, owner) {
  return fixture({ name, principal, profileName, profile, request, owner });
}

export function validateProfile(profileName, profile) {
  return fixture({ profileName, profile });
}

// Wire identity shared by the Go release and the pinned v0.8.19 migration fixture.
export function sandboxName(principal, workspace, instance) {
  const digest = createHash("sha256").update(JSON.stringify([instance, principal, workspace])).digest("hex");
  return "sbx-" + digest.slice(0, 32);
}
