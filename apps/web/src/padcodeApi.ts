import { createPadcodeServers } from "@t3tools/client-runtime/padcode-servers";
import type {
  Agent,
  AttachmentInput,
  ClientToken,
  ConfigLayers,
  ExecRequest,
  ExecResult,
  Rules,
  SecretHost,
  SecretInfo,
  TemplateRef,
  TokenScope,
} from "@paddockai/client";
import type { ModelProvider, ProviderTest } from "@paddockai/server";
import { agentReports, type AgentListing } from "@t3tools/client-runtime/agents/directory";
import type { SessionSearchResult } from "@t3tools/client-runtime/padcode-thread-search";
import {
  createPadcodeShares,
  type PadcodeApiRequest,
} from "@t3tools/client-runtime/padcode-shares";
import type { GitPushRequest } from "@t3tools/padcode-api/contract/git";
import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import type { QueuedAttachmentUpload, SessionQueue } from "@t3tools/padcode-api/contract/queue";
import type { ReadState, ReadStateUpdate } from "@t3tools/padcode-api/contract/readState";
import type { AgentFileUrlRequest, SignedUrl } from "@t3tools/padcode-api/contract/files";
import type { GitHubMediaUrlRequest } from "@t3tools/padcode-api/contract/github";
import type { GuestShare } from "@t3tools/padcode-api/contract/shares";
import {
  SETTINGS_CURSOR_HEADER,
  Settings,
  type SettingsPatch,
  type WorkspacesPatch,
} from "@t3tools/padcode-api/contract/settings";
import { UsagePrices } from "@t3tools/padcode-api/contract/usagePrices";
import { withReadDeadline } from "@t3tools/client-runtime/read-deadline";
import { parseSettingsCursor, type SettingsAt } from "@t3tools/client-runtime/user-settings";
import {
  VOICE_REVISION_HEADER,
  type VoiceConfig,
  type VoiceConfigInput,
  type VoiceModel,
} from "@t3tools/padcode-api/contract/voice";
import type { DesktopBridge, SpeechTranscriptionOptions } from "@t3tools/contracts";
import { encodeSpeechPcmRequest } from "@t3tools/shared/speech";
import { padcodeAccountSignal } from "./state/padcodeAuth";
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
  retryAt: Schema.optionalKey(Schema.String),
  retryAfterMs: Schema.optionalKey(Schema.Number),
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

