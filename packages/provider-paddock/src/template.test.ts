// @effect-diagnostics nodeBuiltinImport:off -- gunzip of the packed bundle.
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import type { Paddock } from "@paddockai/server";

import {
  applyGitHubToken,
  createPadcodeAgent,
  ensurePadcodeTemplate,
  packTemplateBundle,
} from "./template.ts";

const AGENT = "agt_01aaaaaaaaaaaaaaaaaaaaaaaa";

// @effect-diagnostics-next-line extendsNativeError:off -- stands in for the SDK's PaddockError.
class NotFound extends Error {
  readonly code = "not_found";
}

/** A Paddock client double for templates, agents and their secrets; records every call. */
function makeFakePaddock(options: {
  versions?: Array<{ version: number; description: string }>;
  agentTemplate?: { name: string; version: number } | null;
  storedSecret?: boolean;
}) {
  const calls: Array<{ op: string; args: unknown }> = [];
  const versions = [...(options.versions ?? [])];
  const api = {
    templates: {
      listVersions: (name: string) => {
        calls.push({ op: "templates.listVersions", args: name });
        return (async function* () {
          if (versions.length === 0) throw new NotFound("no template padcode");
          yield* versions.toReversed();
        })();
      },
      createVersion: async (name: string, upload: { bundle: Uint8Array }) => {
        const version = versions.length + 1;
        versions.push({ version, description: `uploaded ${version}` });
        calls.push({
          op: "templates.createVersion",
          args: { name, document: documentOf(upload.bundle) },
        });
        return { version: { version }, created: true };
      },
    },
    agents: {
      create: async (request: unknown) => {
        calls.push({ op: "agents.create", args: request });
        return { id: AGENT };
      },
      get: async () => ({ id: AGENT, template: options.agentTemplate ?? null, metadata: {} }),
      upgradeTemplate: async (agentId: string, request: unknown) => {
        calls.push({ op: "agents.upgradeTemplate", args: { agentId, request } });
        return {};
      },
      secrets: {
        set: async (agentId: string, name: string, value: string) => {
          calls.push({ op: "agents.secrets.set", args: { agentId, name, value } });
          return { name, setAt: "" };
        },
        delete: async (agentId: string, name: string) => {
          calls.push({ op: "agents.secrets.delete", args: { agentId, name } });
          if (!options.storedSecret) throw new NotFound(`no secret ${name}`);
        },
      },
    },
  };
  return { api: api as unknown as Paddock, calls };
}

const EXISTING = [
  { version: 1, description: "Padcode agent (r1)" },
  {
    version: 2,
    description: "Padcode agent; GITHUB_TOKEN is bound to github.com and api.github.com (r1)",
  },
];

/** The files of a ustar archive, after checking each header's checksum. */
function untar(bundle: Uint8Array): Record<string, string> {
  const tar = NodeZlib.gunzipSync(bundle);
  const files: Record<string, string> = {};
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) =>
      new TextDecoder().decode(header.subarray(start, start + length)).replace(/\0.*$/s, "");
    const sum = header.reduce(
      (total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte),
      0,
    );
    expect(Number.parseInt(field(148, 8).trim(), 8)).toBe(sum);
    expect(field(257, 6)).toBe("ustar");
    const size = Number.parseInt(field(124, 12), 8);
    files[field(0, 100)] = new TextDecoder().decode(
      tar.subarray(offset + 512, offset + 512 + size),
    );
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const documentOf = (bundle: Uint8Array) => untar(bundle)["paddock.yaml"];

