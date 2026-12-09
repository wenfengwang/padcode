import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

export interface ApiConfigShape {
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: Redacted.Redacted;
  readonly webOrigins: ReadonlyArray<string>;
}

export class ApiConfig extends Context.Service<ApiConfig, ApiConfigShape>()(
  "@t3tools/padcode-api/config/ApiConfig",
) {}

const origins = Config.String("PADCODE_WEB_ORIGINS").pipe(
  Config.withDefault(""),
  Config.flatMap((value) => {
    const origins = value
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0);
    const invalid = origins.find((origin) => !URL.canParse(origin));
    return invalid === undefined
      ? Config.succeed(origins.map((origin) => new URL(origin).origin))
      : Config.fail(
          new ConfigProvider.SourceError({
            message: `PADCODE_WEB_ORIGINS: "${invalid}" is not an origin URL`,
          }),
        );
  }),
);

const config = Config.all({
  host: Config.String("PADCODE_HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("PORT").pipe(Config.withDefault(8080)),
  databaseUrl: Config.Redacted("DATABASE_URL"),
  webOrigins: origins,
});

/**
 * Each setting comes from the environment or, when unset there, from the file of the same name in
 * `$PADCODE_SECRETS_DIR` (default /etc/padcode/secrets), where the deployment mounts its secrets.
 */
export const layer = Layer.effect(ApiConfig)(
  Effect.gen(function* () {
    const env = yield* ConfigProvider.ConfigProvider;
    const secretsDir = yield* Config.String("PADCODE_SECRETS_DIR").pipe(
      Config.withDefault("/etc/padcode/secrets"),
    );
    const files = yield* ConfigProvider.fromDir({ rootPath: secretsDir });
    return yield* config.parse(ConfigProvider.orElse(env, files));
  }),
);
