// @effect-diagnostics nodeBuiltinImport:off -- gzip of the template bundle.
import * as NodeZlib from "node:zlib";

import type { Agent, CreateAgentRequest, Paddock } from "@paddockai/server";

/**
 * Padcode's agent template. Version `github` binds GITHUB_TOKEN to github.com and api.github.com:
 * the sandbox sees a placeholder and Paddock adds the real value outside it. Agents without a token
 * stay on `plain`, because a bound secret goes into every request to github.com.
 */
export const PADCODE_TEMPLATE = "padcode";
export const GITHUB_TOKEN_SECRET = "GITHUB_TOKEN";

/** The description names a version's content; change it whenever its document changes. */
const PLAIN_DESCRIPTION = "Padcode agent (r1)";
const GITHUB_DESCRIPTION =
  "Padcode agent; GITHUB_TOKEN is bound to github.com and api.github.com (r1)";

const plainDocument = [
  `name: ${PADCODE_TEMPLATE}`,
  `description: ${JSON.stringify(PLAIN_DESCRIPTION)}`,
  "harness: claude-code",
  "",
].join("\n");

const githubDocument = [
  `name: ${PADCODE_TEMPLATE}`,
  `description: ${JSON.stringify(GITHUB_DESCRIPTION)}`,
  "harness: claude-code",
  "secrets:",
  `  - name: ${GITHUB_TOKEN_SECRET}`,
  "    hosts:",
  "      - host: github.com",
  "        auth: basic",
  "        username: x-access-token",
  "      - host: api.github.com",
  "",
].join("\n");

/** Template version refs, `padcode@N`. */
export interface PadcodeTemplateVersions {
  readonly plain: string;
  readonly github: string;
}

const encoder = new TextEncoder();

function tarHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  const put = (offset: number, length: number, text: string) =>
    header.set(encoder.encode(text).subarray(0, length), offset);
  const octal = (offset: number, length: number, value: number) =>
    put(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  put(0, 100, name);
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  put(148, 8, "        ");
  put(156, 1, "0");
  put(257, 6, "ustar\0");
  put(263, 2, "00");
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

/** A template bundle as the Paddock CLI packs one: a gzip tar of the manifest and paddock.yaml. */
export function packTemplateBundle(document: string): Uint8Array {
  const files: Array<[string, Uint8Array]> = [
    [".paddock/bundle.json", encoder.encode(JSON.stringify({ format: 1, template: "." }))],
    ["paddock.yaml", encoder.encode(document)],
  ];
  const parts: Array<Uint8Array> = [];
  for (const [name, data] of files) {
    parts.push(
      tarHeader(name, data.length),
      data,
      new Uint8Array((512 - (data.length % 512)) % 512),
    );
  }
  parts.push(new Uint8Array(1024));
  return new Uint8Array(NodeZlib.gzipSync(Buffer.concat(parts)));
}

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

const resolved = new WeakMap<Paddock, Promise<PadcodeTemplateVersions>>();

async function findOrCreateVersions(api: Paddock): Promise<PadcodeTemplateVersions> {
  const found = new Map<string, number>();
  try {
    for await (const version of api.templates.listVersions(PADCODE_TEMPLATE, { limit: 50 })) {
      const description = version.description ?? "";
      if (!found.has(description) || found.get(description)! < version.version) {
        found.set(description, version.version);
      }
    }
  } catch (error) {
    if (errorCode(error) !== "not_found") throw error;
  }
  const ensure = async (description: string, document: string) => {
    const existing = found.get(description);
    if (existing !== undefined) return `${PADCODE_TEMPLATE}@${existing}`;
    const created = await api.templates.createVersion(PADCODE_TEMPLATE, {
      bundle: packTemplateBundle(document),
    });
    return `${PADCODE_TEMPLATE}@${created.version.version}`;
  };
  const plain = await ensure(PLAIN_DESCRIPTION, plainDocument);
  const github = await ensure(GITHUB_DESCRIPTION, githubDocument);
  return { plain, github };
}

/** Finds Padcode's two template versions, uploading any that is missing; cached per client. */
export function ensurePadcodeTemplate(api: Paddock): Promise<PadcodeTemplateVersions> {
  const cached = resolved.get(api);
  if (cached) return cached;
  const pending = findOrCreateVersions(api);
  resolved.set(api, pending);
  pending.catch(() => resolved.delete(api));
  return pending;
}

/**
 * Creates an agent on Padcode's template: on `github` with the token as its own GITHUB_TOKEN when
 * there is one, else on `plain`.
 */
export async function createPadcodeAgent(
  api: Paddock,
  request: Pick<CreateAgentRequest, "id" | "metadata">,
  githubToken: string | undefined,
): Promise<Agent> {
  const versions = await ensurePadcodeTemplate(api);
  // The vendored SDK's request type predates `secrets`; the API takes it (264 §3.1).
  return api.agents.create({
    ...request,
    ...(githubToken
      ? { template: versions.github, secrets: { [GITHUB_TOKEN_SECRET]: githubToken } }
      : { template: versions.plain }),
  } as CreateAgentRequest);
}

export type GitHubTokenOutcome = "set" | "cleared" | "unmanaged";

/**
 * Makes the agent's sandbox use `githubToken` on GitHub, or no token when it is undefined. An agent
 * not created from Padcode's template (a bare agent can never take one) is left alone.
 */
export async function applyGitHubToken(
  api: Paddock,
  agentId: string,
  githubToken: string | undefined,
): Promise<GitHubTokenOutcome> {
  const agent = await api.agents.get(agentId);
  if (agent.template?.name !== PADCODE_TEMPLATE) return "unmanaged";
  const versions = await ensurePadcodeTemplate(api);
  const current = `${agent.template.name}@${agent.template.version}`;
  if (githubToken) {
    if (current === versions.github) {
      await api.agents.secrets.set(agentId, GITHUB_TOKEN_SECRET, githubToken);
    } else {
      await api.agents.upgradeTemplate(agentId, {
        template: versions.github,
        override: false,
        secrets: { [GITHUB_TOKEN_SECRET]: githubToken },
      } as Parameters<Paddock["agents"]["upgradeTemplate"]>[1]);
    }
    return "set";
  }
  if (current !== versions.plain) {
    await api.agents.upgradeTemplate(agentId, { template: versions.plain, override: false });
  }
  // `plain` declares no secret; drop the stored value so no later version can pick it up.
  await api.agents.secrets.delete(agentId, GITHUB_TOKEN_SECRET).catch((error: unknown) => {
    if (errorCode(error) !== "not_found") throw error;
  });
  return "cleared";
}

/** Testing only: forget the versions found for a client. */
export function resetPadcodeTemplateForTesting(api: Paddock): void {
  resolved.delete(api);
}
