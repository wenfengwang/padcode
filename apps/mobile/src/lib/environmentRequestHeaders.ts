import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useMemo } from "react";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentSession, usePreparedConnection } from "../state/session";

export type RequestHeaders = Readonly<Record<string, string>>;

const NO_HEADERS: RequestHeaders = {};

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/**
 * A router connection authenticates every request with its bearer token, including signed asset
 * URLs. Only requests to the environment's own origin carry it.
 */
function bearerToken(connection: Option.Option<PreparedConnection>, url: string): string | null {
  if (Option.isNone(connection)) return null;
  const authorization = connection.value.httpAuthorization;
  return authorization?._tag === "Bearer" && sameOrigin(url, connection.value.httpBaseUrl)
    ? authorization.token
    : null;
}

function headersFor(token: string | null): RequestHeaders {
  return token === null ? NO_HEADERS : { authorization: `Bearer ${token}` };
}

export function environmentRequestHeaders(
  environmentId: EnvironmentId,
  url: string,
): RequestHeaders {
  return headersFor(
    bearerToken(
      appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
      url,
    ),
  );
}

export function useEnvironmentRequestHeaders(
  environmentId: EnvironmentId | null,
  url: string | null,
): RequestHeaders {
  const connection = usePreparedConnection(environmentId);
  const token = url === null ? null : bearerToken(connection, url);
  return useMemo(() => headersFor(token), [token]);
}
