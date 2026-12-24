import { describe, expect, it } from "vite-plus/test";

import { paddockConnectionBanner } from "./paddockConnectionBanner.ts";

describe("paddockConnectionBanner", () => {
  it("says the device is offline whatever the stream last reported", () => {
    for (const connection of ["connecting", "live", "reconnecting", "error"] as const) {
      expect(paddockConnectionBanner({ connection, retryInMs: null, online: false })).toBe(
        "disconnected",
      );
    }
  });

  it("distinguishes a cached catch-up from automatic and immediate retries until sync", () => {
    const resumed = { connection: "reconnecting", retryInMs: null, online: true } as const;
    expect(paddockConnectionBanner(resumed)).toBeNull();
    expect(paddockConnectionBanner({ ...resumed, retryInMs: 500 })).toBe("reconnecting");
    expect(paddockConnectionBanner({ ...resumed, retryInMs: 0 })).toBe("reconnecting");
    expect(paddockConnectionBanner({ ...resumed, connection: "error" })).toBe("sync-failed");
    expect(paddockConnectionBanner({ ...resumed, connection: "connecting" })).toBeNull();
    expect(paddockConnectionBanner({ ...resumed, connection: "live" })).toBeNull();
  });

  it("has nothing to say for a deleted session or no open session", () => {
    for (const connection of ["deleted", null] as const) {
      expect(paddockConnectionBanner({ connection, retryInMs: null, online: false })).toBeNull();
    }
  });
});
