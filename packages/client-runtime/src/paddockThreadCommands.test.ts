import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { createPaddockTitleRegeneration, PaddockSessionError } from "./paddockThreadCommands.ts";

const target = (currentTitle: string) => ({
  environmentId: EnvironmentId.make("agt_1"),
  input: { threadId: ThreadId.make("ses_1"), currentTitle },
});

describe("createPaddockTitleRegeneration", () => {
  it.effect("regenerates the session title and reports a new title as renamed", () =>
    Effect.gen(function* () {
      const regenerate = vi.fn((_sessionId: string, _signal: AbortSignal) =>
        Promise.resolve({ title: "Fix the login bug" }),
      );
      const command = createPaddockTitleRegeneration({ regenerate });

      const outcome = yield* command.run(AtomRegistry.make(), target("Old title"));

      expect(regenerate).toHaveBeenCalledWith("ses_1", expect.any(AbortSignal));
      expect(outcome).toEqual({ status: "renamed" });
    }),
  );

  it.effect("reports the same title as unchanged", () =>
    Effect.gen(function* () {
      const command = createPaddockTitleRegeneration({
        regenerate: () => Promise.resolve({ title: "Fix the login bug" }),
      });

      const outcome = yield* command.run(AtomRegistry.make(), target("Fix the login bug"));

      expect(outcome).toEqual({ status: "unchanged" });
    }),
  );

  it.effect("fails with the API error message", () =>
    Effect.gen(function* () {
      const command = createPaddockTitleRegeneration({
        regenerate: () => Promise.reject(new Error("The thread has no message to title yet")),
      });

      const error = yield* Effect.flip(command.run(AtomRegistry.make(), target("Old")));

      expect(error).toBeInstanceOf(PaddockSessionError);
      expect(error.message).toBe("The thread has no message to title yet");
    }),
  );
});
