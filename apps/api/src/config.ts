import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export interface PaddockLoginConfig {
  readonly _tag: "Paddock";
  readonly clerkIssuer: string;
  readonly clerkClientId: string;
  readonly clerkClientSecret: Redacted.Redacted;
  readonly cloudApiUrl: string;
  readonly consoleUrl: URL;
  readonly paddockBaseUrl: string;
  readonly keySecret: Redacted.Redacted<Uint8Array>;
  readonly sessionSecret: Redacted.Redacted<Uint8Array>;
}

export interface DevLoginConfig {
  readonly _tag: "Dev";
  readonly paddockUrl: string;
  readonly projectId: string;
  readonly apiKey: Redacted.Redacted;
}

export interface GitHubConfig {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted;
  readonly tokenSecret: Redacted.Redacted<Uint8Array>;
  readonly webUrl: string;
  readonly apiUrl: string;
}

export interface ApnsConfig {
  readonly keyId: string;
  readonly teamId: string;
  readonly privateKey: Redacted.Redacted;
  readonly bundleIds: ReadonlyArray<string>;
}

export interface FcmConfig {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: Redacted.Redacted;
}

export interface WebConfig {
  readonly host: string;
  readonly dir: string;
}

export interface ApiConfigShape {
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: Redacted.Redacted;
  readonly databaseCa: Option.Option<string>;
  readonly webOrigins: ReadonlyArray<string>;
  readonly publicUrl: URL;
  readonly webUrl: URL;
  readonly cookieDomain: Option.Option<string>;
  readonly web: Option.Option<WebConfig>;
  readonly voiceKeySecret: Redacted.Redacted<Uint8Array>;
  readonly login: PaddockLoginConfig | DevLoginConfig;
  readonly github: Option.Option<GitHubConfig>;
  readonly apns: Option.Option<ApnsConfig>;
  readonly fcm: Option.Option<FcmConfig>;
}

export class ApiConfig extends Context.Service<ApiConfig, ApiConfigShape>()(
  "@t3tools/padcode-api/config/ApiConfig",
) {}

const invalid = (message: string) => Config.fail(new ConfigProvider.SourceError({ message }));

const originOf = (value: string) => {
  const url = new URL(value);
  return url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin;
};

const origins = Config.String("PADCODE_WEB_ORIGINS").pipe(
  Config.withDefault(""),
  Config.flatMap((value) => {
    const origins = value
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0);
    const bad = origins.find((origin) => !URL.canParse(origin) || new URL(origin).host === "");
    return bad === undefined
      ? Config.succeed(origins.map(originOf))
      : invalid(`PADCODE_WEB_ORIGINS: "${bad}" is not an origin URL`);
  }),
);

const baseUrl = (name: string) =>
  Config.URL(name).pipe(Config.map((url) => url.toString().replace(/\/+$/, "")));

const paddockOrigin = (name: string) =>
  baseUrl(name).pipe(
    Config.flatMap((url) =>
      url.endsWith("/v1")
        ? invalid(`${name} is the Paddock API's origin, without /v1 (the SDK adds it)`)
        : Config.succeed(url),
    ),
  );

const secretBytes = (name: string) =>
  Config.Redacted(name).pipe(
    Config.flatMap((secret) => {
      const value = Redacted.value(secret).trim();
      if (/^[0-9a-f]{64}$/i.test(value)) {
        return Config.succeed(Redacted.make<Uint8Array>(Buffer.from(value, "hex")));
      }
      if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
        return Config.succeed(Redacted.make<Uint8Array>(Buffer.from(value, "base64")));
      }
      return invalid(`${name} must be 32 bytes (64 hex characters or base64)`);
    }),
  );

const paddockLogin: Config.Config<PaddockLoginConfig> = Config.all({
  clerkIssuer: baseUrl("CLERK_OAUTH_ISSUER"),
  clerkClientId: Config.NonEmptyString("CLERK_OAUTH_CLIENT_ID"),
  clerkClientSecret: Config.Redacted("CLERK_OAUTH_CLIENT_SECRET"),
  cloudApiUrl: baseUrl("CLOUD_API_URL"),
  consoleUrl: Config.URL("PADDOCK_CONSOLE_URL"),
  paddockBaseUrl: paddockOrigin("PADDOCK_BASE_URL"),
  keySecret: secretBytes("PADCODE_KEY_SECRET"),
  sessionSecret: secretBytes("PADCODE_SESSION_SECRET"),
}).pipe(Config.map((login) => ({ _tag: "Paddock" as const, ...login })));

const devLogin: Config.Config<DevLoginConfig> = Config.all({
  paddockUrl: paddockOrigin("PADCODE_DEV_PADDOCK_URL"),
  projectId: Config.NonEmptyString("PADCODE_DEV_PADDOCK_PROJECT"),
  apiKey: Config.Redacted("PADCODE_DEV_PADDOCK_KEY"),
}).pipe(Config.map((login) => ({ _tag: "Dev" as const, ...login })));

