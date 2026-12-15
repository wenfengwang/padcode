// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ApiConfig from "../src/config.ts";
import * as Db from "../src/db.ts";
import * as Http from "../src/http.ts";
import * as Store from "../src/store.ts";
import * as UsagePrices from "../src/usagePrices.ts";

const LITELLM = {
  sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0 },
  "claude-sonnet-4-5": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_read_input_token_cost: 0.3e-6,
    cache_creation_input_token_cost: 3.75e-6,
    input_cost_per_token_above_200k_tokens: 6e-6,
    output_cost_per_token_above_200k_tokens: 22.5e-6,
  },
  "anthropic/claude-opus-4-6": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 25e-6,
    provider_specific_entry: { fast: 6 },
  },
  "openrouter/anthropic/claude-opus-4-6": {
    input_cost_per_token: 9e-6,
    output_cost_per_token: 9e-6,
  },
  "gpt-5": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    input_cost_per_token_priority: 2.5e-6,
    output_cost_per_token_priority: 20e-6,
  },
  "no-output-rate": { input_cost_per_token: 1e-6 },
};

describe("parseRateTable", () => {
  const table = UsagePrices.parseRateTable(LITELLM);

  it("reads standard, cache, fast and long-context rates", () => {
    assert.deepStrictEqual(UsagePrices.lookupRate(table, "claude-sonnet-4-5"), {
      input: 3e-6,
      output: 15e-6,
      cacheRead: 0.3e-6,
      cacheWrite: 3.75e-6,
      fast: null,
      tiers: [
        {
          aboveTokens: 200_000,
          rate: { input: 6e-6, output: 22.5e-6, cacheRead: 0.6e-6, cacheWrite: 7.5e-6, fast: null },
        },
      ],
    });
    assert.deepStrictEqual(UsagePrices.lookupRate(table, "gpt-5")?.fast, {
      input: 2.5e-6,
      output: 20e-6,
      cacheRead: 2.5e-6,
      cacheWrite: 2.5e-6,
    });
    const opusFast = UsagePrices.lookupRate(table, "claude-opus-4-6")?.fast;
    assert.closeTo(opusFast!.input, 30e-6, 1e-12);
    assert.closeTo(opusFast!.output, 150e-6, 1e-12);
    assert.closeTo(opusFast!.cacheRead, 30e-6, 1e-12);
  });

  it("prices a bare id at the model maker's rate and a context variant at its base", () => {
    assert.strictEqual(UsagePrices.lookupRate(table, "claude-opus-4-6")?.input, 5e-6);
    assert.strictEqual(UsagePrices.lookupRate(table, "Claude-Sonnet-4-5[1m]")?.output, 15e-6);
  });

  it("leaves out models without both rates and bare family names", () => {
    assert.isNull(UsagePrices.lookupRate(table, "no-output-rate"));
    assert.isNull(UsagePrices.lookupRate(table, "sonnet"));
    assert.isNull(UsagePrices.lookupRate(table, "unknown-model"));
  });
});

const layerSource = (respond: (url: string) => Response | null) => {
  const urls: string[] = [];
  const layer = Layer.effect(UsagePrices.UsagePrices)(UsagePrices.make).pipe(
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            urls.push(request.url);
            const response = respond(request.url);
            return response === null
              ? Effect.never
              : Effect.succeed(HttpClientResponse.fromWeb(request, response));
          }),
        ),
      ),
    ),
  );
  return { urls, layer };
};

const settle = Effect.repeat(Effect.yieldNow, { times: 20 });

const inputRate = (answer: { readonly models: Record<string, { readonly input: number }> }) =>
  answer.models["claude-sonnet-4-5"]?.input;

