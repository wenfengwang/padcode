import type { PadcodeAuthState } from "../../state/padcodeAuthState";

export type LaunchScreen = "loading" | "signIn" | "workspace";

const SIGN_IN_ROUTES: ReadonlySet<string> = new Set(["Home", "ConnectionsNew"]);

export function launchScreen(auth: Pick<PadcodeAuthState, "status">): LaunchScreen {
  switch (auth.status) {
    case "loading":
      return "loading";
    case "signedOut":
      return "signIn";
    case "signedIn":
      return "workspace";
  }
}

export function showsSignInWelcome(
  screen: LaunchScreen,
  routeNames: ReadonlyArray<string>,
): boolean {
  return screen === "signIn" && routeNames.every((name) => SIGN_IN_ROUTES.has(name));
}
