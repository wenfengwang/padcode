import type { EnvironmentId } from "@t3tools/contracts";

import { padcodeWebUrl } from "../padcodeApi";
import {
  environmentAppUrl,
  useSavedRemoteConnection,
} from "../state/use-remote-environment-registry";

export function threadLinkAppUrl(environmentId: EnvironmentId): string | null {
  return environmentAppUrl(environmentId) ?? padcodeWebUrl();
}

export function useThreadLinkAppUrl(environmentId: EnvironmentId | null): string | null {
  const savedUrl = useSavedRemoteConnection(environmentId)?.httpBaseUrl;
  return savedUrl ?? (environmentId === null ? null : padcodeWebUrl());
}
