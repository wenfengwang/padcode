import { describe, expect, it } from "vite-plus/test";

import { resolveComposerFollowUp } from "./followUpBehavior";

describe("resolveComposerFollowUp", () => {
  it("sends straight away when nothing runs and nothing is queued", () => {
    for (const defaultBehavior of ["queue", "steer"] as const) {
      for (const followUp of [undefined, "queue", "steer"] as const) {
        expect(
          resolveComposerFollowUp({ followUp, defaultBehavior, running: false, queued: 0 }),
        ).toBe("steer");
      }
    }
  });

  it("uses the follow-up setting while a turn runs", () => {
    expect(
      resolveComposerFollowUp({
        followUp: undefined,
        defaultBehavior: "queue",
        running: true,
        queued: 0,
      }),
    ).toBe("queue");
    expect(
      resolveComposerFollowUp({
        followUp: undefined,
        defaultBehavior: "steer",
        running: true,
        queued: 0,
      }),
    ).toBe("steer");
  });

  it("queues behind messages waiting in the queue when no turn runs", () => {
    expect(
      resolveComposerFollowUp({
        followUp: undefined,
        defaultBehavior: "queue",
        running: false,
        queued: 2,
      }),
    ).toBe("queue");
    expect(
      resolveComposerFollowUp({
        followUp: undefined,
        defaultBehavior: "steer",
        running: false,
        queued: 2,
      }),
    ).toBe("queue");
  });

  it("inverts the setting when the send menu picks the other action", () => {
    expect(
      resolveComposerFollowUp({
        followUp: "steer",
        defaultBehavior: "queue",
        running: true,
        queued: 0,
      }),
    ).toBe("steer");
    expect(
      resolveComposerFollowUp({
        followUp: "queue",
        defaultBehavior: "steer",
        running: true,
        queued: 1,
      }),
    ).toBe("queue");
  });

  it("keeps the setting when the send menu picks the action it already names", () => {
    expect(
      resolveComposerFollowUp({
        followUp: "queue",
        defaultBehavior: "queue",
        running: true,
        queued: 0,
      }),
    ).toBe("queue");
    expect(
      resolveComposerFollowUp({
        followUp: "steer",
        defaultBehavior: "steer",
        running: true,
        queued: 0,
      }),
    ).toBe("steer");
  });
});
