import type { EnvironmentId } from "@t3tools/contracts";

import { useEnvironmentCapability } from "../../state/environmentCapabilities";

/** Whether this environment offers "Share with guest": an agent of the user's that shares. */
export function useCanShareWithGuest(environmentId: EnvironmentId | null): boolean {
  return useEnvironmentCapability(environmentId, "guestSharing");
}
