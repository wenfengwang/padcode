import { beforeEach, describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { PaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";

import { paddockThreadCommands } from "./paddockThreadCommands";

const paddock = vi.hoisted(() => ({
  update: vi.fn(async (_sessionId: string, _request: unknown) => ({})),
  delete: vi.fn(async (_sessionId: string) => undefined),
  putReadState: vi.fn(async (sessionId: string, _update: unknown) => ({
    sessionId,
    lastVisitedAt: null,
    markedUnread: false,
  })),
}));

vi.mock("./agents", () => ({ agentScopeFor: () => ({ environmentId: "agt_1" }) }));
vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({
    session: (sessionId: string) => ({
      update: (request: unknown) => paddock.update(sessionId, request),
      delete: () => paddock.delete(sessionId),
    }),
  }),
}));

vi.mock("../padcodeApi", async (original) => ({
  ...(await original<typeof import("../padcodeApi")>()),
  putReadState: paddock.putReadState,
}));

const registry = {} as AtomRegistry.AtomRegistry;
const environmentId = EnvironmentId.make("agt_1");
const threadId = ThreadId.make("ses_1");

beforeEach(() => {
  paddock.update.mockClear();
  paddock.delete.mockClear();
  paddock.putReadState.mockClear();
});

describe("paddockThreadCommands", () => {
  it.effect(
    "writes shared attributes to the session and list placement to the user's read state",
    () =>
      Effect.gen(function* () {
        yield* paddockThreadCommands.archive.run(registry, { environmentId, input: { threadId } });
        yield* paddockThreadCommands.snooze.run(registry, {
          environmentId,
          input: { threadId, snoozedUntil: "2026-12-10T08:00:00.000Z" },
        });
        yield* paddockThreadCommands.settle.run(registry, { environmentId, input: { threadId } });
        expect(paddock.update.mock.calls).toEqual([
          ["ses_1", { metadata: { archived: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) } }],
        ]);
        expect(paddock.putReadState.mock.calls).toEqual([
          ["ses_1", { snoozedUntil: "2026-12-10T08:00:00.000Z" }],
          ["ses_1", { settled: true, snoozedUntil: null }],
        ]);
      }),
  );

  it.effect("deletes the session with the client token", () =>
    Effect.gen(function* () {
      yield* paddockThreadCommands.delete.run(registry, { environmentId, input: { threadId } });
      expect(paddock.delete).toHaveBeenCalledExactlyOnceWith("ses_1");
    }),
  );

  it.effect("fails with a PaddockSessionError carrying the cause", () =>
    Effect.gen(function* () {
      paddock.update.mockRejectedValueOnce(new Error("forbidden"));
      const shared = yield* Effect.flip(
        paddockThreadCommands.archive.run(registry, { environmentId, input: { threadId } }),
      );
      expect(shared).toBeInstanceOf(PaddockSessionError);
      expect(shared.message).toBe("forbidden");
      paddock.putReadState.mockRejectedValueOnce(new Error("no longer a member"));
      const personal = yield* Effect.flip(
        paddockThreadCommands.unpin.run(registry, { environmentId, input: { threadId } }),
      );
      expect(personal).toBeInstanceOf(PaddockSessionError);
      expect(personal.message).toBe("no longer a member");
    }),
  );
});
