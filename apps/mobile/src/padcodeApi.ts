import { createPadcodeServers } from "@t3tools/client-runtime/padcode-servers";
import type {
  Agent,
  ClientToken,
  ConfigLayers,
  ExecRequest,
  ExecResult,
  TemplateRef,
  TokenScope,
} from "@paddockai/client";
import { agentReports, type AgentListing } from "@t3tools/client-runtime/agents/directory";
import type { ModelProviderHealth } from "@t3tools/client-runtime/agents/models";
import { withReadDeadline } from "@t3tools/client-runtime/read-deadline";
import { parseSettingsCursor, type SettingsAt } from "@t3tools/client-runtime/user-settings";
import type { SessionSearchResult } from "@t3tools/client-runtime/padcode-thread-search";
import {
  createPadcodeShares,
  type PadcodeApiRequest,
} from "@t3tools/client-runtime/padcode-shares";
import type { AgentFileUrlRequest, SignedUrl } from "@t3tools/padcode-api/contract/files";
import type { GitPushRequest } from "@t3tools/padcode-api/contract/git";
import type {
  GitHubMediaUrlRequest,
  PullRequestStatus,
} from "@t3tools/padcode-api/contract/github";
import type { PushDevice, RegisterPushDevice } from "@t3tools/padcode-api/contract/push";
import type {
  QueueMessageEdit,
  QueueMessageInput,
  SessionQueue,
} from "@t3tools/padcode-api/contract/queue";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import {
  SETTINGS_CURSOR_HEADER,
  Settings,
  type SettingsPatch,
  type WorkspacesPatch,
} from "@t3tools/padcode-api/contract/settings";
import { UsagePrices } from "@t3tools/padcode-api/contract/usagePrices";
import {
  VOICE_REVISION_HEADER,
  type VoiceConfig,
  type VoiceConfigInput,
  type VoiceModel,
} from "@t3tools/padcode-api/contract/voice";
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
  retryAt: Schema.optionalKey(Schema.String),
  retryAfterMs: Schema.optionalKey(Schema.Number),
}) {}

export const isPadcodeApiError = Schema.is(PadcodeApiError);

