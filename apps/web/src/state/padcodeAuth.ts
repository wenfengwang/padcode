import { Atom } from "effect/reactivity";

import type { AuthGateState } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";

const account = Atom.make<{ userId: string; lifetime: AbortController } | null>(null).pipe(
  Atom.keepAlive,
);
export const padcodeUserIdAtom = Atom.map(account, (current) => current?.userId ?? null);

export function padcodeAccountSignal() {
  return appAtomRegistry.get(account)?.lifetime.signal;
}

// The marker only invalidates other windows. Only this window's /me can open user data.
const ACCOUNT_CHANGE = "padcode:account-change";
let invalidated = false;

function invalidateAccount() {
  if (invalidated) return;
  activatePadcodeAccount(null);
  invalidated = true;
  window.location.reload();
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === ACCOUNT_CHANGE && appAtomRegistry.get(account) !== null) invalidateAccount();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && appAtomRegistry.get(account) !== null) invalidateAccount();
  });
}

export function activatePadcodeAccount(auth: AuthGateState | null): void {
  if (invalidated) return;
  const next = auth?.status === "authenticated" ? auth.me.userId : null;
  const previous = appAtomRegistry.get(account);
  if ((previous?.userId ?? null) === next) return;
  appAtomRegistry.set(
    account,
    next === null ? null : { userId: next, lifetime: new AbortController() },
  );
  previous?.lifetime.abort();
  if (!auth) return;
  try {
    if (next === null) localStorage.removeItem(ACCOUNT_CHANGE);
    else localStorage.setItem(ACCOUNT_CHANGE, next);
  } catch {}
}
