import { revalidateOnMount } from "@t3tools/client-runtime/state/runtime";
import type { DesktopWslState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

const WSL_SEARCH_STALE_TIME_MS = 30_000;

class DesktopWslStateUnavailableError extends Schema.TaggedError<DesktopWslStateUnavailableError>()(
  "DesktopWslStateUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Desktop WSL state is unavailable."));
  }
}

function createDesktopWslStateAtom() {
  const loadDesktopWslState = Effect.fn("loadDesktopWslState")(function* (): Effect.fn.Return<
    DesktopWslState,
    DesktopWslStateUnavailableError
  > {
    return yield* new DesktopWslStateUnavailableError();
  });

  return Atom.make(loadDesktopWslState()).pipe(
    Atom.keepAlive,
    Atom.withLabel("desktop:wsl-state:load"),
  );
}

const desktopWslStateCache = createDesktopWslStateAtom();

export const desktopWslStateAtom = desktopWslStateCache.pipe(
  revalidateOnMount(WSL_SEARCH_STALE_TIME_MS),
);

export const desktopWslAccessStateAtom = desktopWslStateCache.pipe(revalidateOnMount(0));

export function refreshDesktopWslState(): void {
  appAtomRegistry.refresh(desktopWslStateCache);
}

export function rejectDesktopWslChange(): Promise<DesktopWslState> {
  return Promise.reject(new DesktopWslStateUnavailableError());
}
