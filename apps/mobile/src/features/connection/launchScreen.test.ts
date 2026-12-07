import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  projectWorkspaceConnectionState,
  type WorkspaceEnvironment,
} from "../../state/workspaceModel";
import { launchScreen, showsSignInWelcome } from "./launchScreen";

function savedEnvironment(isEnabled: boolean): WorkspaceEnvironment {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    environmentLabel: "corex",
    displayUrl: "https://code.paddockai.dev",
    isRelayManaged: false,
    isEnabled,
    connectionState: "connecting",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

function screenFor(isReady: boolean, environments: ReadonlyArray<WorkspaceEnvironment>) {
  return launchScreen(
    projectWorkspaceConnectionState({ isReady, networkStatus: "online", environments }),
  );
}

describe("launch screen", () => {
  it("waits while the saved connections are still being read", () => {
    expect(screenFor(false, [])).toBe("loading");
    expect(showsSignInWelcome(screenFor(false, []), ["Home"])).toBe(false);
  });

  it("opens Login with Paddock on first launch", () => {
    expect(screenFor(true, [])).toBe("signIn");
    expect(showsSignInWelcome(screenFor(true, []), ["Home"])).toBe(true);
  });

  it("keeps the sign-in under the custom server sheet", () => {
    expect(showsSignInWelcome("signIn", ["Home", "ConnectionsNew"])).toBe(true);
  });

  it("skips onboarding when a connection is saved", () => {
    expect(screenFor(true, [savedEnvironment(true)])).toBe("workspace");
    expect(showsSignInWelcome(screenFor(true, [savedEnvironment(true)]), ["Home"])).toBe(false);
  });

  it("skips onboarding when the only saved connection is switched off", () => {
    expect(screenFor(true, [savedEnvironment(false)])).toBe("workspace");
  });

  it("skips onboarding before the catalog is ready once a connection is known", () => {
    expect(screenFor(false, [savedEnvironment(true)])).toBe("workspace");
  });

  it("leaves other routes opened from a link uncovered", () => {
    expect(showsSignInWelcome("signIn", ["Home", "Thread"])).toBe(false);
    expect(showsSignInWelcome("signIn", ["SettingsEnvironmentNew"])).toBe(false);
  });
});