export function toPadcodeApiError(cause: unknown): PadcodeApiError {
  return isPadcodeApiError(cause)
    ? cause
    : new PadcodeApiError({
        status: 0,
        code: "network_error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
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

export function padcodeWebUrl(): string | null {
  return process.env.EXPO_PUBLIC_PADCODE_WEB_URL?.trim().replace(/\/+$/, "") || null;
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

async function respond(path: string, init?: RequestInit, send = fetch): Promise<Response> {
  const token = bearerToken;
  const response = await send(padcodeApiUrl(path), {
    ...init,
    headers: { ...authorizationHeaders(token), ...(init?.headers as Record<string, string>) },
  }).catch((cause: unknown) => {
    throw toPadcodeApiError(cause);
  });
  if (!response.ok) {
    if (response.status === 401) reportPadcodeUnauthorized(token);
    const body = (await response.json().catch(() => null)) as {
      readonly error?: {
        readonly code?: string;
        readonly message?: string;
        readonly retryAt?: string;
        readonly retryAfterMs?: number;
      };
    } | null;
    throw new PadcodeApiError({
      status: response.status,
      code: body?.error?.code ?? "http_error",
      message: body?.error?.message ?? `${path} failed with HTTP ${response.status}`,
      ...(typeof body?.error?.retryAt === "string" ? { retryAt: body.error.retryAt } : {}),
      ...(typeof body?.error?.retryAfterMs === "number"
        ? { retryAfterMs: body.error.retryAfterMs }
        : {}),
    });
  }
  return response;
}

async function readJson<A>(path: string, response: Response): Promise<A> {
  if (response.status === 204) return undefined as A;
  return (await response.json().catch((cause: unknown) => {
    throw new PadcodeApiError({
      status: response.status,
      code: "invalid_response",
      message: `${path} returned a body that is not JSON: ${String(cause)}`,
    });
  })) as A;
}

interface Answer<A> {
  readonly body: A;
  readonly headers: Headers;
}

function exchange<A>(path: string, init?: RequestInit, reads?: boolean): Promise<Answer<A>> {
  return withReadDeadline(
    init,
    async (init) => {
      const response = await respond(path, init);
      return { body: await readJson<A>(path, response), headers: response.headers };
    },
    reads,
  ).catch((cause: unknown) => {
    throw toPadcodeApiError(cause);
  });
}

async function request<A>(path: string, init?: RequestInit): Promise<A> {
  return (await exchange<A>(path, init)).body;
}

export const padcodeShares = createPadcodeShares(request);

/** A Padcode API call with the app's token, for the clients in client-runtime. */
export const padcodeRequest: PadcodeApiRequest = request;
export const padcodeServers = createPadcodeServers(request);

const json = (body: unknown): RequestInit => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** A POST that changes nothing the user keeps, so it is given up and sent again like a GET. */
async function readByPost<A>(path: string, body: unknown): Promise<A> {
  return (await exchange<A>(path, { method: "POST", ...json(body) }, true)).body;
}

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
  return readByPost<ClientToken>("/paddock/token", scope);
}

export async function fetchAgents() {
  return agentReports(await request<AgentListing>("/paddock/agents"));
}

const decodeSettings = Schema.decodeUnknownSync(Settings);

async function requestSettings(init?: RequestInit, path = "/settings"): Promise<SettingsAt> {
  const { body, headers } = await exchange<unknown>(path, init);
  const settings = decodeSettings(body);
  const cursor = parseSettingsCursor(headers.get(SETTINGS_CURSOR_HEADER));
  if (cursor === null) {
    throw new PadcodeApiError({
      status: 200,
      code: "invalid_response",
      message: `${path} answered without its events cursor`,
    });
  }
  return { settings, cursor };
}

export function fetchSettings(): Promise<SettingsAt> {
  return requestSettings();
}

export function patchSettings(patch: SettingsPatch, signal: AbortSignal): Promise<SettingsAt> {
  return requestSettings({ method: "PATCH", ...json(patch), signal });
}

export function patchWorkspaces(patch: WorkspacesPatch, signal: AbortSignal): Promise<SettingsAt> {
  return requestSettings({ method: "PATCH", ...json(patch), signal }, "/settings/workspaces");
}

const decodeUsagePrices = Schema.decodeUnknownSync(UsagePrices);

export async function fetchUsagePrices(models: ReadonlyArray<string>): Promise<UsagePrices> {
  const query = new URLSearchParams(models.map((model) => ["model", model]));
  return decodeUsagePrices(await request<unknown>(`/usage/prices?${query.toString()}`));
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

const queuePath = (sessionId: string) => `/queue/${encodeURIComponent(sessionId)}`;
const queuedMessagePath = (sessionId: string, messageId: string) =>
  `${queuePath(sessionId)}/messages/${encodeURIComponent(messageId)}`;

export async function fetchQueues(): Promise<ReadonlyArray<SessionQueue>> {
  return (await request<{ readonly queues: ReadonlyArray<SessionQueue> }>("/queue")).queues;
}

export function appendQueuedMessage(
  sessionId: string,
  input: QueueMessageInput,
): Promise<{ readonly messageId: string; readonly queue: SessionQueue }> {
  return request(`${queuePath(sessionId)}/messages`, { method: "POST", ...json(input) });
}

export function replaceQueuedMessage(
  sessionId: string,
  messageId: string,
  input: QueueMessageEdit,
): Promise<SessionQueue> {
  return request(queuedMessagePath(sessionId, messageId), { method: "PUT", ...json(input) });
}

export function deleteQueuedMessage(sessionId: string, messageId: string): Promise<SessionQueue> {
  return request(queuedMessagePath(sessionId, messageId), { method: "DELETE" });
}

export function sendQueuedMessageNow(sessionId: string, messageId: string): Promise<SessionQueue> {
  return request(`${queuedMessagePath(sessionId, messageId)}/send`, { method: "POST" });
}

export function resumeQueue(
  sessionId: string,
  options?: { readonly afterSend: true },
): Promise<SessionQueue> {
  return request(`${queuePath(sessionId)}/resume`, {
    method: "POST",
    ...(options === undefined ? {} : json(options)),
  });
}

const queuedAttachmentPath = (sessionId: string, messageId: string, index: number) =>
  `${queuedMessagePath(sessionId, messageId)}/attachments/${String(index)}`;

export function queuedAttachmentUrl(sessionId: string, messageId: string, index: number): string {
  return padcodeApiUrl(queuedAttachmentPath(sessionId, messageId, index));
}

/** A queued attachment's bytes and the type it was queued with. */
export async function fetchQueuedAttachment(
  sessionId: string,
  messageId: string,
  index: number,
): Promise<{ readonly data: Uint8Array; readonly mediaType: string }> {
  const response = await respond(queuedAttachmentPath(sessionId, messageId, index));
  return {
    data: new Uint8Array(await response.arrayBuffer()),
    mediaType: response.headers.get("content-type") ?? "",
  };
}

export function fetchVoiceConfig(signal?: AbortSignal): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config", { signal });
}

export function saveVoiceConfig(
  input: VoiceConfigInput,
  signal?: AbortSignal,
): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config", { method: "PUT", ...json(input), signal });
}

export function deleteVoiceConfig(signal?: AbortSignal): Promise<void> {
  return request<void>("/voice/config", { method: "DELETE", signal });
}

export async function fetchVoiceModels(signal?: AbortSignal): Promise<ReadonlyArray<VoiceModel>> {
  return (
    await request<{ readonly models: ReadonlyArray<VoiceModel> }>("/voice/models", { signal })
  ).models;
}

/** Transcribes 16 kHz mono Float32 PCM with the user's voice config on the Padcode API. */
export async function transcribeVoice(
  pcm: Uint8Array,
  options: SpeechTranscriptionOptions,
  revision: string,
  signal: AbortSignal,
): Promise<string> {
  return (
    await request<{ readonly text: string }>("/voice/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", [VOICE_REVISION_HEADER]: revision },
      body: encodeSpeechPcmRequest(pcm, options),
      signal,
    })
  ).text;
}

