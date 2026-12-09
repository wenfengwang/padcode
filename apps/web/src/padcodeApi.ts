import type {
  Agent,
  ClientToken,
  ConfigLayers,
  ExecRequest,
  ExecResult,
  Model,
  ModelProvider,
  ProviderTest,
  Rules,
  SecretHost,
  SecretInfo,
  TemplateRef,
  TokenScope,
} from "@paddockai/client";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import type { CreateShare, GuestShare, Share } from "@t3tools/padcode-api/contract/shares";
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

export function execInAgent(
  agentId: string,
  exec: ExecRequest,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return request<ExecResult>(`/paddock/agents/${encodeURIComponent(agentId)}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(exec),
    ...(signal ? { signal } : {}),
  });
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

function sendJson<A>(path: string, method: string, body: unknown): Promise<A> {
  return request<A>(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const agentPath = (agentId: string) => `/paddock/agents/${encodeURIComponent(agentId)}`;

export function createAgent(name: string): Promise<Agent> {
  return sendJson<Agent>("/paddock/agents", "POST", { name });
}

export function renameAgent(agentId: string, name: string): Promise<Agent> {
  return sendJson<Agent>(agentPath(agentId), "PATCH", { name });
}

export function deleteAgent(agentId: string): Promise<void> {
  return request<void>(agentPath(agentId), { method: "DELETE" });
}

export function upgradeAgent(agentId: string): Promise<Agent> {
  return request<Agent>(`${agentPath(agentId)}/upgrade`, { method: "POST" });
}

export function fetchPadcodeTemplate(): Promise<TemplateRef> {
  return request<TemplateRef>("/paddock/template", { method: "POST" });
}

export function fetchAgentConfig(agentId: string): Promise<ConfigLayers> {
  return request<ConfigLayers>(`${agentPath(agentId)}/config`);
}

export function updateAgentConfig(
  agentId: string,
  patch: { readonly env?: Record<string, string> | null; readonly rules?: Rules | null },
): Promise<ConfigLayers> {
  return sendJson<ConfigLayers>(`${agentPath(agentId)}/config`, "PATCH", patch);
}

export type McpServerSpec =
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Record<string, string>;
    }
  | { readonly transport: "http"; readonly url: string; readonly headers?: Record<string, string> };

const mcpServerPath = (agentId: string, name: string) =>
  `${agentPath(agentId)}/config/mcp-servers/${encodeURIComponent(name)}`;

export function setAgentMcpServer(
  agentId: string,
  name: string,
  spec: McpServerSpec,
): Promise<ConfigLayers> {
  return sendJson<ConfigLayers>(mcpServerPath(agentId, name), "PUT", spec);
}

export function setAgentMcpServerEnabled(
  agentId: string,
  name: string,
  enabled: boolean,
): Promise<ConfigLayers> {
  return sendJson<ConfigLayers>(`${mcpServerPath(agentId, name)}/enabled`, "PUT", { enabled });
}

export function removeAgentMcpServer(agentId: string, name: string): Promise<ConfigLayers> {
  return request<ConfigLayers>(mcpServerPath(agentId, name), { method: "DELETE" });
}

const secretPath = (agentId: string, name: string) =>
  `${agentPath(agentId)}/secrets/${encodeURIComponent(name)}`;

export async function fetchAgentSecrets(agentId: string): Promise<ReadonlyArray<SecretInfo>> {
  return (
    await request<{ readonly data: ReadonlyArray<SecretInfo> }>(`${agentPath(agentId)}/secrets`)
  ).data;
}

export function setAgentSecret(
  agentId: string,
  name: string,
  input: { readonly value: string; readonly hosts?: ReadonlyArray<SecretHost> },
): Promise<SecretInfo> {
  return sendJson<SecretInfo>(secretPath(agentId, name), "PUT", input);
}

export function deleteAgentSecret(agentId: string, name: string): Promise<void> {
  return request<void>(secretPath(agentId, name), { method: "DELETE" });
}

export type ModelProviderKind = ModelProvider["kind"];

const providerPath = (name: string) => `/paddock/model-providers/${encodeURIComponent(name)}`;

export async function fetchModelProviders(): Promise<ReadonlyArray<ModelProvider>> {
  return (
    await request<{ readonly data: ReadonlyArray<ModelProvider> }>("/paddock/model-providers")
  ).data;
}

export function createModelProvider(input: {
  readonly name: string;
  readonly kind: ModelProviderKind;
  readonly baseUrl?: string;
  readonly apiKey: string;
  readonly models: ReadonlyArray<string>;
  readonly testModel?: string;
}): Promise<ModelProvider> {
  return sendJson<ModelProvider>("/paddock/model-providers", "POST", input);
}

export function updateModelProvider(
  name: string,
  input: {
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly models?: ReadonlyArray<string>;
    readonly testModel?: string;
  },
): Promise<ModelProvider> {
  return sendJson<ModelProvider>(providerPath(name), "PATCH", input);
}

export function deleteModelProvider(name: string): Promise<void> {
  return request<void>(providerPath(name), { method: "DELETE" });
}

export function testModelProvider(name: string, testModel?: string): Promise<ProviderTest> {
  return sendJson<ProviderTest>(
    `${providerPath(name)}/test`,
    "POST",
    testModel === undefined ? {} : { testModel },
  );
}

export async function fetchShares(sessionId: string): Promise<ReadonlyArray<Share>> {
  return (
    await request<{ readonly data: ReadonlyArray<Share> }>(
      `/shares?sessionId=${encodeURIComponent(sessionId)}`,
    )
  ).data;
}

export function createShare(input: CreateShare): Promise<Share> {
  return request<Share>("/shares", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function revokeShare(shareId: string): Promise<void> {
  return request<void>(`/shares/${encodeURIComponent(shareId)}`, { method: "DELETE" });
}

export interface GuestToken {
  readonly token: ClientToken;
  readonly share: GuestShare;
}

export function fetchGuestToken(
  shareId: string,
  guest: { readonly name: string; readonly guestId: string },
): Promise<GuestToken> {
  return request<GuestToken>(`/shares/${encodeURIComponent(shareId)}/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: guest.name, guestId: guest.guestId }),
  });
}