const github: Config.Config<Option.Option<GitHubConfig>> = Config.option(
  Config.NonEmptyString("GITHUB_OAUTH_CLIENT_ID"),
).pipe(
  Config.flatMap((clientId) =>
    Option.isNone(clientId)
      ? Config.succeed(Option.none())
      : Config.all({
          clientSecret: Config.Redacted("GITHUB_OAUTH_CLIENT_SECRET"),
          tokenSecret: secretBytes("PADCODE_GITHUB_TOKEN_SECRET"),
          webUrl: baseUrl("GITHUB_URL").pipe(Config.withDefault("https://github.com")),
          apiUrl: baseUrl("GITHUB_API_URL").pipe(Config.withDefault("https://api.github.com")),
        }).pipe(Config.map((rest) => Option.some({ clientId: clientId.value, ...rest }))),
  ),
);

const apns: Config.Config<Option.Option<ApnsConfig>> = Config.option(
  Config.NonEmptyString("APNS_KEY_ID"),
).pipe(
  Config.flatMap((keyId) =>
    Option.isNone(keyId)
      ? Config.succeed(Option.none())
      : Config.all({
          teamId: Config.NonEmptyString("APNS_TEAM_ID"),
          privateKey: Config.Redacted("APNS_PRIVATE_KEY"),
          bundleIds: Config.NonEmptyString("APNS_BUNDLE_IDS").pipe(
            Config.map((value) =>
              value
                .split(",")
                .map((id) => id.trim())
                .filter((id) => id.length > 0),
            ),
            Config.flatMap((ids) =>
              ids.length > 0 ? Config.succeed(ids) : invalid("APNS_BUNDLE_IDS lists no bundle id"),
            ),
          ),
        }).pipe(Config.map((rest) => Option.some({ keyId: keyId.value, ...rest }))),
  ),
);

const ServiceAccount = Schema.Struct({
  project_id: Schema.NonEmptyString,
  client_email: Schema.NonEmptyString,
  private_key: Schema.NonEmptyString,
});
const decodeServiceAccount = Schema.decodeUnknownOption(Schema.fromJsonString(ServiceAccount));

const fcm: Config.Config<Option.Option<FcmConfig>> = Config.option(
  Config.Redacted("FCM_SERVICE_ACCOUNT_JSON"),
).pipe(
  Config.flatMap((json) => {
    if (Option.isNone(json)) return Config.succeed(Option.none());
    const account = decodeServiceAccount(Redacted.value(json.value));
    return Option.isNone(account)
      ? invalid("FCM_SERVICE_ACCOUNT_JSON is not a Google service account key (JSON)")
      : Config.succeed(
          Option.some({
            projectId: account.value.project_id,
            clientEmail: account.value.client_email,
            privateKey: Redacted.make(account.value.private_key),
          }),
        );
  }),
);

const web: Config.Config<Option.Option<WebConfig>> = Config.option(
  Config.NonEmptyString("PADCODE_WEB_HOST"),
).pipe(
  Config.flatMap((host) =>
    Option.isNone(host)
      ? Config.succeed(Option.none())
      : Config.NonEmptyString("PADCODE_WEB_DIR").pipe(
          Config.map((dir) => Option.some({ host: host.value.toLowerCase(), dir })),
        ),
  ),
);

const config = Config.all({
  host: Config.String("PADCODE_HOST").pipe(Config.withDefault("0.0.0.0")),
  port: Config.Port("PORT").pipe(Config.withDefault(8080)),
  databaseUrl: Config.Redacted("DATABASE_URL"),
  databaseCa: Config.option(Config.NonEmptyString("PADCODE_DATABASE_CA")),
  webOrigins: origins,
  publicUrl: Config.URL("PADCODE_PUBLIC_URL"),
  webUrl: Config.URL("PADCODE_WEB_URL"),
  cookieDomain: Config.option(Config.NonEmptyString("PADCODE_COOKIE_DOMAIN")),
  web,
  voiceKeySecret: secretBytes("PADCODE_VOICE_KEY_SECRET"),
  login: Config.Boolean("PADCODE_DEV_LOGIN").pipe(
    Config.withDefault(false),
    Config.flatMap((dev): Config.Config<PaddockLoginConfig | DevLoginConfig> =>
      dev ? devLogin : paddockLogin,
    ),
  ),
  github,
  apns,
  fcm,
}).pipe(
  Config.flatMap((config) => {
    if (config.login._tag === "Dev" && config.publicUrl.protocol === "https:") {
      return invalid(
        "PADCODE_DEV_LOGIN is for local development and refuses an https PADCODE_PUBLIC_URL",
      );
    }
    const domain = Option.getOrUndefined(config.cookieDomain);
    const host = config.publicUrl.hostname;
    if (domain !== undefined && host !== domain && !host.endsWith(`.${domain}`)) {
      return invalid(`PADCODE_COOKIE_DOMAIN "${domain}" does not cover PADCODE_PUBLIC_URL's host`);
    }
    if (Option.isSome(config.web) && config.web.value.host === host) {
      return invalid(
        "PADCODE_WEB_HOST must differ from PADCODE_PUBLIC_URL's host, which serves the API",
      );
    }
    if (Option.isSome(config.web) && config.web.value.host !== config.webUrl.hostname) {
      return invalid("PADCODE_WEB_HOST must be PADCODE_WEB_URL's host");
    }
    const webOrigins = config.webOrigins.includes(config.webUrl.origin)
      ? config.webOrigins
      : [...config.webOrigins, config.webUrl.origin];
    return Config.succeed({ ...config, webOrigins });
  }),
);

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
