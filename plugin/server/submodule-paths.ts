// The controller and both admission policies accept the same printable path grammar.
// Commas and colons delimit the existing mount annotation. "worktrees" identifies
// administrator paths in admission and cannot also be a module name component.
export const maxSubmodules = 128;
export const maxSubmoduleDepth = 16;

const gitPathSegment = /^[A-Za-z0-9._+() @-]{1,255}$/;

function pathSegment(segment: string) {
  return gitPathSegment.test(segment) && segment.trim() === segment &&
    ![".", "..", ".git"].includes(segment.toLowerCase());
}

export function validModulePath(path: string) {
  return path.length <= 1024 && path.split("/").every((segment) => pathSegment(segment) && segment !== "worktrees");
}

export function validModuleAdmin(value: string) {
  return value.length <= 128 && pathSegment(value);
}

export function validModuleCheckout(path: string) {
  return path.length <= 1024 && path.split("/").every(pathSegment);
}

// Ancestor repositories can contain child repositories only under their own
// modules directory. Never overlap their config, admin, objects, refs or logs.
export function overlapsModuleMetadata(path: string, known: ReadonlySet<string>) {
  const segments = path.split("/");
  return segments.some((_, index) => index > 0 && known.has(segments.slice(0, index).join("/")) &&
    (segments[index] !== "modules" || index === segments.length - 1));
}