async function send(path: string, init?: RequestInit): Promise<Response> {
  const response = await padcodeRequestHeaders(init)
    .then((headers) => fetch(padcodeApiUrl(path), { ...init, headers, credentials: "include" }))
    .catch((cause: unknown) => {
      throw toPadcodeApiError(cause);
    });
  if (!response.ok) {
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
      const response = await send(path, init);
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

/** A POST that changes nothing the user keeps, so it is given up and sent again like a GET. */
async function readByPost<A>(path: string, body: unknown): Promise<A> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  return (await exchange<A>(path, init, true)).body;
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

export async function signInToDesktop(): Promise<boolean> {
  if (!window.desktopBridge || (await window.desktopBridge.padcodeAuth.signIn()) === null)
    return false;
  authGate = null;
  return true;
}

export async function signInWithPaddock(): Promise<void> {
  const desktopBridge = window.desktopBridge;
  if (!desktopBridge) {
    window.location.assign(padcodeApiUrl("/auth/paddock/start"));
    return;
  }
  if (await signInToDesktop()) window.location.reload();
}

export async function signOutOfWeb(onSignedOut: () => void): Promise<void> {
  try {
    await request<void>("/auth/logout", { method: "POST" });
    onSignedOut();
  } finally {
    window.location.reload();
  }
}

export async function signOutOfDesktop(
  desktopBridge: DesktopBridge,
  onSignedOut: () => void,
): Promise<void> {
  await desktopBridge.padcodeAuth.signOut();
  onSignedOut();
  window.location.reload();
}

export function fetchPaddockToken(scope: TokenScope): Promise<ClientToken> {
  return readByPost<ClientToken>("/paddock/token", scope);
}

export async function fetchAgents() {
  const signal = padcodeAccountSignal();
  if (!signal) throw new Error("No signed-in account");
  return agentReports(await request<AgentListing>("/paddock/agents", { signal }));
}

export function pushInAgent(
  agentId: string,
  input: GitPushRequest,
  signal: AbortSignal,
): Promise<Response> {
  return send(`/paddock/agents/${encodeURIComponent(agentId)}/git/push`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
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

export function searchSessions(query: string, limit: number): Promise<SessionSearchResult> {
  return request<SessionSearchResult>(
    `/search?${new URLSearchParams({ q: query, limit: String(limit) }).toString()}`,
  );
}

const decodeSettings = Schema.decodeUnknownSync(Settings);

/** The user's settings and the `/events` cursor they are current as of. */
export type { SettingsAt };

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
  return requestSettings({
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
    signal,
  });
}

export function patchWorkspaces(patch: WorkspacesPatch, signal: AbortSignal): Promise<SettingsAt> {
  return requestSettings(
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
      signal,
    },
    "/settings/workspaces",
  );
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
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
}

async function encodeAttachments(
  attachments: ReadonlyArray<AttachmentInput>,
): Promise<ReadonlyArray<QueuedAttachmentUpload>> {
  return Promise.all(
    attachments.map(
      ({ name, data, mediaType }) =>
        new Promise<QueuedAttachmentUpload>((resolve, reject) => {
          const blob = data instanceof Blob ? data : new Blob([data.slice()]);
          const reader = new FileReader();
          reader.onerror = () => reject(reader.error);
          reader.onload = () => {
            const dataUrl = String(reader.result);
            resolve({
              name,
              mediaType: mediaType || blob.type || "application/octet-stream",
              data: dataUrl.slice(dataUrl.indexOf(",") + 1),
            });
          };
          reader.readAsDataURL(blob);
        }),
    ),
  );
}

const queuePath = (sessionId: string, rest = "") =>
  `/queue/${encodeURIComponent(sessionId)}${rest}`;

const queueMessagePath = (sessionId: string, messageId: string, rest = "") =>
  queuePath(sessionId, `/messages/${encodeURIComponent(messageId)}${rest}`);

const jsonBody = (body: unknown): RequestInit => ({
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export async function fetchFollowUpQueues(): Promise<ReadonlyArray<SessionQueue>> {
  return (await request<{ readonly queues: ReadonlyArray<SessionQueue> }>("/queue")).queues;
}

export async function queueFollowUp(
  sessionId: string,
  message: {
    readonly text: string;
    readonly files: ReadonlyArray<AttachmentInput>;
    readonly metadata: Record<string, unknown> | undefined;
  },
): Promise<SessionQueue> {
  const signal = padcodeAccountSignal();
  if (!signal) throw new Error("No signed-in account");
  const attachments = await encodeAttachments(message.files);
  signal.throwIfAborted();
  const answer = await request<{ readonly queue: SessionQueue }>(
    queuePath(sessionId, "/messages"),
    {
      method: "POST",
      signal,
      ...jsonBody({
        text: message.text,
        ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
        ...(attachments.length > 0 ? { attachments } : {}),
      }),
    },
  );
  return answer.queue;
}

export async function editFollowUp(
  sessionId: string,
  messageId: string,
  message: {
    readonly text: string;
    readonly metadata: Readonly<Record<string, unknown>>;
    readonly files: ReadonlyArray<AttachmentInput>;
    readonly ifUpdatedAt: string;
  },
): Promise<SessionQueue> {
  const signal = padcodeAccountSignal();
  if (!signal) throw new Error("No signed-in account");
  const attachments = await encodeAttachments(message.files);
  signal.throwIfAborted();
  return request<SessionQueue>(queueMessagePath(sessionId, messageId), {
    method: "PUT",
    signal,
    ...jsonBody({
      text: message.text,
      metadata: message.metadata,
      ifUpdatedAt: message.ifUpdatedAt,
      ...(attachments.length > 0 ? { attachments } : {}),
    }),
  });
}

export function removeFollowUp(sessionId: string, messageId: string): Promise<SessionQueue> {
  return request<SessionQueue>(queueMessagePath(sessionId, messageId), { method: "DELETE" });
}

export function sendFollowUpNow(sessionId: string, messageId: string): Promise<SessionQueue> {
  return request<SessionQueue>(queueMessagePath(sessionId, messageId, "/send"), {
    method: "POST",
  });
}

export function resumeFollowUpQueue(
  sessionId: string,
  options?: { readonly afterSend: true },
): Promise<SessionQueue> {
  return request<SessionQueue>(queuePath(sessionId, "/resume"), {
    method: "POST",
    ...(options === undefined ? {} : jsonBody(options)),
  });
}

/** A queued attachment as a file of the type it was queued with. */
export async function fetchFollowUpAttachment(
  sessionId: string,
  messageId: string,
  attachment: { readonly index: number; readonly name: string },
): Promise<File> {
  const path = queueMessagePath(sessionId, messageId, `/attachments/${attachment.index}`);
  const response = await padcodeRequestHeaders(undefined).then((headers) =>
    fetch(padcodeApiUrl(path), { headers, credentials: "include" }),
  );
  if (!response.ok) {
    throw new PadcodeApiError({
      status: response.status,
      code: "http_error",
      message: `${path} failed with HTTP ${response.status}`,
    });
  }
  const bytes = await response.blob();
  return new File([bytes], attachment.name, { type: bytes.type });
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

export function gitHubConnectUrl(returnTo: string): string {
  return padcodeApiUrl(
    `/github/connect/start?${new URLSearchParams({ return_to: returnTo }).toString()}`,
  );
}

export function fetchVoiceConfig(signal: AbortSignal): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config", { signal });
}

export function saveVoiceConfig(
  input: VoiceConfigInput,
  signal: AbortSignal,
): Promise<VoiceConfig> {
  return request<VoiceConfig>("/voice/config", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
}

export function deleteVoiceConfig(signal: AbortSignal): Promise<void> {
  return request<void>("/voice/config", { method: "DELETE", signal });
}

export async function fetchVoiceModels(): Promise<ReadonlyArray<VoiceModel>> {
  return (await request<{ readonly models: ReadonlyArray<VoiceModel> }>("/voice/models")).models;
}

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
export function signAgentFileUrl(
  agentId: string,
  request: AgentFileUrlRequest,
): Promise<SignedUrl> {
  return readByPost(`/paddock/agents/${encodeURIComponent(agentId)}/files/url`, request);
}

/** A URL that loads GitHub media with the user's GitHub connection. */
export function signGitHubMediaUrl(request: GitHubMediaUrlRequest): Promise<SignedUrl> {
  return readByPost("/github/media/url", request);
}

function sendJson<A>(path: string, method: string, body: unknown): Promise<A> {
  return request<A>(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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
  return sendJson<Agent>("/paddock/agents", "POST", { name, sandboxProvider });
}

export function renameAgent(agentId: string, name: string): Promise<Agent> {
  return sendJson<Agent>(agentPath(agentId), "PATCH", { name });
}

export function updateAgentProjects(
  agentId: string,
  change: { readonly add?: ReadonlyArray<string>; readonly remove?: ReadonlyArray<string> },
): Promise<Agent> {
  return sendJson<Agent>(`${agentPath(agentId)}/projects`, "PATCH", change);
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
      readonly kind: "stdio";
      readonly command: string;
      readonly args?: ReadonlyArray<string>;
      readonly env?: Record<string, string>;
    }
  | { readonly kind: "http"; readonly url: string; readonly headers?: Record<string, string> };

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

export const {
  list: fetchShares,
  create: createShare,
  revoke: revokeShare,
} = createPadcodeShares(request);

/** A Padcode API call with the user's session, for the clients in client-runtime. */
export const padcodeRequest: PadcodeApiRequest = request;
export const padcodeServers = createPadcodeServers(request);

export interface GuestToken {
  readonly token: ClientToken;
  readonly share: GuestShare;
}

export function fetchGuestToken(
  shareId: string,
  guest: { readonly name: string; readonly guestId: string },
): Promise<GuestToken> {
  return readByPost<GuestToken>(`/shares/${encodeURIComponent(shareId)}/token`, {
    name: guest.name,
    guestId: guest.guestId,
  });
}
