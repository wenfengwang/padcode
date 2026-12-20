import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import type { PaddockClient } from "@paddockai/client";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";

import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
  PaddockSessionError,
} from "./paddockThreadCommands.ts";

const scopeFor = () => ({ environmentId: EnvironmentId.make("agt_1") });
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
      const command = createPaddockTitleRegeneration({ scopeFor, regenerate });

      const outcome = yield* command.run(AtomRegistry.make(), target("Old title"));

      expect(regenerate).toHaveBeenCalledWith("ses_1", expect.any(AbortSignal));
      expect(outcome).toEqual({ status: "renamed" });
    }),
  );

  it.effect("reports the same title as unchanged", () =>
    Effect.gen(function* () {
      const command = createPaddockTitleRegeneration({
        scopeFor,
        regenerate: () => Promise.resolve({ title: "Fix the login bug" }),
      });

      const outcome = yield* command.run(AtomRegistry.make(), target("Fix the login bug"));

      expect(outcome).toEqual({ status: "unchanged" });
    }),
  );

  it.effect("fails with the API error message", () =>
    Effect.gen(function* () {
      const command = createPaddockTitleRegeneration({
        scopeFor,
        regenerate: () => Promise.reject(new Error("The thread has no message to title yet")),
      });

      const error = yield* Effect.flip(command.run(AtomRegistry.make(), target("Old")));

      expect(error).toBeInstanceOf(PaddockSessionError);
      expect(error.message).toBe("The thread has no message to title yet");
    }),
  );
});

describe("createPaddockThreadCommands setAutoSettle", () => {
  const run = (enabled: boolean) => {
    const update = vi.fn((_patch: unknown, _options: unknown) => Promise.resolve({}));
    const session = vi.fn((_id: string) => ({ update }));
    const commands = createPaddockThreadCommands({
      scopeFor,
      client: () => ({ session }) as unknown as PaddockClient,
    });
    return commands.setAutoSettle
      .run(AtomRegistry.make(), {
        environmentId: EnvironmentId.make("agt_1"),
        input: { threadId: ThreadId.make("ses_1"), enabled },
      })
      .pipe(Effect.as({ session, update }));
  };

  it.effect("stores when auto-settle was turned off in the session metadata", () =>
    Effect.gen(function* () {
      const { session, update } = yield* run(false);
      expect(session).toHaveBeenCalledWith("ses_1");
      const patch = update.mock.calls[0]?.[0] as { metadata: Record<string, string | null> };
      expect(Object.keys(patch.metadata)).toEqual(["autoSettleDisabled"]);
      expect(Number.isNaN(Date.parse(patch.metadata.autoSettleDisabled ?? ""))).toBe(false);
    }),
  );

  it.effect("removes it to turn auto-settle back on", () =>
    Effect.gen(function* () {
      const { update } = yield* run(true);
      expect(update.mock.calls[0]?.[0]).toEqual({ metadata: { autoSettleDisabled: null } });
    }),
  );
});

describe("createPaddockThreadCommands pull request and branch", () => {
  const sessionTarget = <I>(input: I) => ({
    environmentId: EnvironmentId.make("agt_1"),
    input: { threadId: ThreadId.make("ses_1"), ...input },
  });

  it.effect(
    "writes the link, the replacement, the unlink and the branch to the session's metadata",
    () =>
      Effect.gen(function* () {
        const update = vi.fn((_patch: unknown, _options: unknown) => Promise.resolve({}));
        const session = vi.fn((_id: string) => ({ update }));
        const commands = createPaddockThreadCommands({
          scopeFor,
          client: () => ({ session }) as unknown as PaddockClient,
        });
        const registry = AtomRegistry.make();
        const url = "https://github.com/acme/widgets/pull/42";
        const next = "https://github.com/acme/widgets/pull/43";
        const key = pullRequestMetadataKey("github.com/acme/widgets#42");
        const nextKey = pullRequestMetadataKey("github.com/acme/widgets#43");

        yield* commands.linkPullRequest.run(registry, sessionTarget({ url }));
        yield* commands.linkPullRequest.run(registry, sessionTarget({ url, source: "created" }));
        yield* commands.replacePullRequest.run(registry, sessionTarget({ key, url: next }));
        yield* commands.unlinkPullRequest.run(registry, sessionTarget({ key }));
        yield* commands.setBranch.run(registry, sessionTarget({ branch: "feature/thing" }));

        const link = (linkUrl: string, source: string) => ({
          url: linkUrl,
          source,
          linkedAt: expect.any(String),
        });
        expect(update.mock.calls.map(([patch]) => patch)).toEqual([
          { metadata: { [key]: link(url, "manual") } },
          { metadata: { [key]: link(url, "created") } },
          { metadata: { [key]: null, [nextKey]: link(next, "manual") } },
          { metadata: { [key]: null } },
          { metadata: { branch: "feature/thing" } },
        ]);

        const refused = yield* Effect.result(
          commands.linkPullRequest.run(registry, sessionTarget({ url: "https://github.com/acme" })),
        );
        expect(refused._tag).toBe("Failure");
        expect(update).toHaveBeenCalledTimes(5);
      }),
  );
});
