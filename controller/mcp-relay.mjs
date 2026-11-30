import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { request as httpsRequest } from "node:https";
import { createSecureContext } from "node:tls";
import { pathToFileURL } from "node:url";

export const relayShape = JSON.parse(readFileSync(new URL(
  "../charts/paseo-sandbox-controller/files/mcp-relay.json", import.meta.url), "utf8"));

const route = "/mcp/agents";
const host = "127.0.0.1";
const port = 6767;
const caFile = relayShape.caPath + "/ca.crt";
const requestHeaders = ["accept", "authorization", "content-type", "content-length",
  "mcp-protocol-version", "mcp-session-id", "last-event-id", "origin"];
const responseHeaders = ["content-type", "cache-control", "content-encoding",
  "mcp-protocol-version", "mcp-session-id", "www-authenticate", "retry-after", "allow"];

export function parseUpstream(value) {
  if (typeof value !== "string" ||
      !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/mcp\/agents$/.test(value)) {
    throw new Error("MCP relay requires an HTTPS URL ending in /mcp/agents.");
  }
  const url = new URL(value);
  if (url.protocol !== "https:" || url.pathname !== route || url.username || url.password) {
    throw new Error("Invalid MCP relay upstream.");
  }
  return url;
}

function headersFor(headers, allowed) {
  const hopByHop = new Set((headers.connection ?? "").toLowerCase().split(",").map((part) => part.trim()));
  return Object.fromEntries(allowed.filter((name) => headers[name] !== undefined && !hopByHop.has(name))
    .map((name) => [name, headers[name]]));
}

export function createRelay(upstream, loadCA) {
  return createServer((incoming, outgoing) => {
    const address = incoming.socket.localAddress + ":" + incoming.socket.localPort;
    if (incoming.headers.host !== address) {
      outgoing.writeHead(421).end();
      return;
    }
    const target = incoming.url;
    if (target !== route && !target.startsWith(route + "?")) {
      outgoing.writeHead(404).end();
      return;
    }
    if (!["GET", "POST", "DELETE"].includes(incoming.method)) {
      outgoing.writeHead(405, { allow: "GET, POST, DELETE" }).end();
      return;
    }
    function fail() {
      if (outgoing.destroyed) return;
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502).end();
    }
    let upstreamRequest;
    try {
      upstreamRequest = httpsRequest(upstream, {
        method: incoming.method,
        path: target,
        ca: loadCA(),
        minVersion: "TLSv1.2",
        rejectUnauthorized: true,
        headers: headersFor(incoming.headers, requestHeaders),
      });
    } catch {
      fail();
      return;
    }

    // Bound connection setup without imposing an idle timeout on an MCP stream.
    const timer = setTimeout(() => upstreamRequest.destroy(), 10_000);
    upstreamRequest.once("socket", (socket) => {
      if (socket.connecting) socket.once("secureConnect", () => clearTimeout(timer));
      else clearTimeout(timer);
    });
    upstreamRequest.once("close", () => clearTimeout(timer));
    upstreamRequest.once("error", fail);
    upstreamRequest.once("response", (response) => {
      response.once("error", fail);
      outgoing.writeHead(response.statusCode, headersFor(response.headers, responseHeaders));
      outgoing.flushHeaders();
      response.pipe(outgoing);
    });
    incoming.once("error", () => upstreamRequest.destroy());
    outgoing.once("close", () => upstreamRequest.destroy());
    incoming.pipe(upstreamRequest);
  });
}

function probe() {
  // Paseo authenticates before handling the MCP request.
  const local = request({ host, port, path: route, method: "POST",
    headers: { "content-type": "application/json" } }, (response) => {
    response.resume();
    if (response.statusCode !== 401) process.exitCode = 1;
  });
  local.setTimeout(2500, () => local.destroy());
  local.once("error", () => { process.exitCode = 1; });
  local.end("{}");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const upstream = parseUpstream(process.env.MCP_RELAY_UPSTREAM);
    const loadCA = () => readFileSync(caFile);
    const ca = loadCA();
    createSecureContext({ ca });
    if (process.argv[2] === "--probe") probe();
    else {
      const relay = createRelay(upstream, loadCA);
      relay.once("error", () => {
        console.error("MCP relay could not listen.");
        process.exitCode = 1;
      });
      relay.listen(port, host);
    }
  } catch {
    console.error("Invalid MCP relay configuration.");
    process.exitCode = 1;
  }
}
