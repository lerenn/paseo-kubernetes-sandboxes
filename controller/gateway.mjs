import { compatibleSandboxApi, IncompatibleSandboxApi, initialSandboxApi, levelForPeer, negotiateSandboxApi, refusal,
  sandboxApiHeader, sandboxApiSupported, sandboxApiSupportedHeader } from "./sandbox-api.mjs";

// The level to write each backend's requests at: the oldest level until the backend advertises
// its supported levels, then the highest shared one.
const backendLevels = new Map();
const levelFor = (route) => backendLevels.get(route.backend) ?? initialSandboxApi;
// Learn from a controller response; returns whether the level to use changed.
function recordLevel(route, headers) {
  const before = levelFor(route);
  if (!compatibleSandboxApi(headers[sandboxApiHeader]) && headers[":status"] !== 409) {
    throw new IncompatibleSandboxApi(`controller for backend ${route.backend}`, headers[sandboxApiHeader]);
  }
  const next = levelForPeer(headers[sandboxApiSupportedHeader]);
  if (next === undefined) {
    throw new IncompatibleSandboxApi(`controller for backend ${route.backend}`, headers[sandboxApiSupportedHeader]);
  }
  backendLevels.set(route.backend, next);
  return next !== before;
}
import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { connect, createSecureServer, constants } from "node:http2";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readTLS, reloadTLS, validateTLS } from "./tls.mjs";

const id = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const sandboxPath = (key, alias) => `/v1/sandboxes/gw-${digest(JSON.stringify([key, alias]))}`;

function requireConfig(condition, message) {
  if (!condition) throw new Error(message);
}

function gatewayPolicy(config) {
  const backends = new Map();
  for (const [name, backend] of Object.entries(config.backends ?? {})) {
    const url = new URL(backend.url);
    requireConfig(id.test(name) && url.href === `${url.origin}/` && url.protocol === "https:",
      "Each backend requires an ID and an HTTPS origin.");
    const clusterDisplayName = typeof backend.clusterDisplayName === "string"
      ? backend.clusterDisplayName.trim() : backend.clusterDisplayName;
    requireConfig(clusterDisplayName === undefined ||
      (typeof clusterDisplayName === "string" && clusterDisplayName.length <= 80 &&
        /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(clusterDisplayName)),
    "Each backend clusterDisplayName must be a display name of 1–80 characters.");
    backends.set(name, { origin: url.origin, caFile: backend.caFile ?? "/credentials/ca.crt", clusterDisplayName });
  }

  const routes = new Map();
  for (const [alias, route] of Object.entries(config.profiles ?? {})) {
    const backend = backends.get(route.backend);
    requireConfig(id.test(alias) && backend && typeof route.profile === "string" && id.test(route.profile) && typeof route.privileged === "boolean",
      "Each gateway profile requires a unique alias, backend, backend profile and privilege setting.");
    requireConfig(alias !== "standard" || !route.privileged, "The standard alias must be unprivileged.");
    routes.set(alias, { alias, backend: route.backend, profile: route.profile, privileged: route.privileged, ...backend });
  }

  requireConfig(routes.get("standard") && !routes.get("standard").privileged, "Configure an unprivileged standard alias.");
  const docker = routes.get("docker");
  requireConfig(!docker || (docker.privileged && docker.backend !== routes.get("standard").backend),
    "The Docker alias requires a separate privileged backend.");

  const principals = [];
  const backendOwners = new Map();
  const credentialHashes = new Set();
  for (const [name, principal] of Object.entries(config.principals ?? {})) {
    requireConfig(id.test(name) && /^[a-f0-9]{64}$/.test(principal.tokenSha256) &&
      !credentialHashes.has(principal.tokenSha256), "Each gateway principal requires a unique token digest.");
    credentialHashes.add(principal.tokenSha256);
    const allowed = new Map();
    for (const alias of principal.profiles ?? []) {
      const route = routes.get(alias);
      const backendPrincipal = route && principal.backendPrincipals?.[route.backend];
      requireConfig(typeof backendPrincipal === "string" && id.test(backendPrincipal),
        "Every authorized profile requires an explicit backend principal.");
      allowed.set(alias, route);
    }
    requireConfig(allowed.size > 0, "Each gateway principal requires at least one allowed profile.");
    for (const backend of new Set([...allowed.values()].map((route) => route.backend))) {
      const ownership = JSON.stringify([backend, principal.backendPrincipals[backend]]);
      requireConfig(!backendOwners.has(ownership), "Each backend principal must belong to one Gateway principal.");
      backendOwners.set(ownership, name);
    }
    principals.push({
      name, hash: Buffer.from(principal.tokenSha256, "hex"),
      allowed: new Map([...allowed].map(([alias, route]) => [
        alias, { ...route, principal: principal.backendPrincipals[route.backend] },
      ])),
    });
  }
  requireConfig(principals.length > 0, "Configure at least one gateway principal.");
  return (authorization) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43,256})$/.exec(authorization ?? "")?.[1];
    if (!token) return undefined;
    const hash = Buffer.from(digest(token), "hex");
    let principal;
    for (const candidate of principals) {
      if (timingSafeEqual(hash, candidate.hash)) principal = candidate;
    }
    return principal;
  };
}

