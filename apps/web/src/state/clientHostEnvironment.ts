import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { isLoopbackHostname } from "../lib/loopbackHostname";

export function isClientHostEnvironment(
  environmentId: EnvironmentId,
  hostEnvironmentId: string | null,
  target: ConnectionTarget | null,
  isDesktopRenderer: boolean,
): boolean {
  if (isDesktopRenderer && environmentId === hostEnvironmentId) return true;
  if (target?._tag !== "PrimaryConnectionTarget") return false;
  if (isDesktopRenderer) return true;
  try {
    return isLoopbackHostname(new URL(target.httpBaseUrl).hostname);
  } catch {
    return false;
  }
}
