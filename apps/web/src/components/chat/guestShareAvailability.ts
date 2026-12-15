import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCapabilityAtom } from "~/state/environmentCapabilities";

/** Whether this environment offers "Share with guest": an agent of the user's that shares. */
export const canShareWithGuestAtom = (environmentId: EnvironmentId) =>
  environmentCapabilityAtom(environmentId, "guestSharing");
