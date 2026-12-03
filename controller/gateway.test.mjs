import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { connect, constants, createSecureServer } from "node:http2";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createGateway, shutdownGateway } from "./gateway.mjs";
import { trackConnections } from "./http-drain.mjs";
import { createPolicy } from "./policy.mjs";

const token = (character) => character.repeat(43);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const path = "/v1/sandboxes/workspace%2Fexample";
const auth = (value) => ({ authorization: `Bearer ${value}` });

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `https://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { commandFixture = false, launchFailure, controllerApi, controllerSupported, refuseApi = false } = {}) {
  const state = mkdtempSync(join(tmpdir(), "paseo-gateway-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync("openssl", args, { cwd: state, stdio: "ignore" });
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-days", "1", "-subj", "/CN=Testing CA", "-keyout", "ca.key", "-out", "ca.crt");
  function issue(name, extension) {
    openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-subj", "/CN=" + name, "-keyout", name + ".key", "-out", name + ".csr");
    writeFileSync(join(state, "ext"), extension);
    openssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.crt", "-CAkey", "ca.key",
      "-CAcreateserial", "-days", "1", "-extfile", "ext", "-out", name + ".crt");
    return { key: readFileSync(join(state, name + ".key")), cert: readFileSync(join(state, name + ".crt")) };
  }
  const tls = issue("server", "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth");
  const gatewayIdentity = "gateway.internal.test";
  const issueClient = (name, identity) => issue(name, `subjectAltName=DNS:${identity}\nextendedKeyUsage=clientAuth`);
  const legitimate = issueClient("client", gatewayIdentity);
  const rogue = issueClient("rogue", "other.internal.test");
  const renewed = issueClient("renewed", gatewayIdentity);
  const ca = readFileSync(join(state, "ca.crt"));
  const files = new Map([["ca", ca], ["/credentials/tls.key", legitimate.key], ["/credentials/tls.crt", legitimate.cert]]);
  const accesses = [];
  let onCancel;
  let connections;
  function backend(name, privileged, credentials) {
    const sandboxes = new Map();
    const policy = createPolicy({
      profiles: { shared: {
        image: "workspace", worktree: { claimName: "workspace", basePath: "/workspace" },
        ...(privileged ? { docker: { enabled: true, image: "docker" } } : {}),
      } },
      principals: Object.fromEntries(credentials.map((principal) => [principal, { gatewayIdentity, profiles: ["shared"] }])),
    });
    const server = createSecureServer({ ...tls, ca, requestCert: true, rejectUnauthorized: true });
    t.after(() => { server.close(); });
    server.on("request", async (req, res) => {
      assert.equal(req.headers.authorization, undefined);
      const owner = policy.authenticateGateway(req.socket, req.headers["x-paseo-backend-principal"]);
      accesses.push([name, req.method, req.url, owner]);
      assert.equal(req.headers["x-paseo-sandbox-api"], "2");
      const api = typeof controllerApi === "function" ? controllerApi(req) : controllerApi;
      if (api !== undefined) res.setHeader("x-paseo-sandbox-api", api);
      if (controllerSupported !== undefined) res.setHeader("x-paseo-sandbox-api-supported", controllerSupported);
      if (refuseApi) {
        res.writeHead(409, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "The Gateway speaks sandbox API 2, but this controller supports 3. Upgrade the Gateway, every backend and the Paseo plugin to the same release.", sandboxApi: { supported: [3] } }));
      }
      const reply = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (!owner) return reply(401, { error: "Authentication required." });
      if (req.url === "/v1/profiles") {
        return reply(200, { profiles: policy.profilesFor(owner) });
      }
      if (req.url === "/v1/profiles/shared/mounts") {
        if (req.method === "GET") return reply(200, { owner, privileged });
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        return reply(200, { owner, update: JSON.parse(Buffer.concat(chunks)) });
      }
      const key = owner + ":" + req.url.replace(/\/exec$/, "");
      if (req.method === "PUT") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        assert.equal(body.profile, "shared");
        assert.equal(body.privileged, privileged);
        if (launchFailure) return reply(launchFailure.status, { error: launchFailure.error });
        sandboxes.set(key, { profile: "shared", phase: "Running", ready: true, deleting: false });
      }
      if (req.method === "DELETE") sandboxes.delete(key);
      if (req.method === "POST") {
        if (!sandboxes.has(key)) return reply(409, { error: "Sandbox is not ready." });
        assert.equal(req.headers["x-paseo-sandbox-profile"], "shared");
        assert.equal(req.headers["x-paseo-sandbox-privileged"], String(privileged));
        res.once("close", () => onCancel?.());
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.flushHeaders();
        if (commandFixture) {
          req.once("data", (start) => {
            assert.equal(start[0], 0);
            const args = JSON.parse(start.subarray(5, 5 + start.readUInt32BE(1)));
            assert.deepEqual(args.command, ["fixture"]);
            res.end(Buffer.from([1, 0, 0, 0, 2, 111, 107, 3, 0, 0, 0, 1, 0]));
          });
        } else {
          req.pipe(res);
        }
        return;
      }
      reply(req.method === "DELETE" ? 202 : 200, { sandbox: sandboxes.get(key) ?? null });
    });
    return server;
  }
  const backends = {
    safe: { url: await listen(backend("safe", false, ["alice", "bob"])), caFile: "ca", clusterDisplayName: "Standard Lab" },
    dind: { url: await listen(backend("dind", true, ["bob"])), caFile: "ca", clusterDisplayName: "Docker Lab" },
  };
  const config = {
    backends,
    profiles: {
      standard: { backend: "safe", profile: "shared", privileged: false },
      docker: { backend: "dind", profile: "shared", privileged: true },
    },
    principals: {
      alice: { tokenSha256: hash(token("A")), profiles: ["standard"], backendPrincipals: { safe: "alice" } },
      bob: { tokenSha256: hash(token("B")), profiles: ["standard", "docker"], backendPrincipals: { safe: "bob", dind: "bob" } },
    },
  };
  let url;
  let gateway;
  async function start() {
    gateway = createGateway({ config, state, tls, load: (key) => files.get(key) });
    connections = trackConnections(gateway);
    url = await listen(gateway);
  }
  async function stop() {
    connections.destroy();
    await new Promise((resolve) => gateway.close(resolve));
  }
  await start();
  t.after(stop);
  function call(method, path, user, data, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(url + path, { method, ca, agent: false, headers: {
        ...auth(token(user)), ...(data ? { "content-type": "application/json" } : {}), ...headers,
      } }, async (res) => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve(Object.defineProperty([res.statusCode, JSON.parse(Buffer.concat(chunks))], "headers", { value: res.headers }));
      });
      req.on("error", reject);
      req.end(data ? JSON.stringify(data) : undefined);
    });
  }
  return {
    call, accesses, config, address: () => url, ca, start, stop, gateway: () => gateway,
    drain: (graceMs, release) => shutdownGateway(gateway, connections, graceMs, release),
    useClient(material) {
      files.set("/credentials/tls.key", material.key);
      files.set("/credentials/tls.crt", material.cert);
    },
    rogue, renewed, legitimate, files, serverCert: tls.cert, state,
    cancelled: () => new Promise((resolve) => { onCancel = resolve; }),
  };
}

test("gateway drain reports unready and refuses new requests", { timeout: 10000 }, async (t) => {
  const { call, gateway } = await fixture(t);
  assert.deepEqual(await call("GET", "/healthz", "X"), [200, { ok: true, type: "gateway" }]);
  gateway().beginDrain();
  assert.deepEqual(await call("GET", "/healthz", "X"), [503, { ok: false, type: "gateway" }]);
  assert.deepEqual(await call("GET", "/v1/profiles", "A"), [503, { error: "Gateway is draining." }]);
});

test("SIGTERM drain lets an active exec stream finish and rejects a fresh stream", { timeout: 10000 }, async (t) => {
  const { call, address, ca, drain } = await fixture(t);
  await call("PUT", path, "A", { profile: "standard" });
  const session = connect(address(), { ca });
  t.after(() => session.destroy());
  const launch = () => session.request({ ":method": "POST", ":path": path + "/exec", ...auth(token("A")),
    "x-paseo-sandbox-profile": "standard" });
  const active = launch();
  active.write("start");
  await once(active, "response");
  const closed = once(session, "close");
  const draining = drain(1000);
  const fresh = launch();
  fresh.end();
  assert.equal((await once(fresh, "response"))[0][":status"], 503);
  fresh.resume();
  active.end("finished after SIGTERM");
  const chunks = [];
  for await (const chunk of active) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), "startfinished after SIGTERM");
  await draining;
  await closed;
});

test("SIGTERM closes an idle HTTP/2 session before the drain deadline", { timeout: 1000 }, async (t) => {
  const { address, ca, drain } = await fixture(t);
  const session = connect(address(), { ca });
  t.after(() => session.destroy());
  const idle = session.request({ ":method": "GET", ":path": "/healthz" });
  idle.resume();
  await once(idle, "end");
  const closed = once(session, "close");
  await drain(10_000);
  await closed;
});

test("Gateway drain deadline closes streams and still waits for the admitted mutation", { timeout: 10000 }, async (t) => {
  const { call, address, ca, drain } = await fixture(t);
  await call("PUT", path, "A", { profile: "standard" });
  const session = connect(address(), { ca });
  t.after(() => session.destroy());
  const active = session.request({ ":method": "POST", ":path": path + "/exec", ...auth(token("A")),
    "x-paseo-sandbox-profile": "standard" });
  active.write("start");
  await once(active, "response");
  const closed = once(active, "close");
  let finishMutation;
  const release = new Promise((resolve) => { finishMutation = resolve; });
  let stopped = false;
  const draining = drain(25, release).then(() => { stopped = true; });
  await closed;
  assert.equal(session.destroyed, true);
  assert.equal(stopped, false);
  finishMutation();
  await draining;
});

test("gateway filters discovery and routes colliding backend profile IDs with durable ownership", { timeout: 10000 }, async (t) => {
  const { call, accesses, config, start, stop } = await fixture(t);
  assert.deepEqual(await call("GET", "/healthz", "X"), [200, { ok: true, type: "gateway" }]);
  assert.equal((await call("GET", "/v1/profiles", "C"))[0], 401);
  const [, alice] = await call("GET", "/v1/profiles", "A");
  assert.deepEqual(alice.profiles.map(({ id, controller, clusterDisplayName }) => [id, controller, clusterDisplayName]), [["standard", "safe", "Standard Lab"]]);
  assert.equal((await call("PUT", path, "A", { profile: "docker" }))[0], 403);
  assert.equal((await call("PUT", path, "A", { profile: "standard", privileged: true }))[0], 409);
  assert.ok(accesses.every(([backend]) => backend === "safe"));
  const [, bob] = await call("GET", "/v1/profiles", "B");
  assert.deepEqual(bob.profiles.map(({ id, controller, clusterDisplayName }) => [id, controller, clusterDisplayName]), [["standard", "safe", "Standard Lab"], ["docker", "dind", "Docker Lab"]]);
  assert.equal((await call("PUT", path, "B", { profile: "docker" }))[1].sandbox.profile, "docker");
  assert.deepEqual(await call("GET", path, "A"), [200, { sandbox: null }]);
  assert.equal((await call("DELETE", path, "A"))[0], 202);
  assert.equal((await call("PUT", path, "A", { profile: "standard" }))[1].sandbox.profile, "standard");
  assert.equal((await call("PUT", path, "B", { profile: "standard" }))[0], 409);
  await stop();
  await start();
  assert.equal((await call("GET", path, "B"))[1].sandbox.profile, "docker");
  assert.equal((await call("GET", path, "A"))[1].sandbox.profile, "standard");
  assert.equal((await call("DELETE", path, "B"))[0], 202);
  assert.deepEqual(await call("GET", path, "B"), [200, { sandbox: null }]);
  assert.equal((await call("PUT", path, "B", { profile: "standard" }))[1].sandbox.profile, "standard");
  assert.equal((await call("GET", path, "A"))[1].sandbox.profile, "standard");

  const another = "/v1/sandboxes/another";
  assert.equal((await call("PUT", another, "B", { profile: "docker" }))[0], 200);
  await stop();
  config.principals.bob.profiles = ["standard"];
  await start();
  const count = accesses.length;
  assert.equal((await call("GET", another, "B"))[0], 403);
  assert.equal((await call("DELETE", another, "B"))[0], 403);
  assert.equal((await call("PUT", another, "B", { profile: "standard" }))[0], 403);
  assert.equal(accesses.length, count);
});

test("gateway relays a controller admission denial after successful discovery", { timeout: 10000 }, async (t) => {
  const launchFailure = { status: 403, error: "Kubernetes rejected the sandbox pod request." };
  const { call } = await fixture(t, { launchFailure });
  assert.ok((await call("GET", "/v1/profiles", "B"))[1].profiles.some(({ id }) => id === "docker"));
  assert.deepEqual(await call("PUT", path, "B", { profile: "docker" }), [403, { error: launchFailure.error }]);
});

test("gateway preserves HTTP/2 input, output, resize bytes, half-close, and cancellation", { timeout: 10000 }, async (t) => {
  const { call, address, ca, cancelled } = await fixture(t);
  await call("PUT", path, "A", { profile: "standard" });
  assert.equal((await call("POST", path + "/exec", "A"))[0], 505);
  const session = connect(address(), { ca });
  t.after(() => session.destroy());
  const launch = (profile) => session.request({
    ":method": "POST", ":path": path + "/exec", ...auth(token("A")), "x-paseo-sandbox-profile": profile,
  });
  const rejected = launch("docker");
  rejected.end();
  assert.equal((await once(rejected, "response"))[0][":status"], 409);
  rejected.resume();

  const stream = launch("standard");
  stream.write(Buffer.from([1, 0, 0, 0, 2, 123, 125]));
  const [headers] = await once(stream, "response");
  assert.equal(headers[":status"], 200);
  const resize = Buffer.from([4, 0, 0, 0, 2, 123, 125]);
  const payload = Buffer.alloc(512 * 1024, 7);
  stream.write(resize);
  stream.end(payload);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.from([1, 0, 0, 0, 2, 123, 125]), resize, payload]));

  const active = launch("standard");
  active.write("start");
  await once(active, "response");
  const finished = cancelled();
  active.close(constants.NGHTTP2_CANCEL);
  await finished;
  session.destroy();
});

test("mTLS rejects unrelated identities and verifies the controller, with stable ownership after renewal", { timeout: 10000 }, async (t) => {
  const { call, useClient, rogue, renewed, legitimate, files, serverCert, ca, config, stop, start } = await fixture(t);
  const profilesPath = "/v1/gateway/profiles";
  assert.equal((await call("PUT", path, "B", { profile: "docker", privileged: true }))[0], 200);
  useClient(rogue);
  assert.deepEqual((await call("GET", profilesPath, "B"))[1].profiles, []);
  assert.equal((await call("GET", path, "B"))[0], 403);
  useClient(renewed);
  assert.equal((await call("GET", path, "B"))[1].sandbox.profile, "docker");

  await stop();
  config.principals.bob.backendPrincipals.dind = "ungranted";
  await start();
  assert.equal((await call("GET", path, "B"))[0], 403);

  useClient(legitimate);
  files.set("ca", serverCert);
  assert.equal((await call("GET", profilesPath, "A"))[0], 503);
  files.set("ca", ca);
  assert.equal((await call("GET", profilesPath, "A"))[0], 200);
});

test("the launcher verifies the Gateway and streams through the versioned HTTP/2 route", { timeout: 10000 }, async (t) => {
  const { call, address, state } = await fixture(t, { commandFixture: true });
  await call("PUT", path, "A", { profile: "standard" });
  writeFileSync(join(state, "token"), token("A"));
  const launcher = fileURLToPath(new URL("../plugin/launcher/sandbox-exec.mjs", import.meta.url));
  const result = await promisify(execFile)(process.execPath, [
    launcher, "--url", address(), "--token-file", join(state, "token"), "--ca-file", join(state, "ca.crt"),
    "--workspace", "workspace/example", "--profile", "standard", "--privileged", "false", "--cwd", "/workspace", "--", "fixture",
  ]);
  assert.equal(result.stdout, "ok");
});


test("gateway scopes mount reads and edits to authorized aliases and forwards only approved selectors", async (t) => {
  const { call, accesses, state } = await fixture(t);
  const mounts = (alias) => `/v1/gateway/profiles/${alias}/mounts`;
  assert.equal((await call("GET", mounts("standard"), "X"))[0], 401);
  assert.equal((await call("GET", mounts("docker"), "A"))[0], 403);
  assert.equal((await call("GET", mounts("shared"), "A"))[0], 403);
  assert.equal(accesses.length, 0);
  assert.deepEqual(await call("GET", mounts("standard"), "A"), [200, { owner: "alice", privileged: false }]);
  assert.deepEqual(await call("GET", mounts("docker"), "B"), [200, { owner: "bob", privileged: true }]);
  assert.equal((await call("PUT", mounts("docker"), "B", {}))[0], 403);
  assert.equal((await call("PUT", mounts("standard"), "A", { id: "../escape", enabled: true }))[0], 400);
  const update = { id: "sample", enabled: true, revision: "a".repeat(64) };
  assert.deepEqual(await call("PUT", mounts("standard"), "A", {
    ...update, claimName: "unapproved", mountPath: "/etc",
  }), [200, { owner: "alice", update }]);
  assert.ok(accesses.some(([backend, method, path, owner]) =>
    backend === "safe" && method === "PUT" && path === "/v1/profiles/shared/mounts" && owner === "alice"));
  assert.ok(!readdirSync(state).some((file) => file.endsWith(".json")));
});

test("gateway and controllers refuse an unsupported sandbox API level loudly and accept older peers", { timeout: 10000 }, async (t) => {
  const current = await fixture(t, { controllerApi: "2" });
  const launch = { profile: "standard", root: "/workspace/example" };
  const response = await current.call("PUT", path, "A", launch);
  const [status] = response;
  const { headers } = response;
  assert.equal(status, 200);
  assert.equal(headers["x-paseo-sandbox-api"], "2");
  // A plugin from before the handshake sends no header; a future plugin is told what to install.
  assert.equal((await current.call("GET", "/v1/profiles", "A"))[0], 200);
  const [refused, refusal] = await current.call("GET", "/v1/profiles", "A", undefined, { "x-paseo-sandbox-api": "3" });
  assert.equal(refused, 409);
  assert.match(refusal.error, /Paseo plugin speaks sandbox API 3, but this Gateway supports 2/);

  // A controller on an unsupported level fails every operation with its backend and both levels named.
  const skewed = await fixture(t, { controllerApi: "3" });
  for (const [method, target, data] of [["GET", "/v1/profiles"], ["PUT", path, launch]]) {
    const [code, body] = await skewed.call(method, target, "A", data);
    assert.equal(code, 502, method + " " + target);
    assert.match(body.error, /controller for backend safe speaks sandbox API 3, but this Gateway supports 2\. Upgrade the Gateway, every backend and the Paseo plugin/);
  }
  // The refused launch saved no route, so the Gateway reports no sandbox without contacting the controller.
  assert.deepEqual(await skewed.call("GET", path, "A"), [200, { sandbox: null }]);

  // A request is served at the level it names, and the health check answers any prober.
  const named = await current.call("GET", "/v1/profiles", "A", undefined, { "x-paseo-sandbox-api": "2" });
  assert.equal(named[0], 200);
  assert.equal(named.headers["x-paseo-sandbox-api"], "2");
  const [offered, offerRefusal] = await current.call("GET", "/v1/profiles", "A", undefined, { "x-paseo-sandbox-api": "2,3" });
  assert.equal(offered, 409);
  assert.deepEqual(offerRefusal.sandboxApi, { supported: [2] });
  assert.equal((await current.call("GET", "/healthz", "X", undefined, { "x-paseo-sandbox-api": "9" }))[0], 200);

  // A newer controller that still serves level 2 is used at level 2; one that dropped it is refused.
  const newer = await fixture(t, { controllerApi: "2", controllerSupported: "2,3" });
  assert.equal((await newer.call("PUT", path, "A", launch))[0], 200);
  const dropped = await fixture(t, { controllerApi: "3", controllerSupported: "3" });
  const [droppedStatus, droppedBody] = await dropped.call("PUT", path, "A", launch);
  assert.equal(droppedStatus, 502);
  assert.match(droppedBody.error, /controller for backend safe speaks sandbox API 3/);

  // A controller that refuses the Gateway's offer is reported with its own message, not a generic failure.
  const refusing = await fixture(t, { refuseApi: true });
  const [code, body] = await refusing.call("GET", "/v1/profiles", "A");
  assert.equal(code, 502);
  assert.match(body.error, /this controller supports 3\. Upgrade the Gateway/);
});

test("the Gateway refuses a command stream from a controller on an unsupported sandbox API level", { timeout: 10000 }, async (t) => {
  const { call, address, ca } = await fixture(t, { controllerApi: (req) => req.method === "POST" ? "3" : "2" });
  assert.equal((await call("PUT", path, "A", { profile: "standard", root: "/workspace/example" }))[0], 200);
  const session = connect(address(), { ca });
  t.after(() => session.destroy());
  const stream = session.request({ ":method": "POST", ":path": path + "/exec", ...auth(token("A")),
    "content-type": "application/octet-stream" });
  const [headers] = await once(stream, "response");
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(headers[":status"], 502);
  assert.match(JSON.parse(Buffer.concat(chunks)).error, /controller for backend safe speaks sandbox API 3/);
});
