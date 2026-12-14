import { describe, expect, it } from "vite-plus/test";

import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";

describe("resolveUserMessageIntentBadge", () => {
  it("marks a message a stop cancelled before it was sent", () => {
    expect(resolveUserMessageIntentBadge("queued_turn", "cancelled")).toEqual({
      label: "Cancelled",
      accessibilityLabel: "Cancelled",
      steer: false,
    });
  });

  it("labels steers and leaves sent messages plain", () => {
    expect(resolveUserMessageIntentBadge("steer", "pending")).toMatchObject({
      label: "Steer · waiting to be read",
      steer: true,
    });
    expect(resolveUserMessageIntentBadge("steer", "completed")).toMatchObject({
      label: "Steer",
      steer: true,
    });
    expect(resolveUserMessageIntentBadge("turn_start", "completed")).toBeNull();
    expect(resolveUserMessageIntentBadge("queued_turn", "completed")).toBeNull();
  });
});
