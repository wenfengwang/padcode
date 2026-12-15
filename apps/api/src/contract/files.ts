import * as Schema from "effect/Schema";

const isSandboxPath = (path: string) =>
  path === "/" ||
  (path.startsWith("/") &&
    path
      .slice(1)
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\0")));

/** A normalized absolute path in an agent's sandbox: no empty, `.` or `..` segments. */
export const SandboxPath = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((path) => isSandboxPath(path) || "Expected a normalized absolute path"),
);

/** Whether `path` is `root` or lies under it; both are sandbox paths. */
export const isUnderRoot = (root: string, path: string) =>
  root === "/" || path === root || path.startsWith(`${root}/`);

/**
 * Body of `POST /paddock/agents/:agentId/files/url`. The URL reads `path` and every file under
 * `root` (default: the file's folder) by the same signature, so a page's relative references
 * (`./style.css`) load too.
 */
export const AgentFileUrlRequest = Schema.Struct({
  path: SandboxPath,
  root: Schema.optionalKey(SandboxPath),
});
export type AgentFileUrlRequest = typeof AgentFileUrlRequest.Type;

/**
 * A URL that reads without credentials until `expiresAt` (RFC 3339), for an element that loads it
 * itself (an iframe, a video, an image). It answers `Range` requests with 206; a ranged answer is at
 * most 4 MiB, and a request without `Range` streams the whole resource.
 */
export const SignedUrl = Schema.Struct({ url: Schema.String, expiresAt: Schema.String });
export type SignedUrl = typeof SignedUrl.Type;
