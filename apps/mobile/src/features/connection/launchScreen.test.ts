import { describe, expect, it } from "vite-plus/test";

import { launchScreen, showsSignInWelcome } from "./launchScreen";

describe("launch screen", () => {
  it("waits while the stored session is still being read", () => {
    expect(launchScreen({ status: "loading" })).toBe("loading");
    expect(showsSignInWelcome("loading", ["Home"])).toBe(false);
  });

  it("opens Login with Paddock while signed out", () => {
    expect(launchScreen({ status: "signedOut" })).toBe("signIn");
    expect(showsSignInWelcome("signIn", ["Home"])).toBe(true);
  });

  it("keeps the sign-in under the custom server sheet", () => {
    expect(showsSignInWelcome("signIn", ["Home", "ConnectionsNew"])).toBe(true);
  });

  it("opens the workspace once signed in", () => {
    expect(launchScreen({ status: "signedIn" })).toBe("workspace");
    expect(showsSignInWelcome("workspace", ["Home"])).toBe(false);
  });

  it("leaves other routes opened from a link uncovered", () => {
    expect(showsSignInWelcome("signIn", ["Home", "Thread"])).toBe(false);
    expect(showsSignInWelcome("signIn", ["SettingsEnvironmentNew"])).toBe(false);
  });
});
