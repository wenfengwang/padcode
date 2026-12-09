import type {
  Agent,
  ClientToken,
  ExecRequest,
  ExecResult,
  Model,
  TokenScope,
} from "@paddockai/client";
import type { SessionSearchResult } from "@t3tools/client-runtime/padcode-thread-search";
import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import type { PushDevice, RegisterPushDevice } from "@t3tools/padcode-api/contract/push";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import type { SpeechTranscriptionOptions } from "@t3tools/contracts";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";

export interface Me {
  readonly userId: string;
  readonly email: string;
  readonly projectId: string;
  readonly paddockBaseUrl: string;
}

export class PadcodeApiError extends Schema.TaggedError<PadcodeApiError>()("PadcodeApiError", {
  status: Schema.Number,
  code: Schema.String,
  message: Schema.String,
}) {}

export const isPadcodeApiError = Schema.is(PadcodeApiError);

export function toPadcodeApiError(cause: unknown): PadcodeApiError {
  return isPadcodeApiError(cause)
    ? cause
    : new PadcodeApiError({ status: 0, code: "network_error", message: String(cause) });
}

/** The Padcode API base URL the build was made for (`EXPO_PUBLIC_PADCODE_API_URL`). */
export function padcodeApiBaseUrl(): string {
  const base = process.env.EXPO_PUBLIC_PADCODE_API_URL?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("EXPO_PUBLIC_PADCODE_API_URL is not set");
  return base;
}

export function padcodeApiUrl(path: string): string {
  return `${padcodeApiBaseUrl()}${path}`;
}

let bearerToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

/** The app token every API call carries; null while signed out. */
export function setPadcodeBearerToken(token: string | null): void {
  bearerToken = token;
}

/** Called when the API rejects the app token (expired or revoked). */
export function setPadcodeUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

export function padcodeBearerToken(): string | null {
  return bearerToken;
}

export function authorizationHeaders(token: string | null): Record<string, string> {
  return token === null ? {} : { authorization: `Bearer ${token}` };
}

/** Reports a 401 for the current token to the sign-out handler. */
export function reportPadcodeUnauthorized(token: string | null): void {
  if (token !== null && token === bearerToken) onUnauthorized?.();
}

async function request<A>(path: string, init?: RequestInit): Promise<A> {
  const token = bearerToken;
  const response = await fetch(padcodeApiUrl(path), {
    ...init,
    headers: { ...authorizationHeaders(token), ...(init?.headers as Record<string, string>) },
  }).catch((cause: unknown) => {
    throw toPadcodeApiError(cause);
  });
  if (!response.ok) {
    if (response.status === 401) reportPadcodeUnauthorized(token);
    const body = (await response.json().catch(() => null)) as {
      readonly error?: { readonly code?: string; readonly message?: string };
    } | null;
    throw new PadcodeApiError({
      status: response.status,
      code: body?.error?.code ?? "http_error",
      message: body?.error?.message ?? `${path} failed with HTTP ${response.status}`,
    });
  }
  if (response.status === 204) return undefined as A;
  return (await response.json().catch((cause: unknown) => {
    throw new PadcodeApiError({
      status: response.status,
      code: "invalid_response",
      message: `${path} returned a body that is not JSON: ${String(cause)}`,
    });
  })) as A;
}

const json = (body: unknown): RequestInit => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** Exchanges the one-time code from `/auth/app/callback` for an app token (PKCE). */
export async function exchangeAppToken(code: string, codeVerifier: string): Promise<string> {
  const body = await request<{ readonly access_token?: unknown }>("/auth/app-token", {
    method: "POST",
    ...json({ code, code_verifier: codeVerifier }),
  });
  if (typeof body.access_token !== "string" || body.access_token === "") {
    throw new PadcodeApiError({
      status: 200,
      code: "invalid_response",
      message: "/auth/app-token returned no access token",
    });
  }
  return body.access_token;
}

export function fetchMe(): Promise<Me> {
  return request<Me>("/me");
}

export function logout(): Promise<void> {
  return request<void>("/auth/logout", { method: "POST" });
}

export function fetchPaddockToken(scope: TokenScope): Promise<ClientToken> {
  return request<ClientToken>("/paddock/token", { method: "POST", ...json(scope) });
}

