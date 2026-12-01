// The wire protocol between the Paseo plugin, the Gateway and backend controllers.
//
// Every request names, in x-paseo-sandbox-api, the one level its body and path are written in.
// The responder serves exactly that level if it supports it, and echoes it on the response.
// Otherwise it refuses before acting, with an error that names both sides and a sandboxApi field
// listing the levels it does support. A requester that supports several levels writes each
// request at the level the peer last echoed, defaulting to its own newest level. Bump the level
// for any incompatible change to a field the other side relies on, and keep the previous level
// supported for one release so that components can be upgraded one at a time.
//
// Releases before v0.8.3 send no header and are read as level 2, the level of v0.8.0 to v0.8.2.
// v0.7.x controllers also send none but speak level 1; they cannot be detected and are unsupported.
export const sandboxApiHeader = "x-paseo-sandbox-api";
export const supportedSandboxApis = Object.freeze([2]);
export const sandboxApi = Math.max(...supportedSandboxApis);
const legacySandboxApi = 2;
const level = /^[1-9][0-9]{0,3}$/;

// As a responder: the level a request is written in, if this side can serve it.
export function negotiateSandboxApi(value) {
  if (value === undefined) return legacySandboxApi;
  return typeof value === "string" && level.test(value) && supportedSandboxApis.includes(Number(value))
    ? Number(value) : undefined;
}

export function refusal(error) {
  return { error: error.message, sandboxApi: { supported: [...supportedSandboxApis] } };
}

// As a requester: whether the responder's echoed level is one this side can read.
export function compatibleSandboxApi(value) {
  if (value === undefined) return supportedSandboxApis.includes(legacySandboxApi);
  return typeof value === "string" && level.test(value) && supportedSandboxApis.includes(Number(value));
}

export class IncompatibleSandboxApi extends Error {
  constructor(peer, value, self = "Gateway") {
    const levels = value === undefined ? `${legacySandboxApi} (no version header)` : String(value);
    super(`The ${peer} speaks sandbox API ${levels}, but this ${self} supports ${supportedSandboxApis.join(", ")}. ` +
      "Upgrade the Gateway, every backend and the Paseo plugin to the same release.");
  }
}
