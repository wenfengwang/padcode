import * as Schema from "effect/Schema";

/** USD per token. */
export const TokenRates = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
});
export type TokenRates = typeof TokenRates.Type;

/** Standard rates, and the rates of the fast service mode when the price source lists them. */
export const SpeedRates = Schema.Struct({
  ...TokenRates.fields,
  fast: Schema.NullOr(TokenRates),
});
export type SpeedRates = typeof SpeedRates.Type;

/**
 * A model's list price. A request whose prompt is over a tier's `aboveTokens` bills all its tokens
 * at that tier's rates; tiers are sorted by descending threshold. A fast-mode request uses the
 * tier's `fast`, else the model's `fast`, else the tier's standard rates.
 */
export const ModelRate = Schema.Struct({
  ...SpeedRates.fields,
  tiers: Schema.Array(Schema.Struct({ aboveTokens: Schema.Number, rate: SpeedRates })),
});
export type ModelRate = typeof ModelRate.Type;

/**
 * Body of `GET /usage/prices?model=<id>&model=<id>…`: the list price of each asked model id the
 * price source knows, keyed by the id as asked. `fetchedAt` is when the source was read, null
 * when it never could be.
 */
export const UsagePrices = Schema.Struct({
  fetchedAt: Schema.NullOr(Schema.String),
  models: Schema.Record(Schema.String, ModelRate),
});
export type UsagePrices = typeof UsagePrices.Type;

/** Upper bound for the model ids of one `GET /usage/prices`. */
export const MAX_USAGE_PRICE_MODELS = 200;
