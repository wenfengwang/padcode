import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { setPaddockApiForTesting } from "../sandbox.ts";
import { PaddockDriver, readPaddockModels } from "./driver.ts";

const listing = (names: ReadonlyArray<string>) => {
  const requested: Array<string | undefined> = [];
  setPaddockApiForTesting({
    models: {
      list: async function* (params?: { harness?: string }) {
        requested.push(params?.harness);
        for (const name of names) yield { name };
      },
    },
    agents: { list: async function* () {} },
  } as never);
  return requested;
};

const savedEnv = { ...process.env };
beforeEach(() => {
  process.env.PADDOCK_API_KEY = "pdk_test";
  process.env.PADDOCK_PROJECT_ID = "prj_test";
});
afterEach(() => {
  process.env = { ...savedEnv };
  setPaddockApiForTesting(undefined);
});

const defaultOf = (models: ReadonlyArray<{ slug: string; isDefault?: boolean | undefined }>) =>
  models.find((model) => model.isDefault)?.slug;

describe("readPaddockModels", () => {
  it.effect("asks Paddock for the harness's models and marks its default", () =>
    Effect.gen(function* () {
      const requested = listing(["gpt-5.5"]);
      expect(defaultOf(yield* readPaddockModels("codex"))).toBe("gpt-5.5");
      expect(requested).toEqual(["codex"]);

      listing(["claude-opus-5-5", "claude-sonnet-5-5", "gpt-5.5"]);
      expect(defaultOf(yield* readPaddockModels("pi"))).toBe("claude-sonnet-5-5");

      listing(["claude-opus-5-5", "gpt-5.5"]);
      expect(defaultOf(yield* readPaddockModels("pi"))).toBe("claude-opus-5-5");
    }),
  );
});

const driverLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  TestProviderHost.layer({ runBackgroundWork: false }).pipe(Layer.provide(NodeServices.layer)),
);

const snapshotFor = (harness: string) =>
  Effect.gen(function* () {
    const instance = yield* PaddockDriver.create({
      instanceId: ProviderInstanceId.make(`paddock-${harness}`),
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { enabled: true, harness },
    } as never);
    return yield* instance.snapshot.refresh;
  }).pipe(Effect.scoped, Effect.provide(driverLayer));

describe("PaddockDriver snapshot", () => {
  it.effect("draws each harness with its own driver's icon", () =>
    Effect.gen(function* () {
      listing(["claude-sonnet-5-5", "gpt-5.5"]);
      expect((yield* snapshotFor("claude-code")).iconDriverKind).toBe("claudeAgent");
      expect((yield* snapshotFor("codex")).iconDriverKind).toBe("codex");
      const pi = yield* snapshotFor("pi");
      expect(pi.iconDriverKind).toBe("pi");
      expect(pi.driver).toBe("paddock");
      expect(pi.status).toBe("ready");
    }),
  );

  it.effect("is unavailable when Paddock lists no models for the harness", () =>
    Effect.gen(function* () {
      listing([]);
      const snapshot = yield* snapshotFor("codex");
      expect(snapshot.status).toBe("error");
      expect(snapshot.message).toBe("Paddock offers no models for this harness.");
      expect(snapshot.models).toEqual([]);
    }),
  );
});
