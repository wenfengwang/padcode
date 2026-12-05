import { describe, expect, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts";
import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import { readSavedGitHubToken, runPaddockGitHubTokenSync } from "./githubToken.ts";

const AGENT = "agt_01aaaaaaaaaaaaaaaaaaaaaaaa";

const services = (github: Record<string, unknown>, resolved?: string) =>
  Layer.mergeAll(
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) => Effect.succeed(references.map(() => resolved)),
      invalidate: () => Effect.void,
    }),
    ServerSettings.ServerSettingsService.layerTest({
      sourceControlHosts: { github },
    } as never),
  );

/** A Paddock client double whose agent sits on `padcode@<version>`; records every write. */
function installFakePaddock(version: number) {
  const calls: Array<string> = [];
  setPaddockApiForTesting({
    templates: {
      listVersions: async function* () {
        yield { version: 1, description: "Padcode agent (r1)" };
        yield {
          version: 2,
          description: "Padcode agent; GITHUB_TOKEN is bound to github.com and api.github.com (r1)",
        };
      },
    },
    agents: {
      get: async () => ({ id: AGENT, template: { name: "padcode", version } }),
      upgradeTemplate: async (_: string, request: { template: string }) => {
        calls.push(`upgrade ${request.template}`);
      },
      secrets: {
        set: async (_: string, name: string, value: string) => {
          calls.push(`set ${name}=${value}`);
        },
        delete: async (_: string, name: string) => {
          calls.push(`delete ${name}`);
        },
      },
    },
  } as never);
  return calls;
}

describe("the saved GitHub token", () => {
  it.effect("is the github.com token of Source control", () =>
    Effect.gen(function* () {
      expect(yield* readSavedGitHubToken).toBe("ghp_saved");
    }).pipe(Effect.provide(services({ tokens: { "github.com": " ghp_saved " } }))),
  );

  it.effect("is none when the host is turned off or nothing is saved", () =>
    Effect.gen(function* () {
      expect(
        yield* readSavedGitHubToken.pipe(
          Effect.provide(
            services({
              tokens: { "github.com": "ghp_saved" },
              hosts: { "github.com": { enabled: false } },
            }),
          ),
        ),
      ).toBeNull();
      expect(yield* readSavedGitHubToken.pipe(Effect.provide(services({})))).toBeNull();
    }),
  );

  it.effect("is read from its secret provider, and fails when that cannot be read", () =>
    Effect.gen(function* () {
      const reference = {
        "github.com": { provider: SecretProviderId.make("vault"), reference: "github#token" },
      };
      expect(
        yield* readSavedGitHubToken.pipe(
          Effect.provide(services({ tokens: reference }, "ghp_from_vault")),
        ),
      ).toBe("ghp_from_vault");
      const unreadable = yield* readSavedGitHubToken.pipe(
        Effect.provide(services({ tokens: reference }, undefined)),
        Effect.exit,
      );
      expect(Exit.isFailure(unreadable)).toBe(true);
    }),
  );
});

describe("the agent's GitHub token sync", () => {
  it.effect("moves a plain agent to the bound version with the saved token", () =>
    Effect.gen(function* () {
      const calls = installFakePaddock(1);
      yield* runPaddockGitHubTokenSync(Effect.succeed([AGENT]));
      expect(calls).toEqual(["upgrade padcode@2"]);
    }).pipe(
      Effect.provide(services({ tokens: { "github.com": "ghp_saved" } })),
      Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined))),
    ),
  );

  it.effect("moves the agent back to plain and drops its token when none is saved", () =>
    Effect.gen(function* () {
      const calls = installFakePaddock(2);
      yield* runPaddockGitHubTokenSync(Effect.succeed([AGENT]));
      expect(calls).toEqual(["upgrade padcode@1", "delete GITHUB_TOKEN"]);
    }).pipe(
      Effect.provide(services({})),
      Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined))),
    ),
  );

  it.effect("leaves the agent alone when the token cannot be read", () =>
    Effect.gen(function* () {
      const calls = installFakePaddock(2);
      yield* runPaddockGitHubTokenSync(Effect.succeed([AGENT]));
      expect(calls).toEqual([]);
    }).pipe(
      Effect.provide(
        services({
          tokens: {
            "github.com": { provider: SecretProviderId.make("vault"), reference: "github#token" },
          },
        }),
      ),
      Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined))),
    ),
  );
});
