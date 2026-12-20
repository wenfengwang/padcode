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

describe("createPaddockThreadCommands list placement", () => {
  const setup = () => {
    const update = vi.fn((_patch: unknown, _options: unknown) => Promise.resolve({}));
    const session = vi.fn((_id: string) => ({ update }));
    const list = vi.fn((_sessionId: string, _update: unknown) => Promise.resolve());
    const listing = { environmentId: EnvironmentId.make("agt_1") };
    const scopeOf = vi.fn(
      (_target: { readonly sessionId: string }): { readonly environmentId: EnvironmentId } | null =>
        listing,
    );
    const commands = createPaddockThreadCommands({
      scopeFor: scopeOf,
      client: () => ({ session }) as unknown as PaddockClient,
      list,
    });
    const target = <I>(input: I, environmentId = "agt_1") => ({
      environmentId: EnvironmentId.make(environmentId),
      input: { threadId: ThreadId.make("ses_1"), ...input },
    });
    return { update, list, scopeOf, commands, target, registry: AtomRegistry.make() };
  };

  it.effect(
    "keeps pins, order, settle, snooze and auto-settle in the user's own list; archive stays shared",
    () =>
      Effect.gen(function* () {
        const { update, list, commands, target, registry } = setup();
        yield* commands.pin.run(registry, target({ orderKey: "m" }));
        yield* commands.unpin.run(registry, target({}));
        yield* commands.reorderPin.run(registry, target({ orderKey: "n" }));
        yield* commands.reorderActive.run(registry, target({ orderKey: "c" }));
        yield* commands.settle.run(registry, target({}));
        yield* commands.unsettle.run(registry, target({}));
        yield* commands.snooze.run(registry, target({ snoozedUntil: "2026-12-10T08:00:00.000Z" }));
        yield* commands.unsnooze.run(registry, target({}));
        yield* commands.setAutoSettle.run(registry, target({ enabled: false }));
        yield* commands.setAutoSettle.run(registry, target({ enabled: true }));
        yield* commands.archive.run(registry, target({}));
        yield* commands.unarchive.run(registry, target({}));

        expect(list.mock.calls).toEqual([
          [
            "ses_1",
            { pinned: true, pinOrder: "m", settled: false, snoozedUntil: null, unsettled: true },
          ],
          ["ses_1", { pinned: false, pinOrder: null, unsettled: true }],
          ["ses_1", { pinOrder: "n" }],
          ["ses_1", { activeOrder: "c" }],
          ["ses_1", { settled: true, snoozedUntil: null }],
          ["ses_1", { settled: false, unsettled: true }],
          ["ses_1", { snoozedUntil: "2026-12-10T08:00:00.000Z" }],
          ["ses_1", { snoozedUntil: null, unsettled: true }],
          ["ses_1", { autoSettle: false }],
          ["ses_1", { autoSettle: true }],
          ["ses_1", { unsettled: true }],
        ]);
        expect(update.mock.calls.map(([patch]) => patch)).toEqual([
          { metadata: { archived: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) } },
          { metadata: { archived: null } },
        ]);
      }),
  );

  it.effect("fails a list action the API refused, and unarchives nothing it could not place", () =>
    Effect.gen(function* () {
      const { update, list, commands, target, registry } = setup();
      list.mockRejectedValue(new Error("no longer a member"));
      const pin = yield* Effect.flip(commands.pin.run(registry, target({})));
      expect(pin).toBeInstanceOf(PaddockSessionError);
      expect(pin.message).toBe("no longer a member");
      const unarchive = yield* Effect.flip(commands.unarchive.run(registry, target({})));
      expect(unarchive.message).toBe("no longer a member");
      expect(update).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses a session that is not this server's, placing nothing anywhere", () =>
    Effect.gen(function* () {
      const { update, list, scopeOf, commands, target, registry } = setup();
      const refuse = <A>(action: Effect.Effect<A, PaddockSessionError>) =>
        Effect.map(Effect.flip(action), (error) =>
          expect(error.message).toBe("This session is not available on this server."),
        );
      yield* refuse(commands.pin.run(registry, target({}, "agt_2")));
      yield* refuse(commands.settle.run(registry, target({}, "agt_2")));
      yield* refuse(commands.unarchive.run(registry, target({}, "agt_2")));
      scopeOf.mockReturnValue(null);
      yield* refuse(commands.reorderActive.run(registry, target({ orderKey: "c" })));
      yield* refuse(commands.unarchive.run(registry, target({})));
      expect(list).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    }),
  );

  it.effect("restores an archived session only for the account and listing that placed it", () =>
    Effect.gen(function* () {
      const { update, list, scopeOf, commands, target, registry } = setup();
      const anotherAccount = { environmentId: EnvironmentId.make("agt_1") };
      for (const after of [anotherAccount, null]) {
        list.mockImplementationOnce(async () => {
          scopeOf.mockReturnValue(after);
        });
        const error = yield* Effect.flip(commands.unarchive.run(registry, target({})));
        expect(error.message).toBe("This session is not available on this server.");
        scopeOf.mockReset();
        scopeOf.mockReturnValue({ environmentId: EnvironmentId.make("agt_1") });
      }
      expect(list).toHaveBeenCalledTimes(2);
      expect(update).not.toHaveBeenCalled();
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
          list: () => Promise.resolve(),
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