async function body(stream, max) {
  let size = 0;
  const chunks = [];
  // Keep the HTTP stream open so the caller can return a JSON error.
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) throw new Error("JSON body exceeded its limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function upstream(load, route, method, path, headers = {}) {
  const session = connect(route.origin, {
    ...readTLS("/credentials", load),
    ca: load(route.caFile),
    rejectUnauthorized: true,
    minVersion: "TLSv1.2",
  });
  session.on("error", () => {});
  const stream = session.request({
    ":method": method, ":path": path, "x-paseo-backend-principal": route.principal,
    [sandboxApiHeader]: String(levelFor(route)), ...headers,
  });
  stream.on("error", () => {});
  stream.once("close", () => session.destroy());
  return stream;
}

async function backendJson(load, route, method, path, data, retried = false) {
  const stream = upstream(load, route, method, path, data ? { "content-type": "application/json" } : {});
  const timer = setTimeout(() => stream.destroy(new Error("Controller request timed out.")), 12_000).unref();
  let response;
  stream.on("response", (headers) => { response = headers; });
  stream.end(data ? JSON.stringify(data) : undefined);
  let status;
  let result;
  let changed;
  try {
    result = await body(stream, 256 * 1024);
    if (response === undefined) throw new Error("Missing controller response.");
    status = response[":status"];
    changed = recordLevel(route, response);
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
  // A refused request was never acted on, so it is safe to resend at the level the controller serves.
  // The body is the same at every level today; see sandbox-api.mjs before adding a level.
  if (status === 409 && Array.isArray(result?.sandboxApi?.supported) && changed && !retried) {
    return backendJson(load, route, method, path, data, true);
  }
  return { status, result };
}

function send(response, status, body) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function relayExec(request, response, load, route, path) {
  if (response.destroyed) return;
  const stream = upstream(load, route, "POST", path + "/exec", {
    "content-type": "application/octet-stream",
    "x-paseo-sandbox-profile": route.profile,
    "x-paseo-sandbox-privileged": String(route.privileged),
  });
  const timer = setTimeout(() => stream.destroy(new Error("Controller response timed out.")), 30_000).unref();
  let rejected = false;
  response.once("close", () => {
    request.unpipe(stream);
    stream.close(constants.NGHTTP2_CANCEL);
  });
  stream.once("response", (headers) => {
    clearTimeout(timer);
    if (response.destroyed) return;
    try { recordLevel(route, headers); } catch (error) {
      console.error(error.message);
      rejected = true;
      send(response, 502, { error: error.message });
      stream.close(constants.NGHTTP2_CANCEL);
      return;
    }
    response.writeHead(headers[":status"], {
      "content-type": headers["content-type"] ?? "application/json",
      "cache-control": "no-store",
    });
    response.flushHeaders();
    stream.pipe(response);
  });
  stream.once("close", () => {
    clearTimeout(timer);
    if (rejected) return;
    if (!response.headersSent) send(response, 503, { error: "Controller stream unavailable." });
    else if (!stream.readableEnded && !response.destroyed) response.stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  });
  request.pipe(stream);
}

async function saveRoute(file, record) {
  // A single gateway pod owns the PVC. Publish the record before any request can create a sandbox.
  const temp = file + ".tmp";
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  await syncDirectory(file);
}

async function syncDirectory(file) {
  const directory = await open(join(file, ".."), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function routeRecord(route) {
  const { alias, backend, profile, origin, privileged, principal } = route;
  return { alias, backend, profile, origin, privileged, principal };
}

export function createGateway({ config, state, tls, load = readFileSync }) {
  const authenticate = gatewayPolicy(config);
  const locks = new Map();
  let draining = false;

  async function authorizedProfiles(route) {
    const { status, result } = await backendJson(load, route, "GET", "/v1/profiles");
    if (status === 401 || status === 403) return [];
    if (status === 409 && typeof result?.error === "string" && Array.isArray(result.sandboxApi?.supported)) {
      throw Object.assign(new IncompatibleSandboxApi(`controller for backend ${route.backend}`, undefined), { message: result.error });
    }
    if (status !== 200 || !Array.isArray(result.profiles)) throw new Error("Invalid controller profile response.");
    return result.profiles;
  }

  const listed = (profiles, route) => profiles.find((p) =>
    p?.id === route.profile && p.privileged === route.privileged && typeof p.label === "string");

  const server = createSecureServer({ ...tls, allowHTTP1: true, minVersion: "TLSv1.2" }, async (request, response) => {
    const { method } = request;
    const url = request.url?.replace(/^\/v1\/gateway(?=\/)/, "/v1");
    response.setHeader(sandboxApiSupportedHeader, sandboxApiSupported);
    if (method === "GET" && (url === "/healthz" || request.url === "/v1/gateway/healthz")) return send(response, draining ? 503 : 200, { ok: !draining, type: "gateway" });
    if (draining) return send(response, 503, { error: "Gateway is draining." });
    // Serve the level the plugin's request is written in, and refuse before acting otherwise.
    const served = negotiateSandboxApi(request.headers[sandboxApiHeader]);
    if (served === undefined) {
      return send(response, 409, refusal(new IncompatibleSandboxApi("Paseo plugin", request.headers[sandboxApiHeader])));
    }
    response.setHeader(sandboxApiHeader, String(served));
    const principal = authenticate(request.headers.authorization);
    if (!principal) return send(response, 401, { error: "Authentication required." });

    try {
      if (method === "GET" && url === "/v1/profiles") {
        const discoveries = new Map();
        for (const route of principal.allowed.values()) {
          if (!discoveries.has(route.backend)) discoveries.set(route.backend, authorizedProfiles(route));
        }
        const results = new Map();
        const settled = await Promise.allSettled([...discoveries].map(async ([backend, profiles]) =>
          results.set(backend, await profiles)));
        for (const { status, reason } of settled) {
          if (status === "rejected" && reason instanceof IncompatibleSandboxApi) console.error(reason.message);
        }
        if (settled.every(({ status }) => status === "rejected")) {
          const skew = settled.find(({ reason }) => reason instanceof IncompatibleSandboxApi);
          if (skew) return send(response, 502, { error: skew.reason.message });
          throw new Error("Controller discovery failed.");
        }
        const profiles = [];
        for (const route of principal.allowed.values()) {
          const profile = listed(results.get(route.backend) ?? [], route);
          if (profile) profiles.push({
            ...profile, id: route.alias, controller: route.backend, clusterDisplayName: route.clusterDisplayName,
          });
        }
        return send(response, 200, { profiles });
      }

      const mountAlias = /^\/v1\/profiles\/([a-z0-9-]{1,63})\/mounts$/.exec(url)?.[1];
      if (mountAlias && ["GET", "PUT"].includes(method)) {
        const route = principal.allowed.get(mountAlias);
        if (!route || (method === "PUT" && route.privileged) ||
            !listed(await authorizedProfiles(route), route)) {
          return send(response, 403, { error: "Profile is unavailable for this credential." });
        }
        let data;
        if (method === "PUT") {
          try { data = await body(request, 4096); } catch {}
          if (typeof data?.id !== "string" || !id.test(data.id) || typeof data.enabled !== "boolean" ||
              typeof data.revision !== "string" || !/^[a-f0-9]{64}$/.test(data.revision)) {
            return send(response, 400, { error: "Choose an approved optional mount." });
          }
          data = { id: data.id, enabled: data.enabled, revision: data.revision };
        }
        const { status, result } = await backendJson(load, route, method, `/v1/profiles/${route.profile}/mounts`, data);
        return send(response, status, result);
      }

      if (method === "PUT" && url === "/v1/warm-pool") {
        let data;
        try { data = await body(request, 32_768); } catch {}
        const route = principal.allowed.get(data?.profile);
        if (!route) return send(response, 403, { error: "Warm pool is unavailable for this credential." });
        const { status, result } = await backendJson(load, route, method, url, {
          profile: route.profile, reservations: data.reservations, credentialRevision: data.credentialRevision, ssh: data.ssh,
        });
        return send(response, status, result);
      }

      const match = /^\/v1\/sandboxes\/([^/?#]{1,2400})(\/exec)?$/.exec(url);
      let workspace;
      try { workspace = decodeURIComponent(match?.[1] ?? ""); } catch {}
      const exec = Boolean(match?.[2]);
      if (!workspace || workspace.length > 200 || workspace.includes("\0") ||
          (exec ? method !== "POST" : !["PUT", "GET", "DELETE"].includes(method))) {
        return send(response, 404, { error: "Unknown endpoint." });
      }
      if (exec && request.httpVersionMajor !== 2) return send(response, 505, { error: "Command streaming requires HTTP/2." });

      let data;
      let desired;
      if (method === "PUT") {
        try { data = await body(request, 32_768); } catch {}
        if (!data || typeof data !== "object" || Array.isArray(data)) {
          return send(response, 400, { error: "Invalid sandbox request." });
        }
        desired = principal.allowed.get(data.profile);
        if (!desired) return send(response, 403, { error: "Profile is unavailable for this credential." });
        if (data.privileged !== undefined && data.privileged !== desired.privileged) {
          return send(response, 409, { error: "Sandbox profile privilege changed." });
        }
      }

      const key = digest(JSON.stringify([principal.name, workspace]));
      const file = join(state, key + ".json");
      const previous = locks.get(key);
      let unlock;
      const current = new Promise((resolve) => { unlock = resolve; });
      locks.set(key, current);
      await previous;
      try {
        if (response.destroyed) return;
        let record;
        try { record = JSON.parse(await readFile(file, "utf8")); } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        let route;
        if (record) {
          route = principal.allowed.get(record.alias);
          if (!route || JSON.stringify(routeRecord(route)) !== JSON.stringify(record)) {
            return send(response, 403, { error: "Access to the sandbox route is unavailable." });
          }
          if (!listed(await authorizedProfiles(route), route)) {
            return send(response, 403, { error: "Access to the sandbox profile is unavailable." });
          }
        }

        if (desired && desired !== route) {
          if (!listed(await authorizedProfiles(desired), desired)) {
            return send(response, 403, { error: "Access to the requested profile is unavailable." });
          }
          if (route) {
            const { status, result } = await backendJson(load, route, "GET", sandboxPath(key, route.alias));
            if (status !== 200 || result.sandbox !== null) {
              return send(response, 409, { error: "Stop the existing sandbox before changing its profile." });
            }
          }
          await saveRoute(file, routeRecord(desired));
          route = desired;
        }

        if (!route) {
          if (exec) return send(response, 409, { error: "Sandbox is not ready." });
          return send(response, method === "DELETE" ? 202 : 200, { sandbox: null });
        }
        const path = sandboxPath(key, route.alias);
        if (exec) {
          const expected = request.headers["x-paseo-sandbox-profile"];
          const privilege = request.headers["x-paseo-sandbox-privileged"];
          if ((expected !== undefined && expected !== route.alias) ||
              (privilege !== undefined && privilege !== String(route.privileged))) {
            return send(response, 409, { error: "Sandbox profile changed. Reopen the session in Paseo." });
          }
          return relayExec(request, response, load, route, path);
        }

        const { status, result } = await backendJson(load, route, method, path, data && {
          profile: route.profile, privileged: route.privileged, root: data.root, gitDir: data.gitDir, git: data.git, ssh: data.ssh,
          ...(typeof data.credentialRevision === "string" && { credentialRevision: data.credentialRevision }),
        });
        if (status >= 200 && status < 300 && result.sandbox) {
          if (result.sandbox.profile !== route.profile) throw new Error("Controller sandbox profile mismatch.");
          result.sandbox.profile = route.alias;
        }
        return send(response, status, result);
      } finally {
        if (locks.get(key) === current) locks.delete(key);
        unlock();
      }
    } catch (error) {
      if (error instanceof IncompatibleSandboxApi) {
        console.error(error.message);
        return send(response, 502, { error: error.message });
      }
      return send(response, 503, { error: "Sandbox gateway operation failed. Check backend and storage availability." });
    }
  });
  server.beginDrain = () => { draining = true; };
  return server;
}

export function shutdownGateway(server, sessions, graceMs) {
  server.beginDrain();
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      resolve();
    };
    const deadline = setTimeout(() => {
      for (const session of sessions) session.destroy();
      server.closeAllConnections?.();
      finish();
    }, graceMs).unref();
    server.close(finish);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = JSON.parse(readFileSync(process.env.GATEWAY_CONFIG, "utf8"));
  const state = process.env.GATEWAY_STATE;
  const directory = await open(state, "r");
  await directory.sync();
  await directory.close();
  const credentials = validateTLS(readTLS("/credentials"));
  requireConfig(new X509Certificate(credentials.cert).checkHost(config.clientIdentity, {
    subject: "never", wildcards: false,
  }) === config.clientIdentity, "Gateway client certificate does not match its configured identity.");
  for (const backend of Object.values(config.backends)) {
    validateTLS({ ca: readFileSync(backend.caFile ?? "/credentials/ca.crt") });
  }
  const serving = () => readTLS("/tls");
  const server = createGateway({ config, state, tls: serving() });
  reloadTLS(server, serving);
  const sessions = new Set();
  server.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  const graceMs = Math.max(0, Number(process.env.GATEWAY_DRAIN_GRACE_MS ?? 30000));
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    shutdownGateway(server, sessions, graceMs).then(() => { process.exitCode = 0; });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.listen(8443);
}
