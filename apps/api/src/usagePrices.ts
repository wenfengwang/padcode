import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Auth from "./auth.ts";
import {
  MAX_USAGE_PRICE_MODELS,
  type ModelRate,
  type SpeedRates,
  type TokenRates,
  type UsagePrices as UsagePricesBody,
} from "./contract/usagePrices.ts";
import { ApiError } from "./http.ts";

export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_PRICES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const PRICES_TTL_MS = 24 * 60 * 60 * 1000;
const RETRY_FLOOR_MS = 60 * 1000;
const FETCH_TIMEOUT = Duration.seconds(30);

export type RateTable = ReadonlyMap<string, ModelRate>;

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (name: string, field: "cacheRead" | "cacheWrite") =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.input > 0
      ? (standard[field] / standard.input) * input
      : input);
  return {
    input,
    output,
    cacheRead: cacheRate("cache_read_input_token_cost", "cacheRead"),
    cacheWrite: cacheRate("cache_creation_input_token_cost", "cacheWrite"),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    input: rates.input * multiple,
    output: rates.output * multiple,
    cacheRead: rates.cacheRead * multiple,
    cacheWrite: rates.cacheWrite * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
  };
}

const CONTEXT_TIER_INPUT_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority)?$/;

function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ModelRate["tiers"] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.output) ?? base;
      return {
        aboveTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .toSorted((a, b) => b.aboveTokens - a.aboveTokens);
}

const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "mistral",
  "openai",
  "xai",
]);

function normalizeModel(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite === b.cacheWrite
  );
}

function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  if (!sameTokenRates(a, b) || !sameTokenRates(fast, b.fast ?? fast)) return null;
  return { ...a, fast };
}

function mergeTiers(a: ModelRate["tiers"], b: ModelRate["tiers"]): ModelRate["tiers"] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: Array<ModelRate["tiers"][number]> = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.aboveTokens !== other.aboveTokens || rate === null) return null;
    merged.push({ aboveTokens: tier.aboveTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const tiers = mergeTiers(a.tiers, b.tiers);
  return speeds === null || tiers === null ? null : { ...speeds, tiers };
}

export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;
    const key = normalizeModel(name);
    if (key.length === 0) continue;
    table.set(key, {
      ...readSpeedRates(entry, standard),
      tiers: readContextTiers(entry, standard),
    });
  }

  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }
  return table;
}

const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  const normalized = normalizeModel(model);
  const bracket = normalized.indexOf("[");
  const key = bracket === -1 ? normalized : normalized.slice(0, bracket);
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  return table.get(key) ?? null;
}

export interface UsagePricesShape {
  readonly lookup: (models: ReadonlyArray<string>) => Effect.Effect<UsagePricesBody>;
}

export class UsagePrices extends Context.Service<UsagePrices, UsagePricesShape>()(
  "@t3tools/padcode-api/usagePrices",
) {}

export const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  let table: RateTable = new Map();
  let fetchedAtMs: number | null = null;
  let failedAtMs: number | null = null;

  const fetchTable = (url: string, accept: string) =>
    http
      .execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("accept", accept),
          HttpClientRequest.setHeader("user-agent", "padcode"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.timeout(FETCH_TIMEOUT),
        Effect.map((document) => {
          const parsed = parseRateTable(document);
          return parsed.size > 0 ? parsed : null;
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning(`Could not read model prices from ${url}`, cause).pipe(Effect.as(null)),
        ),
      );

  const due = (now: number) =>
    (fetchedAtMs === null || now - fetchedAtMs >= PRICES_TTL_MS) &&
    (failedAtMs === null || now - failedAtMs >= RETRY_FLOOR_MS);

  const refresh = Effect.gen(function* () {
    if (!due(yield* Clock.currentTimeMillis)) return;
    const fetched =
      (yield* fetchTable(LITELLM_PRICES_URL, "application/json")) ??
      (yield* fetchTable(LITELLM_PRICES_API_URL, "application/vnd.github.raw+json"));
    const now = yield* Clock.currentTimeMillis;
    if (fetched === null) {
      failedAtMs = now;
      return;
    }
    table = fetched;
    fetchedAtMs = now;
    failedAtMs = null;
  });

  return UsagePrices.of({
    lookup: Effect.fn("UsagePrices.lookup")(function* (models) {
      if (fetchedAtMs === null) {
        yield* Fiber.await(yield* lock.withPermit(refresh).pipe(Effect.forkIn(scope)));
      } else if (due(yield* Clock.currentTimeMillis)) {
        yield* lock.withPermitsIfAvailable(1)(refresh).pipe(Effect.forkIn(scope));
      }
      const prices: Record<string, ModelRate> = {};
      for (const model of models) {
        const rate = lookupRate(table, model);
        if (rate !== null) prices[model] = rate;
      }
      return {
        fetchedAt:
          fetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(fetchedAtMs)),
        models: prices,
      };
    }),
  });
});

export const layer = Layer.effect(UsagePrices)(make).pipe(Layer.provide(FetchHttpClient.layer));

export const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const prices = yield* UsagePrices;
    return HttpRouter.add(
      "GET",
      "/usage/prices",
      Effect.gen(function* () {
        const { model } = yield* HttpServerRequest.ParsedSearchParams;
        const models = [...new Set(typeof model === "string" ? [model] : (model ?? []))].filter(
          (id) => id.trim() !== "",
        );
        if (models.length > MAX_USAGE_PRICE_MODELS) {
          return yield* new ApiError({
            status: 400,
            code: "too_many_models",
            message: `Ask for at most ${MAX_USAGE_PRICE_MODELS} models at once`,
          });
        }
        const answer = yield* prices.lookup(models);
        return HttpServerResponse.jsonUnsafe(answer, {
          headers: {
            "cache-control": answer.fetchedAt === null ? "no-store" : "private, max-age=3600",
          },
        });
      }),
    ).pipe(Layer.provide(Auth.layerMiddleware));
  }),
);
