// The wire protocol between the Paseo plugin, the Gateway and backend controllers.
//
// A requester sends every level it supports in x-paseo-sandbox-api, for example "2" or "2,3".
// The responder picks the highest level both support, before acting on the request, and echoes
// that single level in its response. With no common level it refuses with an error naming both
// sides. A requester that supports several levels sends each request in the format of the level
// the peer last echoed (the Gateway learns it from discovery), so that it never sends a newer
// format to an older peer. Bump the level for any incompatible change to a field the other side
// relies on, and keep the previous level supported for one release so that components can be
// upgraded one at a time.
//
// Releases before v0.8.3 send no header and are read as level 2, the level of v0.8.0 to v0.8.2.
// v0.7.x controllers also send none but speak level 1; they cannot be detected and are unsupported.
export const sandboxApiHeader = "x-paseo-sandbox-api";
export const supportedSandboxApis = Object.freeze([2]);
export const sandboxApi = Math.max(...supportedSandboxApis);
export const sandboxApiOffer = supportedSandboxApis.join(",");
const legacySandboxApi = 2;
const level = /^[1-9][0-9]{0,3}$/;

function offered(value) {
  if (value === undefined) return [legacySandboxApi];
  if (typeof value !== "string") return [];
  const levels = value.split(",").map((part) => part.trim());
  return levels.every((part) => level.test(part)) ? levels.map(Number) : [];
}

// As a responder: the level to serve for a requester's offer, or undefined when none is shared.
export function negotiateSandboxApi(value) {
  const shared = offered(value).filter((peer) => supportedSandboxApis.includes(peer));
  return shared.length ? Math.max(...shared) : undefined;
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