export async function fetchAgents(): Promise<ReadonlyArray<Agent>> {
  return (await request<{ readonly data: ReadonlyArray<Agent> }>("/paddock/agents")).data;
}

export function deleteSession(sessionId: string): Promise<void> {
  return request<void>(`/paddock/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}

const decodeSettings = Schema.decodeUnknownSync(Settings);

export async function fetchSettings(): Promise<Settings> {
  return decodeSettings(await request<unknown>("/settings"));
}

export async function patchSettings(patch: SettingsPatch): Promise<Settings> {
  return decodeSettings(await request<unknown>("/settings", { method: "PATCH", ...json(patch) }));
}

export async function fetchReadState(): Promise<ReadonlyArray<ReadState>> {
  return (await request<{ readonly readState: ReadonlyArray<ReadState> }>("/read-state")).readState;
}

export function putReadState(sessionId: string, update: ReadStateUpdate): Promise<ReadState> {
  return request<ReadState>(`/read-state/${encodeURIComponent(sessionId)}`, {
    method: "PUT",
    ...json(update),
  });
}

export async function fetchModels(harness: string): Promise<ReadonlyArray<Model>> {
  return (
    await request<{ readonly data: ReadonlyArray<Model> }>(
      `/paddock/models?harness=${encodeURIComponent(harness)}`,
    )
  ).data;
}

/** Transcribes 16 kHz mono Float32 PCM with the user's voice config on the Padcode API. */
export async function transcribeVoice(
  pcm: Uint8Array,
  options: SpeechTranscriptionOptions,
  signal: AbortSignal,
): Promise<string> {
  return (
    await request<{ readonly text: string }>("/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: encodeSpeechPcmRequest(pcm, options),
      signal,
    })
  ).text;
}

export function execInAgent(
  agentId: string,
  exec: ExecRequest,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return request<ExecResult>(`/paddock/agents/${encodeURIComponent(agentId)}/exec`, {
    method: "POST",
    ...json(exec),
    ...(signal ? { signal } : {}),
  });
}

export function registerPushDevice(device: RegisterPushDevice): Promise<PushDevice> {
  return request<PushDevice>("/push/devices", { method: "POST", ...json(device) });
}

export function unregisterPushDevice(deviceId: string): Promise<void> {
  return request<void>(`/push/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
}

export interface GitHubStatus {
  readonly enabled: boolean;
  readonly connected: boolean;
  readonly login: string | null;
  readonly needsReconnect: boolean;
}

export function fetchGitHubStatus(): Promise<GitHubStatus> {
  return request<GitHubStatus>("/github");
}

export async function fetchPullRequestStatuses(): Promise<ReadonlyArray<PullRequestStatus>> {
  return (await request<{ readonly data: ReadonlyArray<PullRequestStatus> }>("/github/pr-status"))
    .data;
}

export function disconnectGitHub(): Promise<void> {
  return request<void>("/github", { method: "DELETE" });
}

/** Starts the app's GitHub connection (PKCE): the GitHub URL to open in an auth session. */
export async function startGitHubAppConnect(appChallenge: string): Promise<string> {
  return (
    await request<{ readonly url: string }>("/github/connect/app", {
      method: "POST",
      ...json({ appChallenge }),
    })
  ).url;
}

export function finishGitHubAppConnect(code: string, codeVerifier: string): Promise<GitHubStatus> {
  return request<GitHubStatus>("/github/connect/finish", {
    method: "POST",
    ...json({ code, codeVerifier }),
  });
}

export function searchSessions(query: string, limit: number): Promise<SessionSearchResult> {
  return request<SessionSearchResult>(
    `/search?${new URLSearchParams({ q: query, limit: String(limit) }).toString()}`,
  );
}

const agentPath = (agentId: string) => `/paddock/agents/${encodeURIComponent(agentId)}`;

export function createAgent(name: string): Promise<Agent> {
  return request<Agent>("/paddock/agents", { method: "POST", ...json({ name }) });
}

export function renameAgent(agentId: string, name: string): Promise<Agent> {
  return request<Agent>(agentPath(agentId), { method: "PATCH", ...json({ name }) });
}

export function deleteAgent(agentId: string): Promise<void> {
  return request<void>(agentPath(agentId), { method: "DELETE" });
}
