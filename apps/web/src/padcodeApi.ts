import type { Agent, ClientToken, Model, TokenScope } from "@paddockai/client";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import type {
  CloudSpeechProvider,
  DesktopBridge,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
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

export const isPadcodeApiError = Schema.is(PadcodeApiError);

export function toPadcodeApiError(cause: unknown): PadcodeApiError {
  return isPadcodeApiError(cause)
    ? cause
    : new PadcodeApiError({ status: 0, code: "network_error", message: String(cause) });
}

export function padcodeApiUrl(path: string): string {
  const base = import.meta.env.VITE_PADCODE_API_URL?.trim().replace(/\/+$/, "");
  if (!base) throw new Error("VITE_PADCODE_API_URL is not set");
  return `${base}${path}`;
}

export async function padcodeRequestHeaders(init: RequestInit | undefined): Promise<Headers> {
  const headers = new Headers(init?.headers);
  const appToken = await window.desktopBridge?.padcodeAuth.getAccessToken();
  if (appToken) headers.set("authorization", `Bearer ${appToken}`);
  return headers;
}

async function request<A>(path: string, init?: RequestInit): Promise<A> {
  const response = await padcodeRequestHeaders(init)
    .then((headers) => fetch(padcodeApiUrl(path), { ...init, headers, credentials: "include" }))
    .catch((cause: unknown) => {
      throw toPadcodeApiError(cause);
    });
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
  if (response.status === 204) return undefined as A;
  return (await response.json().catch((cause: unknown) => {
    throw new PadcodeApiError({
      status: response.status,
      code: "invalid_response",
      message: `${path} returned a body that is not JSON: ${String(cause)}`,
    });
  })) as A;
}

let authGate: Promise<AuthGateState> | null = null;

export function resolveAuthGateState(): Promise<AuthGateState> {
  authGate ??= request<Me>("/me").then(
    (me): AuthGateState => ({ status: "authenticated", me }),
    (error: unknown): AuthGateState => {
      const apiError = toPadcodeApiError(error);
      if (apiError.status === 401) return { status: "requires-auth" };
      authGate = null;
      return { status: "requires-auth", errorMessage: apiError.message };
    },
  );
  return authGate;
}

export async function signInWithPaddock(): Promise<void> {
  const desktopBridge = window.desktopBridge;
  if (!desktopBridge) {
    window.location.assign(padcodeApiUrl("/auth/paddock/start"));
    return;
  }
  if ((await desktopBridge.padcodeAuth.signIn()) !== null) window.location.reload();
}

export async function signOutOfDesktop(desktopBridge: DesktopBridge): Promise<void> {
  await desktopBridge.padcodeAuth.signOut();
  window.location.reload();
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

export function deleteSession(sessionId: string): Promise<void> {
  return request<void>(`/paddock/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}

export interface SessionSearchHit {
  readonly kind: "title" | "user" | "assistant";
  readonly messageId: string | null;
  readonly quality: number;
  readonly snippet: string;
  readonly ranges: ReadonlyArray<readonly [number, number]>;
  readonly at: string;
}

export interface SessionSearchResult {
  readonly sessions: ReadonlyArray<{
    readonly agentId: string;
    readonly sessionId: string;
    readonly title: string | null;
    readonly score: number;
    readonly latestAt: string;
    readonly hitCount: number;
    readonly hits: ReadonlyArray<SessionSearchHit>;
  }>;
  readonly nextCursor: string | null;
}

export function searchSessions(query: string, limit: number): Promise<SessionSearchResult> {
  return request<SessionSearchResult>(
    `/search?${new URLSearchParams({ q: query, limit: String(limit) }).toString()}`,
  );
}

const decodeSettings = Schema.decodeUnknownSync(Settings);

export async function fetchSettings(): Promise<Settings> {
  return decodeSettings(await request<unknown>("/settings"));
}

export async function patchSettings(patch: SettingsPatch): Promise<Settings> {
  return decodeSettings(
    await request<unknown>("/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );
}

export async function fetchReadState(): Promise<ReadonlyArray<ReadState>> {
  return (await request<{ readonly readState: ReadonlyArray<ReadState> }>("/read-state")).readState;
}

export function putReadState(sessionId: string, update: ReadStateUpdate): Promise<ReadState> {
  return request<ReadState>(`/read-state/${encodeURIComponent(sessionId)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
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

export function disconnectGitHub(): Promise<void> {
  return request<void>("/github", { method: "DELETE" });
}

export function gitHubConnectUrl(returnTo: string): string {
  return padcodeApiUrl(
    `/github/connect/start?${new URLSearchParams({ return_to: returnTo }).toString()}`,
  );
}

export type VoiceConfig =
  | {
      readonly configured: false;
      readonly provider: CloudSpeechProvider | null;
      readonly model: string | null;
      readonly maskedKey: null;
    }
  | {
      readonly configured: true;
      readonly provider: CloudSpeechProvider;
      readonly model: string;
      readonly maskedKey: string;
    };

export interface VoiceModel {
  readonly id: string;
  readonly name: string;
}

export function fetchVoiceConfig(): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config");
}

export function saveVoiceConfig(input: {
  readonly provider: CloudSpeechProvider;
  readonly model?: string;
  readonly apiKey?: string;
}): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function deleteVoiceConfig(): Promise<void> {
  return request<void>("/voice/config", { method: "DELETE" });
}

export async function fetchVoiceModels(): Promise<ReadonlyArray<VoiceModel>> {
  return (await request<{ readonly models: ReadonlyArray<VoiceModel> }>("/voice/models")).models;
}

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

export async function fetchModels(harness: string): Promise<ReadonlyArray<Model>> {
  return (
    await request<{ readonly data: ReadonlyArray<Model> }>(
      `/paddock/models?harness=${encodeURIComponent(harness)}`,
    )
  ).data;
}
