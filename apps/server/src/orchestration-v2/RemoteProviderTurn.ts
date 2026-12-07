import type { OrchestrationV2CreationSource, ProviderSessionId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";

export const showsRemoteProviderTurn = (
  sessions: Pick<ProviderSessionManagerV2Shape, "get">,
  providerSessionId: ProviderSessionId | null | undefined,
  message: {
    readonly createdBy: string;
    readonly creationSource?: OrchestrationV2CreationSource | undefined;
  },
): Effect.Effect<boolean> =>
  message.createdBy !== "agent" ||
  message.creationSource !== "provider" ||
  providerSessionId === null ||
  providerSessionId === undefined
    ? Effect.succeed(false)
    : sessions.get(providerSessionId).pipe(
        Effect.map(Option.exists((runtime) => runtime.runsProviderStartedTurnsRemotely === true)),
        Effect.orElseSucceed(() => false),
      );
