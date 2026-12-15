import { describe, expect, it } from "vite-plus/test";

import { paddockConnectionBanner } from "./paddockConnectionBanner.ts";

describe("paddockConnectionBanner", () => {
  it("says the device is offline whatever the stream last reported", () => {
    for (const connection of ["connecting", "live", "reconnecting", "error"] as const) {
      expect(paddockConnectionBanner({ connection, online: false })).toBe("disconnected");
    }
  });

  it("follows the session stream while online", () => {
    expect(paddockConnectionBanner({ connection: "reconnecting", online: true })).toBe(
      "reconnecting",
    );
    expect(paddockConnectionBanner({ connection: "error", online: true })).toBe("sync-failed");
    expect(paddockConnectionBanner({ connection: "live", online: true })).toBeNull();
    expect(paddockConnectionBanner({ connection: "connecting", online: true })).toBeNull();
  });

  it("has nothing to say for a deleted session or no open session", () => {
    expect(paddockConnectionBanner({ connection: "deleted", online: false })).toBeNull();
    expect(paddockConnectionBanner({ connection: null, online: false })).toBeNull();
  });
});
