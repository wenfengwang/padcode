import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { requestProcessTable } from "./NativeTelemetryClient.ts";

it.effect("bounds a process-table write that outlasts the deadline", () =>
  Effect.gen(function* () {
    const response = yield* Deferred.make<void>();
    const writing = yield* Deferred.make<void>();
    const fiber = yield* requestProcessTable(
      Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.sleep(300))),
      response,
      Duration.millis(250),
    ).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(writing);
    yield* TestClock.adjust(250);
    expect(fiber.pollUnsafe()?._tag).toBe("Success");
    expect((yield* Fiber.join(fiber)).timeoutMs).toBe(250);
  }),
);