describe("Padcode's Paddock template", () => {
  it("packs a bundle with the manifest and paddock.yaml", () => {
    expect(untar(packTemplateBundle("name: padcode\n"))).toEqual({
      ".paddock/bundle.json": '{"format":1,"template":"."}',
      "paddock.yaml": "name: padcode\n",
    });
  });

  it("uploads both versions when the template does not exist", async () => {
    const { api, calls } = makeFakePaddock({});
    expect(await ensurePadcodeTemplate(api)).toEqual({ plain: "padcode@1", github: "padcode@2" });
    const documents = calls
      .filter((call) => call.op === "templates.createVersion")
      .map((call) => (call.args as { document: string }).document);
    expect(documents).toHaveLength(2);
    expect(documents[0]).not.toContain("secrets:");
    expect(documents[1]).toContain(
      [
        "secrets:",
        "  - name: GITHUB_TOKEN",
        "    hosts:",
        "      - host: github.com",
        "        auth: basic",
        "        username: x-access-token",
        "      - host: api.github.com",
      ].join("\n"),
    );
  });

  it("finds existing versions by description without uploading", async () => {
    const { api, calls } = makeFakePaddock({ versions: EXISTING });
    expect(await ensurePadcodeTemplate(api)).toEqual({ plain: "padcode@1", github: "padcode@2" });
    expect(calls.map((call) => call.op)).toEqual(["templates.listVersions"]);
  });

  it("creates an agent on the github version with its token, else on plain", async () => {
    const withToken = makeFakePaddock({ versions: EXISTING });
    await createPadcodeAgent(withToken.api, { id: AGENT, metadata: { app: "x" } }, "ghp_x");
    expect(withToken.calls.at(-1)).toEqual({
      op: "agents.create",
      args: {
        id: AGENT,
        metadata: { app: "x" },
        template: "padcode@2",
        secrets: { GITHUB_TOKEN: "ghp_x" },
      },
    });
    const without = makeFakePaddock({ versions: EXISTING });
    await createPadcodeAgent(without.api, { id: AGENT, metadata: {} }, undefined);
    expect(without.calls.at(-1)).toEqual({
      op: "agents.create",
      args: { id: AGENT, metadata: {}, template: "padcode@1" },
    });
  });

  it("moves a plain agent to the github version with the token", async () => {
    const { api, calls } = makeFakePaddock({
      versions: EXISTING,
      agentTemplate: { name: "padcode", version: 1 },
    });
    expect(await applyGitHubToken(api, AGENT, "ghp_x")).toBe("set");
    expect(calls.at(-1)).toEqual({
      op: "agents.upgradeTemplate",
      args: {
        agentId: AGENT,
        request: { template: "padcode@2", override: false, secrets: { GITHUB_TOKEN: "ghp_x" } },
      },
    });
  });

  it("replaces the token of an agent already on the github version", async () => {
    const { api, calls } = makeFakePaddock({
      versions: EXISTING,
      agentTemplate: { name: "padcode", version: 2 },
    });
    expect(await applyGitHubToken(api, AGENT, "ghp_y")).toBe("set");
    expect(calls.map((call) => call.op)).not.toContain("agents.upgradeTemplate");
    expect(calls.at(-1)).toEqual({
      op: "agents.secrets.set",
      args: { agentId: AGENT, name: "GITHUB_TOKEN", value: "ghp_y" },
    });
  });

  it("moves an agent back to plain and drops its stored token when the token is removed", async () => {
    const { api, calls } = makeFakePaddock({
      versions: EXISTING,
      agentTemplate: { name: "padcode", version: 2 },
      storedSecret: true,
    });
    expect(await applyGitHubToken(api, AGENT, undefined)).toBe("cleared");
    expect(calls.slice(-2)).toEqual([
      {
        op: "agents.upgradeTemplate",
        args: { agentId: AGENT, request: { template: "padcode@1", override: false } },
      },
      { op: "agents.secrets.delete", args: { agentId: AGENT, name: "GITHUB_TOKEN" } },
    ]);
  });

  it("leaves a plain agent without a token as it is", async () => {
    const { api, calls } = makeFakePaddock({
      versions: EXISTING,
      agentTemplate: { name: "padcode", version: 1 },
    });
    expect(await applyGitHubToken(api, AGENT, undefined)).toBe("cleared");
    expect(calls.map((call) => call.op)).not.toContain("agents.upgradeTemplate");
  });

  it("does not touch an agent outside Padcode's template", async () => {
    const { api, calls } = makeFakePaddock({ versions: EXISTING, agentTemplate: null });
    expect(await applyGitHubToken(api, AGENT, "ghp_x")).toBe("unmanaged");
    expect(calls).toEqual([]);
  });
});
