// The wire protocol between the Gateway and its backend controllers. Each side sends its level in
// x-paseo-sandbox-api on every request or response, and refuses a peer level it cannot serve,
// naming both, instead of misreading requests. Bump the level for any incompatible change to a
// request or response field the other side relies on, and keep the previous level supported
// (N-1) for one release so the Gateway and backends can be upgraded one at a time.
//
// Releases before v0.8.3 send no header. They speak level 2 (v0.8.0 to v0.8.2) or level 1
// (v0.7.x). A missing header is read as level 2, the last level without the handshake.
export const sandboxApiHeader = "x-paseo-sandbox-api";
export const sandboxApi = 2;
export const supportedSandboxApis = Object.freeze([2]);
const legacySandboxApi = 2;

export function peerSandboxApi(value) {
  if (value === undefined) return legacySandboxApi;
  return /^[1-9][0-9]{0,3}$/.test(String(value)) ? Number(value) : NaN;
}

export function compatibleSandboxApi(value) {
  return supportedSandboxApis.includes(peerSandboxApi(value));
}

export class IncompatibleSandboxApi extends Error {
  constructor(peer, value) {
    const level = value === undefined ? `${legacySandboxApi} (no version header)` : String(value);
    const self = peer === "Gateway" ? "controller" : "Gateway";
    super(`The ${peer} speaks sandbox API ${level}, but this ${self} ` +
      `supports ${supportedSandboxApis.join(", ")}. Upgrade the Gateway and every backend to the same release.`);
  }
}