/** A URL that reads one agent file without credentials for an hour. */
export function signAgentFileUrl(agentId: string, file: AgentFileUrlRequest): Promise<SignedUrl> {
  return readByPost<SignedUrl>(`/paddock/agents/${encodeURIComponent(agentId)}/files/url`, file);
}

/** A URL that loads GitHub media with the user's GitHub connection. */
export function signGitHubMediaUrl(media: GitHubMediaUrlRequest): Promise<SignedUrl> {
  return readByPost<SignedUrl>("/github/media/url", media);
}

export async function pushInAgent(
  agentId: string,
  input: GitPushRequest,
  signal: AbortSignal,
): Promise<Response> {
  const { fetch: expoFetch } = await import("expo/fetch");
  return respond(
    `/paddock/agents/${encodeURIComponent(agentId)}/git/push`,
    { method: "POST", ...json(input), signal },
    expoFetch as unknown as typeof fetch,
  );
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

export function regenerateSessionTitle(
  sessionId: string,
  signal: AbortSignal,
): Promise<{ readonly title: string }> {
  return request(`/paddock/sessions/${encodeURIComponent(sessionId)}/title`, {
    method: "POST",
    signal,
  });
}

const agentPath = (agentId: string) => `/paddock/agents/${encodeURIComponent(agentId)}`;

export function createAgent(name: string, sandboxProvider: string): Promise<Agent> {
  return request<Agent>("/paddock/agents", { method: "POST", ...json({ name, sandboxProvider }) });
}

export function renameAgent(agentId: string, name: string): Promise<Agent> {
  return request<Agent>(agentPath(agentId), { method: "PATCH", ...json({ name }) });
}

export function updateAgentProjects(
  agentId: string,
  change: { readonly add?: ReadonlyArray<string>; readonly remove?: ReadonlyArray<string> },
): Promise<Agent> {
  return request<Agent>(`${agentPath(agentId)}/projects`, { method: "PATCH", ...json(change) });
}

export function deleteAgent(agentId: string): Promise<void> {
  return request<void>(agentPath(agentId), { method: "DELETE" });
}

export function upgradeAgent(agentId: string): Promise<Agent> {
  return request<Agent>(`${agentPath(agentId)}/upgrade`, { method: "POST" });
}

export async function fetchModelProviders(): Promise<ReadonlyArray<ModelProviderHealth>> {
  return (
    await request<{ readonly data: ReadonlyArray<ModelProviderHealth> }>("/paddock/model-providers")
  ).data;
}

export function fetchAgentConfig(agentId: string): Promise<ConfigLayers> {
  return request<ConfigLayers>(`${agentPath(agentId)}/config`);
}

export function fetchPadcodeTemplate(): Promise<TemplateRef> {
  return request<TemplateRef>("/paddock/template", { method: "POST" });
}
