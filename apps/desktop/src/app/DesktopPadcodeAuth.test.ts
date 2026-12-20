import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import { vi } from "vite-plus/test";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPadcodeAuth from "./DesktopPadcodeAuth.ts";

const signedInWith = (
  storedToken: string,
  requests: Array<string>,
  meStatuses: Array<number>,
  userId: string,
) =>
  Layer.mergeAll(
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      path: { join: (...parts: ReadonlyArray<string>) => parts.join("/") },
      stateDir: "/state",
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    FileSystem.layerNoop({
      readFile: () => Effect.succeed(new TextEncoder().encode(storedToken)),
      remove: () => Effect.void,
    }),
    Layer.mock(ElectronSafeStorage.ElectronSafeStorage, {
      decryptString: (bytes) => Effect.succeed(new TextDecoder().decode(bytes)),
    }),
    Layer.mock(ElectronWindow.ElectronWindow, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(`${request.method} ${request.url} ${request.headers.authorization}`);
          const status = request.url.endsWith("/me") ? (meStatuses.shift() ?? 200) : 204;
          return HttpClientResponse.fromWeb(
            request,
            new Response(status === 200 ? JSON.stringify({ userId, email: null }) : null, {
              status,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    ),
  );

it.effect("confirms the signed-in user with /me once per app token", () => {
  vi.stubGlobal("__PADCODE_API_URL__", "https://padcode.test");
  const requests: Array<string> = [];
  return Effect.gen(function* () {
    const a = yield* DesktopPadcodeAuth.make.pipe(
      Effect.provide(signedInWith("token-a", requests, [], "user-a")),
    );
    assert.deepEqual(yield* a.confirmedUserId, Option.some("user-a"));
    assert.deepEqual(yield* a.confirmedUserId, Option.some("user-a"));
    yield* a.signOut;
    assert.deepEqual(yield* a.confirmedUserId, Option.none());

    // A refused token confirms nobody, and is asked about again next time.
    const b = yield* DesktopPadcodeAuth.make.pipe(
      Effect.provide(signedInWith("token-b", requests, [401], "user-b")),
    );
    assert.deepEqual(yield* b.confirmedUserId, Option.none());
    assert.deepEqual(yield* b.confirmedUserId, Option.some("user-b"));
    assert.deepEqual(requests, [
      "GET https://padcode.test/me Bearer token-a",
      "POST https://padcode.test/auth/logout Bearer token-a",
      "GET https://padcode.test/me Bearer token-b",
      "GET https://padcode.test/me Bearer token-b",
    ]);
  }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));
});
