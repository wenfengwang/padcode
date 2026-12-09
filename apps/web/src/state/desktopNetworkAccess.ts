import type { AdvertisedEndpoint, DesktopServerExposureState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

const DESKTOP_NETWORK_ACCESS_STALE_TIME_MS = 30_000;

export interface DesktopNetworkAccessSnapshot {
  readonly advertisedEndpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly serverExposureState: DesktopServerExposureState;
}

class DesktopNetworkAccessUnavailableError extends Schema.TaggedError<DesktopNetworkAccessUnavailableError>()(
  "DesktopNetworkAccessUnavailableError",
  {},
) {
  override get message(): string {
    return m(msg("Desktop network access is unavailable."));
  }
}

function createDesktopNetworkAccessStateAtom() {
  const loadDesktopNetworkAccess = Effect.fn("loadDesktopNetworkAccess")(
    function* (): Effect.fn.Return<
      DesktopNetworkAccessSnapshot,
      DesktopNetworkAccessUnavailableError
    > {
      return yield* new DesktopNetworkAccessUnavailableError();
    },
  );

  return Atom.make(loadDesktopNetworkAccess()).pipe(
    // Retain the snapshot, but let the SWR wrapper revalidate when Settings remounts.
    Atom.keepAlive,
    Atom.swr({
      staleTime: DESKTOP_NETWORK_ACCESS_STALE_TIME_MS,
      revalidateOnMount: true,
    }),
    Atom.withLabel("desktop:network-access"),
  );
}

export const desktopNetworkAccessStateAtom = createDesktopNetworkAccessStateAtom();

export function rejectDesktopNetworkAccessChange(): Promise<DesktopServerExposureState> {
  return Promise.reject(new DesktopNetworkAccessUnavailableError());
}

export function refreshDesktopNetworkAccessState(): void {
  appAtomRegistry.refresh(desktopNetworkAccessStateAtom);
}
