// @effect-diagnostics nodeBuiltinImport:off - PKCE needs a SHA-256 digest of the verifier.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Electron from "electron";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

declare const __PADCODE_API_URL__: string | undefined;

const APP_CALLBACK_PATH = "/auth/app/callback";
const TOKEN_FILE = "padcode-app-token";

const AppTokenResponse = Schema.Struct({ access_token: Schema.String });
const MeResponse = Schema.Struct({ userId: Schema.NonEmptyString });

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-padcode-auth");

export class DesktopPadcodeAuthError extends Schema.TaggedError<DesktopPadcodeAuthError>()(
  "DesktopPadcodeAuthError",
  { message: Schema.String },
) {}

/** The stored app token once read, and the user `/me` named for it. */
interface TokenState {
  readonly token: string | null;
  readonly userId?: string;
}

/** A user `/me` named for the stored app token. */
export interface ConfirmedAccount {
  readonly userId: string;
  /** False once a sign-in or sign-out replaces that token. */
  readonly current: Effect.Effect<boolean>;
}

/**
 * Desktop sign-in to the Padcode API: one-time code + PKCE, exchanged for an app bearer token
 * that the renderer sends as `Authorization: Bearer`.
 */
export class DesktopPadcodeAuth extends Context.Service<
  DesktopPadcodeAuth,
  {
    readonly getAccessToken: Effect.Effect<string | null>;
    /** The account `/me` names for the stored app token; none while signed out or unconfirmed. */
    readonly confirmedAccount: Effect.Effect<Option.Option<ConfirmedAccount>>;
    readonly signIn: Effect.Effect<string | null, DesktopPadcodeAuthError>;
    readonly signOut: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopPadcodeAuth") {}

const base64Url = (bytes: Buffer) => bytes.toString("base64url");

const resolvePadcodeApiUrl = (raw: string | undefined): URL | null => {
  const trimmed = raw?.trim().replace(/\/+$/, "");
  if (!trimmed || !URL.canParse(trimmed)) return null;
  return new URL(trimmed);
};

/** The code the API appended to its app callback, when `url` is that callback. */
const readAppCallbackCode = (apiUrl: URL, url: string): Option.Option<string> => {
  if (!URL.canParse(url)) return Option.none();
  const parsed = new URL(url);
  if (parsed.origin !== apiUrl.origin || parsed.pathname !== APP_CALLBACK_PATH) {
    return Option.none();
  }
  return Option.fromNullishOr(parsed.searchParams.get("code"));
};

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const client = yield* HttpClient.HttpClient;
  const apiUrl = resolvePadcodeApiUrl(
    typeof __PADCODE_API_URL__ === "string" ? __PADCODE_API_URL__ : undefined,
  );
  const tokenPath = environment.path.join(environment.stateDir, TOKEN_FILE);
  const tokenRef = yield* Ref.make<Option.Option<TokenState>>(Option.none());
  const signInLock = yield* Semaphore.make(1);
  const confirmLock = yield* Semaphore.make(1);

  const readStoredToken = Effect.gen(function* () {
    const bytes = yield* fileSystem.readFile(tokenPath).pipe(Effect.option);
    if (Option.isNone(bytes)) return null;
    return yield* safeStorage.decryptString(bytes.value).pipe(
      Effect.tapError((error) => logWarning("stored app token could not be decrypted", { error })),
      Effect.orElseSucceed(() => null),
    );
  });

  const storeToken = Effect.fn("desktop.padcodeAuth.storeToken")(function* (token: string | null) {
    // A new state also forgets the old token's user, and ends confirmations still in flight.
    yield* Ref.set(tokenRef, Option.some({ token }));
    if (token === null) {
      yield* fileSystem.remove(tokenPath, { force: true }).pipe(Effect.ignore);
      return;
    }
    const available = yield* safeStorage.isEncryptionAvailable.pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!available) {
      yield* logWarning("safe storage is unavailable; the app token is kept for this run only");
      return;
    }
    yield* safeStorage.encryptString(token).pipe(
      Effect.flatMap((bytes) =>
        fileSystem
          .makeDirectory(environment.stateDir, { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFile(tokenPath, bytes, { mode: 0o600 }))),
      ),
      Effect.tapError((error) => logWarning("app token could not be stored", { error })),
      Effect.ignore,
    );
  });

  // A sign-in or sign-out while the file is still being read wins over what the read found.
  const loadToken = Effect.gen(function* () {
    const loaded = yield* Ref.get(tokenRef);
    if (Option.isSome(loaded)) return loaded.value;
    const stored: TokenState = { token: yield* readStoredToken };
    return yield* Ref.modify(tokenRef, (current) =>
      Option.isSome(current) ? [current.value, current] : [stored, Option.some(stored)],
    );
  });

  const getAccessToken = Effect.map(loadToken, (state) => state.token);

  // The answer counts only if the token state `/me` was asked about is still the stored one.
  const confirmToken = Effect.fn("desktop.padcodeAuth.confirmToken")(function* (
    api: URL,
    token: string,
    asked: TokenState,
  ) {
    const me = yield* client
      .execute(
        HttpClientRequest.get(new URL("/me", api).href).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(MeResponse)),
        Effect.timeout("10 seconds"),
      );
    const answered: TokenState = { token, userId: me.userId };
    return yield* Ref.modify(
      tokenRef,
      (current): readonly [TokenState | undefined, Option.Option<TokenState>] =>
        Option.isSome(current) && current.value === asked
          ? [answered, Option.some(answered)]
          : [undefined, current],
    );
  });

  // A token belongs to one user, so `/me` is asked once per token.
  const confirmedAccount = Effect.gen(function* () {
    const state = yield* loadToken;
    if (state.token === null || apiUrl === null) return Option.none<ConfirmedAccount>();
    const confirmed =
      state.userId === undefined ? yield* confirmToken(apiUrl, state.token, state) : state;
    const userId = confirmed?.userId;
    if (confirmed === undefined || userId === undefined) return Option.none<ConfirmedAccount>();
    return Option.some<ConfirmedAccount>({
      userId,
      current: Effect.map(
        Ref.get(tokenRef),
        (current) => Option.isSome(current) && current.value === confirmed,
      ),
    });
  }).pipe(
    Effect.catch((error) =>
      logWarning(
        "the signed-in account could not be confirmed",
        // Response bodies and transport messages come from upstream and may carry secrets.
        error._tag === "HttpClientError"
          ? {
              reason: error.reason._tag,
              ...(error.response ? { status: error.response.status } : {}),
            }
          : { reason: error._tag },
      ).pipe(Effect.as(Option.none<ConfirmedAccount>())),
    ),
    confirmLock.withPermits(1),
    Effect.withSpan("desktop.padcodeAuth.confirmedAccount"),
  );

  const awaitAppCode = Effect.fn("desktop.padcodeAuth.awaitAppCode")(function* (
    api: URL,
    startUrl: URL,
  ) {
    const parent = yield* electronWindow.focusedMainOrFirst;
    const window = yield* electronWindow
      .create(
        {
          width: 520,
          height: 720,
          show: true,
          ...(Option.isSome(parent) ? { parent: parent.value, modal: true } : {}),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            partition: "padcode-auth",
          },
        },
        { auxiliary: true },
      )
      .pipe(Effect.mapError((error) => new DesktopPadcodeAuthError({ message: error.message })));
    return yield* Effect.callback<string | null, DesktopPadcodeAuthError>((resume) => {
      let settled = false;
      const settle = (result: Effect.Effect<string | null, DesktopPadcodeAuthError>) => {
        if (settled) return;
        settled = true;
        resume(result);
        if (!window.isDestroyed()) window.close();
      };
      const finish = (code: string | null) => settle(Effect.succeed(code));
      const onNavigate = (event: Electron.Event, url: string) => {
        const code = readAppCallbackCode(api, url);
        if (Option.isNone(code)) return;
        event.preventDefault();
        finish(code.value);
      };
      window.webContents.on("will-redirect", onNavigate);
      window.webContents.on("will-navigate", onNavigate);
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on(
        "did-fail-load",
        (_event, errorCode, errorDescription, _url, isMainFrame) => {
          if (!isMainFrame || errorCode === -3) return;
          settle(
            Effect.fail(
              new DesktopPadcodeAuthError({
                message: `The sign-in page could not be loaded: ${errorDescription}`,
              }),
            ),
          );
        },
      );
      window.once("closed", () => finish(null));
      void window.loadURL(startUrl.href).catch(() => undefined);
      return Effect.sync(() => {
        settled = true;
        if (!window.isDestroyed()) window.close();
      });
    });
  });

  const exchangeCode = Effect.fn("desktop.padcodeAuth.exchangeCode")(
    function* (api: URL, code: string, verifier: string) {
      const response = yield* client.execute(
        HttpClientRequest.post(new URL("/auth/app-token", api).href).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({ code, code_verifier: verifier }),
        ),
      );
      if (response.status !== 200) {
        return yield* new DesktopPadcodeAuthError({
          message: `Sign-in could not be completed: the API answered ${response.status}.`,
        });
      }
      const body = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(AppTokenResponse)),
      );
      return body.access_token;
    },
    Effect.catchTags({
      HttpClientError: (error) =>
        Effect.fail(new DesktopPadcodeAuthError({ message: `Sign-in failed: ${error.message}` })),
      SchemaError: () =>
        Effect.fail(
          new DesktopPadcodeAuthError({ message: "Sign-in failed: the API returned no token." }),
        ),
    }),
  );

  const signIn = Effect.gen(function* () {
    if (apiUrl === null) {
      return yield* new DesktopPadcodeAuthError({
        message: "This build has no Padcode API URL (VITE_PADCODE_API_URL).",
      });
    }
    const verifier = base64Url(NodeCrypto.randomBytes(48));
    const challenge = base64Url(NodeCrypto.createHash("sha256").update(verifier).digest());
    const startUrl = new URL("/auth/paddock/start", apiUrl);
    startUrl.searchParams.set("client", "desktop");
    startUrl.searchParams.set("app_challenge", challenge);
    const code = yield* awaitAppCode(apiUrl, startUrl);
    if (code === null) return null;
    const token = yield* exchangeCode(apiUrl, code, verifier);
    yield* storeToken(token);
    return token;
  }).pipe(signInLock.withPermits(1), Effect.withSpan("desktop.padcodeAuth.signIn"));

  const signOut = Effect.gen(function* () {
    const token = yield* getAccessToken;
    yield* storeToken(null);
    if (token === null || apiUrl === null) return;
    yield* client
      .execute(
        HttpClientRequest.post(new URL("/auth/logout", apiUrl).href).pipe(
          HttpClientRequest.bearerToken(token),
        ),
      )
      .pipe(
        Effect.tapError((error) => logWarning("app token could not be revoked", { error })),
        Effect.ignore,
      );
  }).pipe(Effect.withSpan("desktop.padcodeAuth.signOut"));

  return DesktopPadcodeAuth.of({ getAccessToken, confirmedAccount, signIn, signOut });
});

export const layer = Layer.effect(DesktopPadcodeAuth, make);
