import { appAtomRegistry } from "../state/atom-registry";
import { padcodeAuthAtom } from "../state/padcodeAuthState";
import { installComposerDrafts } from "../state/use-composer-drafts";

export function signInComposer(userId = "test") {
  appAtomRegistry.set(padcodeAuthAtom, {
    status: "signedIn",
    me: {
      userId,
      email: `${userId}@example.test`,
      projectId: "shared",
      paddockBaseUrl: "https://example.test",
    },
  });
}

export function installTestComposer() {
  signInComposer();
  return installComposerDrafts();
}