describe("UsagePrices", () => {
  it.effect("falls back to the GitHub API, then reads the list once a day", () => {
    const source = layerSource((url) =>
      url === UsagePrices.LITELLM_PRICES_URL
        ? new Response("busy", { status: 503 })
        : Response.json(LITELLM),
    );
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      const first = yield* prices.lookup(["claude-sonnet-4-5", "unknown-model"]);
      assert.deepStrictEqual(Object.keys(first.models), ["claude-sonnet-4-5"]);
      assert.isNotNull(first.fetchedAt);
      yield* prices.lookup(["gpt-5"]);
      assert.strictEqual(source.urls.length, 2);
      assert.match(source.urls[1]!, /api\.github\.com/);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("reads a day-old list again in the background, answering from it meanwhile", () => {
    let list: object = LITELLM;
    const source = layerSource(() => Response.json(list));
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      assert.strictEqual(inputRate(yield* prices.lookup(["claude-sonnet-4-5"])), 3e-6);
      list = {
        "claude-sonnet-4-5": { input_cost_per_token: 4e-6, output_cost_per_token: 16e-6 },
      };
      yield* TestClock.adjust("23 hours");
      assert.strictEqual(inputRate(yield* prices.lookup(["claude-sonnet-4-5"])), 3e-6);
      assert.strictEqual(source.urls.length, 1);

      yield* TestClock.adjust("2 hours");
      assert.strictEqual(inputRate(yield* prices.lookup(["claude-sonnet-4-5"])), 3e-6);
      yield* settle;
      assert.strictEqual(source.urls.length, 2);
      assert.strictEqual(inputRate(yield* prices.lookup(["claude-sonnet-4-5"])), 4e-6);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("keeps the last list when a read fails and tries again after a minute", () => {
    let up = true;
    const source = layerSource(() =>
      up ? Response.json(LITELLM) : new Response("down", { status: 500 }),
    );
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      yield* prices.lookup([]);
      up = false;
      yield* TestClock.adjust("25 hours");
      yield* prices.lookup([]);
      yield* settle;
      assert.strictEqual(source.urls.length, 3);
      assert.strictEqual(inputRate(yield* prices.lookup(["claude-sonnet-4-5"])), 3e-6);
      yield* settle;
      assert.strictEqual(source.urls.length, 3);

      up = true;
      yield* TestClock.adjust("61 seconds");
      yield* prices.lookup([]);
      yield* settle;
      assert.strictEqual(source.urls.length, 4);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("gives up on a list whose body never ends, and waits a minute after that", () => {
    const source = layerSource(
      () =>
        new Response(new ReadableStream({ start: () => {} }), {
          headers: { "content-type": "application/json" },
        }),
    );
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      const first = yield* prices.lookup(["claude-sonnet-4-5"]).pipe(Effect.forkChild);
      const second = yield* prices.lookup(["gpt-5"]).pipe(Effect.forkChild);
      yield* settle;
      assert.strictEqual(source.urls.length, 1);
      yield* TestClock.adjust("30 seconds");
      yield* settle;
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Fiber.join(first), { fetchedAt: null, models: {} });
      assert.deepStrictEqual(yield* Fiber.join(second), { fetchedAt: null, models: {} });
      assert.strictEqual(source.urls.length, 2);

      yield* TestClock.adjust("59 seconds");
      yield* prices.lookup([]);
      assert.strictEqual(source.urls.length, 2);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("finishes the first read for later lookups when its lookup goes away", () => {
    const source = layerSource(() => null);
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      const leaving = yield* prices.lookup([]).pipe(Effect.forkChild);
      yield* settle;
      yield* Fiber.interrupt(leaving);
      const staying = yield* prices.lookup([]).pipe(Effect.forkChild);
      yield* settle;
      assert.strictEqual(source.urls.length, 1);
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(staying);
      assert.strictEqual(source.urls.length, 2);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("gives up on a list that never arrives", () => {
    const source = layerSource(() => null);
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      const lookup = yield* prices.lookup(["claude-sonnet-4-5"]).pipe(Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("30 seconds");
      yield* settle;
      yield* TestClock.adjust("30 seconds");
      assert.deepStrictEqual(yield* Fiber.join(lookup), { fetchedAt: null, models: {} });
      assert.strictEqual(source.urls.length, 2);
    }).pipe(Effect.provide(source.layer));
  });

  it.effect("answers with no prices while the list cannot be read", () => {
    const source = layerSource(() => new Response("down", { status: 500 }));
    return Effect.gen(function* () {
      const prices = yield* UsagePrices.UsagePrices;
      assert.deepStrictEqual(yield* prices.lookup(["claude-sonnet-4-5"]), {
        fetchedAt: null,
        models: {},
      });
      yield* prices.lookup(["claude-sonnet-4-5"]);
      assert.strictEqual(source.urls.length, 2);
    }).pipe(Effect.provide(source.layer));
  });
});

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}
const run = NodeCrypto.randomBytes(4).toString("hex");
const asked: string[][] = [];

const layerApp = HttpRouter.serve(
  UsagePrices.layerRoutes.pipe(Layer.provideMerge(Http.layerRoutes)),
).pipe(
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(
    Layer.succeed(
      UsagePrices.UsagePrices,
      UsagePrices.UsagePrices.of({
        lookup: (models) =>
          Effect.sync(() => {
            asked.push([...models]);
            const table = UsagePrices.parseRateTable(LITELLM);
            return {
              fetchedAt: "2026-12-15T00:00:00.000Z",
              models: Object.fromEntries(
                models.flatMap((model) => {
                  const rate = UsagePrices.lookupRate(table, model);
                  return rate === null ? [] : [[model, rate]];
                }),
              ),
            };
          }),
      }),
    ),
  ),
  Layer.provideMerge(Db.layer),
  Layer.provide(ApiConfig.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: databaseUrl,
        PADCODE_SECRETS_DIR: "/nonexistent",
        PADCODE_PUBLIC_URL: "http://api.test",
        PADCODE_WEB_URL: "http://web.test",
        PADCODE_WEB_ORIGINS: "http://web.test",
        PADCODE_DEV_LOGIN: "1",
        PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100",
        PADCODE_DEV_PADDOCK_PROJECT: "prj_dev_test",
        PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev_static",
        PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const get = (path: string, headers: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders(headers)),
    );
    return {
      status: response.status,
      cacheControl: response.headers["cache-control"],
      body: (yield* response.json) as any,
    };
  });

describe("GET /usage/prices", () => {
  it.layer(layerApp, { excludeTestServices: true })((it) => {
    it.effect("answers a signed-in user with the asked models' prices", () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* get("/usage/prices?model=gpt-5")).status, 401);

        const userId = `user_prices_${run}`;
        yield* Store.bindUser({ userId, email: null, projectId: `prj_${userId}` });
        const headers = {
          authorization: `Bearer ${yield* Store.createSession({ userId, kind: "app" })}`,
        };
        const answer = yield* get(
          "/usage/prices?model=gpt-5&model=sonnet&model=gpt-5&model=claude-sonnet-4-5",
          headers,
        );
        assert.strictEqual(answer.status, 200);
        assert.strictEqual(answer.cacheControl, "private, max-age=3600");
        assert.deepStrictEqual(Object.keys(answer.body.models).toSorted(), [
          "claude-sonnet-4-5",
          "gpt-5",
        ]);
        assert.deepStrictEqual(asked.at(-1), ["gpt-5", "sonnet", "claude-sonnet-4-5"]);

        const many = Array.from({ length: 201 }, (_, index) => `model=m${index}`).join("&");
        const refused = yield* get(`/usage/prices?${many}`, headers);
        assert.strictEqual(refused.status, 400);
        assert.strictEqual(refused.body.error.code, "too_many_models");
      }),
    );
  });
});
