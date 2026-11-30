import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRelay, parseUpstream } from "./mcp-relay.mjs";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

test("relays authenticated MCP streams over verified TLS and rejects other routes locally", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "sandbox-relay-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", "key.pem", "-out", "cert.pem"], { cwd: directory, stdio: "ignore" });
  const cert = readFileSync(join(directory, "cert.pem"));
  const key = readFileSync(join(directory, "key.pem"));
  const requests = [];
  let finish;
  const upstream = await listen(t, createServer({ cert, key }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.headers.authorization !== "Bearer fixture") return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "fixture-session" });
    res.write("data: first\n\n");
    finish = () => res.end("data: second\n\n");
  }));

  const target = parseUpstream(`https://localhost:${upstream}/mcp/agents`);
  const local = await listen(t, createRelay(target, () => cert));
  const url = `http://127.0.0.1:${local}`;
  const path = "/mcp/agents?callerAgentId=fixture%2Bagent";
  for (const unrelated of ["/", "/mcp/agents/other", "/mcp/agents%2f", "/healthz", "/rpc"]) {
    assert.equal((await fetch(url + unrelated)).status, 404);
  }
  assert.equal((await fetch(url + path, { method: "PATCH" })).status, 405);
  assert.equal(requests.length, 0);
  assert.equal((await fetch(url + path, { method: "POST" })).status, 401);
  const response = await fetch(url + path, {
    method: "POST",
    headers: { authorization: "Bearer fixture", "content-type": "application/json",
      accept: "text/event-stream", "mcp-protocol-version": "2025-03-26", "x-forwarded-host": "invalid" },
    body: '{"jsonrpc":"2.0"}',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("mcp-session-id"), "fixture-session");
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: first\n\n");
  finish();
  assert.equal(Buffer.from((await reader.read()).value).toString(), "data: second\n\n");
  assert.equal((await reader.read()).done, true);
  assert.equal(requests[1].path, path);
  assert.equal(requests[1].headers.host, `localhost:${upstream}`);
  assert.equal(requests[1].headers["mcp-protocol-version"], "2025-03-26");
  assert.equal(requests[1].headers["x-forwarded-host"], undefined);
  assert.equal(requests[1].body, '{"jsonrpc":"2.0"}');

  const untrusted = await listen(t, createRelay(target, () => undefined));
  assert.equal((await fetch(`http://127.0.0.1:${untrusted}${path}`)).status, 502);
  const wrongName = await listen(t, createRelay(parseUpstream(`https://127.0.0.1:${upstream}/mcp/agents`), () => cert));
  assert.equal((await fetch(`http://127.0.0.1:${wrongName}${path}`)).status, 502);
  assert.equal(requests.length, 2);
});

test("rejects upstream URLs with an unscoped target or credentials", () => {
  for (const url of ["http://private/mcp/agents", "https://private/mcp/agents?extra=yes",
    "https://user@private/mcp/agents", "https://private/mcp/agents/", "https://private/other"]) {
    assert.throws(() => parseUpstream(url));
  }
});
