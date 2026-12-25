import * as SecureStore from "expo-secure-store";

import { releasePushDevice } from "../features/agent-awareness/pushRegistration";
import { signInWithPaddock, type PaddockSignInResult } from "../features/connection/paddockSignIn";
import { clearKeptAttachmentFiles } from "../lib/attachmentDownload";
import {
  fetchMe,
  logout,
  type Me,
  setPadcodeBearerToken,
  setPadcodeUnauthorizedHandler,
  toPadcodeApiError,
} from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, type PadcodeAuthState } from "./padcodeAuthState";
import { forgetPaddockClient } from "./paddockClient";
import { clearUserSettings } from "./userSettings";
import { clearVoiceConfig } from "./voiceConfig";

const TOKEN_KEY = "padcode.app-token";
const ME_RETRY_MS = 5_000;
const KEYCHAIN = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } as const;

function setAuth(state: PadcodeAuthState): void {
  appAtomRegistry.set(padcodeAuthAtom, state);
}

let generation = 0;
let meRetry: ReturnType<typeof setTimeout> | undefined;

async function clearSession(): Promise<void> {
  generation += 1;
  clearTimeout(meRetry);
  setPadcodeBearerToken(null);
  forgetPaddockClient();
  clearUserSettings();
  clearVoiceConfig();
  setAuth({ status: "signedOut" });
  await Promise.all([
    clearKeptAttachmentFiles().catch(() => {}),
    SecureStore.deleteItemAsync(TOKEN_KEY, KEYCHAIN).catch(() => {}),
  ]);
}

/** Reads `/me` for the current token; a refused token signs out, other failures retry. */
function refreshMe(current: number): void {
  clearTimeout(meRetry);
  fetchMe().then(
    (me) => {
      if (current !== generation) return;
      setAuth({ status: "signedIn", me });
    },
    (cause: unknown) => {
      if (current !== generation) return;
      if (toPadcodeApiError(cause).status === 401) {
        void clearSession();
        return;
      }
      meRetry = setTimeout(() => refreshMe(current), ME_RETRY_MS);
    },
  );
}

/** Only /me can identify the account behind the stored token, including after a failed sign-in. */
export function installPadcodeSession() {
  setPadcodeUnauthorizedHandler(() => void clearSession());
  const restoring = generation;
  const restored = SecureStore.getItemAsync(TOKEN_KEY, KEYCHAIN).then(
    (token) => {
      if (generation !== restoring) return;
      if (token === null) setAuth({ status: "signedOut" });
      else {
        setAuth({ status: "loading" });
        setPadcodeBearerToken(token);
        refreshMe(++generation);
      }
    },
    () => {
      if (generation === restoring) setAuth({ status: "signedOut" });
    },
  );
  return {
    restored,
    dispose() {
      generation += 1;
      clearTimeout(meRetry);
      setPadcodeUnauthorizedHandler(null);
    },
  };
}

/**
 * Signs in with Paddock, then reads `/me` with the new app token; only a confirmed sign-in is
 * stored in the keychain and shown as signed in.
 */
export async function signInToPadcode(): Promise<PaddockSignInResult> {
  const result = await signInWithPaddock();
  if (result._tag !== "SignedIn") return result;
  const replacing = appAtomRegistry.get(padcodeAuthAtom).status === "signedIn";
  const cleared = replacing ? clearSession() : null;
  const signingIn = ++generation;
  clearTimeout(meRetry);
  if (cleared) await cleared;
  if (signingIn !== generation) return result;
  setPadcodeBearerToken(result.appToken);
  let me: Me;
  try {
    me = await fetchMe();
  } catch {
    if (signingIn === generation) setPadcodeBearerToken(null);
    return { _tag: "Failed", reason: "exchange" };
  }
  if (signingIn !== generation) return result;
  await SecureStore.setItemAsync(TOKEN_KEY, result.appToken, KEYCHAIN);
  if (signingIn !== generation) return result;
  setAuth({ status: "signedIn", me });
  return result;
}

export async function signOutOfPadcode(): Promise<void> {
  await releasePushDevice();
  await logout().catch(() => {});
  await clearSession();
}
