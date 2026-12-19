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

const TOKEN_KEY = "padcode.app-token";
const ME_KEY = "padcode.me";
const ME_RETRY_MS = 5_000;
const KEYCHAIN = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY } as const;

function setAuth(state: PadcodeAuthState): void {
  appAtomRegistry.set(padcodeAuthAtom, state);
}

function readCachedMe(raw: string | null): Me | null {
  if (raw === null) return null;
  try {
    const me = JSON.parse(raw) as Partial<Me>;
    return typeof me.userId === "string" &&
      typeof me.email === "string" &&
      typeof me.projectId === "string" &&
      typeof me.paddockBaseUrl === "string"
      ? (me as Me)
      : null;
  } catch {
    return null;
  }
}

let generation = 0;
let meRetry: ReturnType<typeof setTimeout> | undefined;

async function clearSession(): Promise<void> {
  generation += 1;
  clearTimeout(meRetry);
  setPadcodeBearerToken(null);
  forgetPaddockClient();
  clearUserSettings();
  setAuth({ status: "signedOut" });
  await Promise.all([
    clearKeptAttachmentFiles().catch(() => {}),
    SecureStore.deleteItemAsync(TOKEN_KEY, KEYCHAIN).catch(() => {}),
    SecureStore.deleteItemAsync(ME_KEY, KEYCHAIN).catch(() => {}),
  ]);
}

/** Reads `/me` for the current token; a refused token signs out, other failures retry. */
function refreshMe(current: number): void {
  clearTimeout(meRetry);
  fetchMe().then(
    (me) => {
      if (current !== generation) return;
      setAuth({ status: "signedIn", me });
      void SecureStore.setItemAsync(ME_KEY, JSON.stringify(me), KEYCHAIN).catch(() => {});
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

async function startSession(token: string, cachedMe: Me | null): Promise<void> {
  generation += 1;
  setPadcodeBearerToken(token);
  if (cachedMe !== null) setAuth({ status: "signedIn", me: cachedMe });
  refreshMe(generation);
}

/**
 * Restores the stored app token at launch (signed in at once with the user it was issued for,
 * then confirmed by `/me`) and signs out whenever the API refuses the token.
 */
export function installPadcodeSession() {
  setPadcodeUnauthorizedHandler(() => void clearSession());
  const restoring = generation;
  const restored = Promise.all([
    SecureStore.getItemAsync(TOKEN_KEY, KEYCHAIN),
    SecureStore.getItemAsync(ME_KEY, KEYCHAIN),
  ]).then(
    ([token, me]) => {
      if (generation !== restoring) return;
      if (token === null) setAuth({ status: "signedOut" });
      else void startSession(token, readCachedMe(me));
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
  generation += 1;
  const signingIn = generation;
  clearTimeout(meRetry);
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
  await SecureStore.setItemAsync(ME_KEY, JSON.stringify(me), KEYCHAIN);
  setAuth({ status: "signedIn", me });
  return result;
}

export async function signOutOfPadcode(): Promise<void> {
  await releasePushDevice();
  await logout().catch(() => {});
  await clearSession();
}
