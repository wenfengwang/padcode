import type { Agent, ClientToken, TokenScope } from "@paddockai/client";
import * as Schema from "effect/Schema";

export interface Me {
  readonly userId: string;
  readonly email: string;
  readonly projectId: string;
  readonly paddockBaseUrl: string;
}

export type AuthGateState =
  | { readonly status: "authenticated"; readonly me: Me }
  | { readonly status: "requires-auth"; readonly errorMessage?: string };

export class PadcodeApiError extends Schema.TaggedError<PadcodeApiError>()("PadcodeApiError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

const isPadcodeApiError = Schema.is(PadcodeApiError);

const apiBaseUrl = (import.meta.env.VITE_PADCODE_API_URL ?? "").replace(/\/+$/, "");

export function padcodeApiUrl(path: string): string {
  return `${apiBaseUrl}${path}`;
}

async function request<A>(path: string, init?: RequestInit): Promise<A> {
  const response = await fetch(padcodeApiUrl(path), { ...init, credentials: "include" }).catch(
    (cause: unknown) => {
      throw new PadcodeApiError({ status: 0, code: "network_error", message: String(cause) });
    },
  );
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      readonly error?: { readonly code?: string; readonly message?: string };
    } | null;
    throw new PadcodeApiError({
      status: response.status,
      code: body?.error?.code ?? "http_error",
      message: body?.error?.message ?? `${path} failed with HTTP ${response.status}`,
    });
  }
  return (await response.json()) as A;
}

let authGate: Promise<AuthGateState> | null = null;

export function resolveAuthGateState(): Promise<AuthGateState> {
  authGate ??= request<Me>("/me").then(
    (me): AuthGateState => ({ status: "authenticated", me }),
    (error: unknown): AuthGateState =>
      isPadcodeApiError(error) && error.status === 401
        ? { status: "requires-auth" }
        : {
            status: "requires-auth",
            errorMessage: error instanceof Error ? error.message : String(error),
          },
  );
  return authGate;
}

export function fetchPaddockToken(scope: TokenScope): Promise<ClientToken> {
  return request<ClientToken>("/paddock/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(scope),
  });
}

export async function fetchAgents(): Promise<ReadonlyArray<Agent>> {
  return (await request<{ readonly data: ReadonlyArray<Agent> }>("/paddock/agents")).data;
}
