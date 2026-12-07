import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import { ensureProviderInstances, paddockBootstrapConfig } from "./bootstrap.ts";

const paddock = ProviderDriverKind.make("paddock");
const id = ProviderInstanceId.make;

const settingsAfterBootstrap = (overrides: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  Effect.gen(function* () {
    yield* ensureProviderInstances();
    return yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  }).pipe(Effect.provide(ServerSettings.layerTest(overrides)));

describe("paddock bootstrap", () => {
  it.effect("registers one Paddock instance per harness", () =>
    Effect.gen(function* () {
      const settings = yield* settingsAfterBootstrap();
      const instances = settings.providerInstances;
      expect(instances[id("paddock-claude")]).toEqual({
        driver: paddock,
        displayName: "Claude Code",
        enabled: true,
        config: { harness: "claude-code" },
      });
      expect(instances[id("paddock-codex")]).toEqual({
        driver: paddock,
        displayName: "Codex",
        enabled: true,
        config: { harness: "codex" },
      });
      expect(instances[id("paddock-pi")]).toEqual({
        driver: paddock,
        displayName: "Pi",
        enabled: true,
        config: { harness: "pi" },
      });
      expect(instances[id("codex")]?.enabled).toBe(false);
      expect(instances[id("claudeAgent")]?.enabled).toBe(false);
      expect(settings.defaultModelSelection).toEqual({
        instanceId: id("paddock-claude"),
        model: "claude-sonnet-5-5",
      });
      expect(settings.textGenerationModelSelection).toEqual({
        instanceId: id("paddock-claude"),
        model: "claude-haiku-5-5",
      });
    }),
  );

  it.effect("keeps the instance id of threads created with the single claude-code instance", () =>
    Effect.gen(function* () {
      const settings = yield* settingsAfterBootstrap({
        providerInstances: {
          [id("paddock-claude")]: {
            driver: paddock,
            enabled: true,
            accentColor: "#123456",
            config: { harness: "claude-code" },
          },
        },
        defaultModelSelection: { instanceId: id("paddock-claude"), model: "claude-opus-5-5" },
      });
      expect(settings.providerInstances[id("paddock-claude")]).toEqual({
        driver: paddock,
        displayName: "Claude Code",
        enabled: true,
        accentColor: "#123456",
        config: { harness: "claude-code" },
      });
      expect(settings.defaultModelSelection).toEqual({
        instanceId: id("paddock-claude"),
        model: "claude-opus-5-5",
      });
    }),
  );

  it.effect("keeps a default the user picked on another harness", () =>
    Effect.gen(function* () {
      const settings = yield* settingsAfterBootstrap({
        providerInstances: {
          [id("paddock-codex")]: {
            driver: paddock,
            enabled: true,
            config: { harness: "codex" },
          },
        },
        defaultModelSelection: { instanceId: id("paddock-codex"), model: "gpt-5.5" },
        textGenerationModelSelection: { instanceId: id("paddock-codex"), model: "gpt-5.5" },
      });
      expect(settings.defaultModelSelection).toMatchObject({
        instanceId: id("paddock-codex"),
        model: "gpt-5.5",
      });
      expect(settings.textGenerationModelSelection).toMatchObject({
        instanceId: id("paddock-codex"),
        model: "gpt-5.5",
      });
    }),
  );

  it.effect("moves Paddock selections off the retired short model names", () =>
    Effect.gen(function* () {
      const settings = yield* settingsAfterBootstrap({
        defaultModelSelection: { instanceId: id("paddock-claude"), model: "claude-opus" },
        textGenerationModelSelection: { instanceId: id("paddock-claude"), model: "claude-haiku" },
      });
      expect(settings.defaultModelSelection).toEqual({
        instanceId: id("paddock-claude"),
        model: "claude-opus-5-5",
      });
      expect(settings.textGenerationModelSelection).toEqual({
        instanceId: id("paddock-claude"),
        model: "claude-haiku-5-5",
      });
    }),
  );

  it("needs no harness setting", () => {
    expect(
      paddockBootstrapConfig({
        PADDOCK_API_KEY: "key",
        PADDOCK_PROJECT_ID: "prj_1",
      }),
    ).toMatchObject({ projectId: "prj_1" });
  });
});
