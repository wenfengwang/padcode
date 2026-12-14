import { describe, expect, it } from "vite-plus/test";

import { paddockThreadSyncPhase } from "./threadSync";

describe("paddockThreadSyncPhase", () => {
  it("shows the session watch state as the thread sync line", () => {
    expect(paddockThreadSyncPhase(null)).toBeNull();
    expect(paddockThreadSyncPhase("live")).toBeNull();
    expect(paddockThreadSyncPhase("deleted")).toBeNull();
    expect(paddockThreadSyncPhase("connecting")).toBe("loading");
    expect(paddockThreadSyncPhase("reconnecting")).toBe("syncing");
    expect(paddockThreadSyncPhase("error")).toBe("failed");
  });
});
