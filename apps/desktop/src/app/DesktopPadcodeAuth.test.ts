import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { vi } from "vite-plus/test";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPadcodeAuth from "./DesktopPadcodeAuth.ts";

const meAnswer = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

const signedInUser = (userId: string) => meAnswer(200, JSON.stringify({ userId, email: null }));

const layerAuth = (options: {
  readonly storedToken: string;
  readonly requests: Array<string>;
  readonly me: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
  readonly decrypt?: (bytes: Uint8Array) => Effect.Effect<string>;
}) =>
  Layer.mergeAll(
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
      stateDir: "/state",
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    FileSystem.layerNoop({
      readFile: () => Effect.succeed(new TextEncoder().encode(options.storedToken)),
      remove: () => Effect.void,
    }),
    Layer.mock(ElectronSafeStorage.ElectronSafeStorage, {
      decryptString:
        options.decrypt ?? ((bytes) => Effect.succeed(new TextDecoder().decode(bytes))),
    }),
    Layer.mock(ElectronWindow.ElectronWindow, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        options.requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
        const answer = request.url.endsWith("/me")
          ? options.me(request)
          : Effect.succeed(new Response(null, { status: 204 }));
        return Effect.map(answer, (response) => HttpClientResponse.fromWeb(request, response));
      }),
    ),
  );

const confirmedUserId = (auth: DesktopPadcodeAuth.DesktopPadcodeAuth["Service"]) =>
  Effect.map(
    auth.confirmedAccount,
    Option.map((account) => account.userId),
  );

const withApi = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.sync(() => vi.stubGlobal("__PADCODE_API_URL__", "https://padcode.test")).pipe(
    Effect.andThen(effect),
    Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())),
  );

it.effect("confirms the signed-in user with /me once per app token", () => {
  const requests: Array<string> = [];
  const answers = [meAnswer(401, "{}"), signedInUser("user-b")];
  return withApi(
    Effect.gen(function* () {
      const a = yield* DesktopPadcodeAuth.make.pipe(
        Effect.provide(
          layerAuth({
            storedToken: "token-a",
            requests,
            me: () => Effect.succeed(signedInUser("user-a")),
          }),
        ),
      );
      const account = Option.getOrThrow(yield* a.confirmedAccount);
      assert.equal(account.userId, "user-a");
      assert.deepEqual(yield* confirmedUserId(a), Option.some("user-a"));
      assert.isTrue(yield* account.current);
      yield* a.signOut;
      assert.isFalse(yield* account.current);
      assert.deepEqual(yield* confirmedUserId(a), Option.none());

      // A refused token confirms nobody, and is asked about again next time.
      const b = yield* DesktopPadcodeAuth.make.pipe(
        Effect.provide(
          layerAuth({
            storedToken: "token-b",
            requests,
            me: () => Effect.succeed(answers.shift()!),
          }),
        ),
      );
      assert.deepEqual(yield* confirmedUserId(b), Option.none());
      assert.deepEqual(yield* confirmedUserId(b), Option.some("user-b"));
      assert.deepEqual(requests, [
        "GET https://padcode.test/me Bearer token-a",
        "POST https://padcode.test/auth/logout Bearer token-a",
        "GET https://padcode.test/me Bearer token-b",
        "GET https://padcode.test/me Bearer token-b",
      ]);
    }),
  );
});

it.effect("does not bring back the stored token when its first read outlasts a sign-out", () => {
  const decrypting = Promise.withResolvers<string>();
  let reads = 0;
  return withApi(
    Effect.gen(function* () {
      const auth = yield* DesktopPadcodeAuth.make.pipe(
        Effect.provide(
          layerAuth({
            storedToken: "token-a",
            requests: [],
            me: () => Effect.succeed(signedInUser("user-a")),
            decrypt: () =>
              ++reads === 1 ? Effect.promise(() => decrypting.promise) : Effect.succeed("token-a"),
          }),
        ),
      );
      const firstRead = yield* auth.getAccessToken.pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* auth.signOut;
      decrypting.resolve("token-a");
      assert.isNull(yield* Fiber.join(firstRead));
      assert.isNull(yield* auth.getAccessToken);
      assert.deepEqual(yield* confirmedUserId(auth), Option.none());
    }),
  );
});

it.effect("confirms nobody when the token is replaced while /me answers", () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  return withApi(
    Effect.gen(function* () {
      const auth = yield* DesktopPadcodeAuth.make.pipe(
        Effect.provide(
          layerAuth({
            storedToken: "token-a",
            requests: [],
            me: () =>
              Effect.promise(() => {
                asked.resolve();
                return answer.promise;
              }),
          }),
        ),
      );
      const confirming = yield* confirmedUserId(auth).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.promise(() => asked.promise);
      yield* auth.signOut;
      answer.resolve(signedInUser("user-a"));
      assert.deepEqual(yield* Fiber.join(confirming), Option.none());
      assert.deepEqual(yield* confirmedUserId(auth), Option.none());
    }),
  );
});

it.effect("logs why /me failed without upstream text", () => {
  const logged: Array<string> = [];
  const logger = Logger.make(({ message, fiber }) => {
    logged.push(
      JSON.stringify({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) }),
    );
  });
  const answers: Array<
    (
      request: HttpClientRequest.HttpClientRequest,
    ) => Effect.Effect<Response, HttpClientError.HttpClientError>
  > = [
    () => Effect.succeed(meAnswer(500, "s3cr3t body")),
    () => Effect.succeed(meAnswer(200, '{"userId":{"leak":"s3cr3t body"}}')),
    (request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "proxy answered s3cr3t text",
          }),
        }),
      ),
  ];
  return withApi(
    Effect.gen(function* () {
      const auth = yield* DesktopPadcodeAuth.make.pipe(
        Effect.provide(
          layerAuth({
            storedToken: "token-a",
            requests: [],
            me: (request) => answers.shift()!(request),
          }),
        ),
      );
      for (let attempt = 0; attempt < 3; attempt++) {
        assert.deepEqual(yield* confirmedUserId(auth), Option.none());
      }
      assert.lengthOf(logged, 3);
      for (const line of logged) {
        assert.notInclude(line, "s3cr3t");
        assert.notInclude(line, "token-a");
      }
      assert.include(logged[0], '"status":500');
    }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
  );
});
