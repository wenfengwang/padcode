import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  toPadcodeApiError,
  createAgent,
  deleteVoiceConfig,
  fetchQueuedAttachment,
  fetchVoiceConfig,
  fetchVoiceModels,
  padcodeWebUrl,
  saveVoiceConfig,
  setPadcodeBearerToken,
} from "./padcodeApi";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.padcode.test/");
  vi.stubGlobal("fetch", fetchMock);
  setPadcodeBearerToken("app-token");
});

afterEach(() => {
  setPadcodeBearerToken(null);
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const lastRequest = () => {
  const [url, init] = fetchMock.mock.lastCall!;
  return { url, method: init?.method ?? "GET", headers: init?.headers, body: init?.body };
};

it("words a failure that never reached the API by its own message", () => {
  expect(toPadcodeApiError(new Error("Could not read 'shot.png'."))).toMatchObject({
    status: 0,
    code: "network_error",
    message: "Could not read 'shot.png'.",
  });
});

it("reads a queued attachment with the type the server stored for it", async () => {
  fetchMock.mockResolvedValueOnce(
    new Response(new Uint8Array([1, 2]), {
      headers: { "content-type": "application/octet-stream" },
    }),
  );

  await expect(fetchQueuedAttachment("ses_1", "msg_1", 0)).resolves.toEqual({
    data: new Uint8Array([1, 2]),
    mediaType: "application/octet-stream",
  });
});

it("reads the voice config from /voice/config", async () => {
  const config = {
    configured: true,
    provider: "openai",
    model: "gpt-transcribe",
    maskedKey: "••••abcd",
    revision: "revision-1",
  } as const;
  fetchMock.mockResolvedValueOnce(Response.json(config));

  const { signal } = new AbortController();
  await expect(fetchVoiceConfig(signal)).resolves.toEqual(config);
  expect(fetchMock.mock.lastCall![1]?.signal).toBe(signal);
  expect(lastRequest()).toMatchObject({
    url: "https://api.padcode.test/voice/config",
    method: "GET",
    headers: { authorization: "Bearer app-token" },
  });
});

it("saves the voice config with a PUT to /voice/config", async () => {
  const saved = {
    configured: true,
    provider: "openrouter",
    model: "openai/whisper-1",
    maskedKey: "••••wxyz",
    revision: "revision-2",
  } as const;
  fetchMock.mockResolvedValueOnce(Response.json(saved));

  const { signal } = new AbortController();
  await expect(
    saveVoiceConfig(
      { provider: "openrouter", model: "openai/whisper-1", apiKey: "sk-or-key" },
      signal,
    ),
  ).resolves.toEqual(saved);
  expect(fetchMock.mock.lastCall![1]?.signal).toBe(signal);
  const request = lastRequest();
  expect(request).toMatchObject({
    url: "https://api.padcode.test/voice/config",
    method: "PUT",
    headers: { authorization: "Bearer app-token", "content-type": "application/json" },
  });
  expect(JSON.parse(String(request.body))).toEqual({
    provider: "openrouter",
    model: "openai/whisper-1",
    apiKey: "sk-or-key",
  });
});

it("clears the voice config with a DELETE to /voice/config", async () => {
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

  const { signal } = new AbortController();
  await expect(deleteVoiceConfig(signal)).resolves.toBeUndefined();
  expect(fetchMock.mock.lastCall![1]?.signal).toBe(signal);
  expect(lastRequest()).toMatchObject({
    url: "https://api.padcode.test/voice/config",
    method: "DELETE",
  });
});

it("lists the OpenRouter transcription models from /voice/models", async () => {
  const models = [{ id: "openai/whisper-1", name: "Whisper" }];
  fetchMock.mockResolvedValueOnce(Response.json({ models }));

  await expect(fetchVoiceModels()).resolves.toEqual(models);
  expect(lastRequest()).toMatchObject({
    url: "https://api.padcode.test/voice/models",
    method: "GET",
  });
});

it("surfaces the API's error when the voice config is rejected", async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json(
      { error: { code: "invalid_voice_config", message: "The API key is not valid" } },
      { status: 400 },
    ),
  );

  await expect(saveVoiceConfig({ provider: "openai", apiKey: "bad key" })).rejects.toMatchObject({
    status: 400,
    code: "invalid_voice_config",
    message: "The API key is not valid",
  });
});

it("creates an agent on the chosen sandbox provider with a POST to /paddock/agents", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ id: "agt_1" }));

  await expect(createAgent("Build box", "sbp_01")).resolves.toEqual({ id: "agt_1" });
  const request = lastRequest();
  expect(request).toMatchObject({
    url: "https://api.padcode.test/paddock/agents",
    method: "POST",
    headers: { authorization: "Bearer app-token", "content-type": "application/json" },
  });
  expect(JSON.parse(String(request.body))).toEqual({
    name: "Build box",
    sandboxProvider: "sbp_01",
  });
});

it("links threads to the web app the build names", () => {
  vi.stubEnv("EXPO_PUBLIC_PADCODE_WEB_URL", " https://ade.paddockai.dev/ ");
  const appUrl = padcodeWebUrl();
  expect(appUrl).toBe("https://ade.paddockai.dev");
  expect(
    hostedThreadLink(
      { environmentId: EnvironmentId.make("agt_01"), threadId: ThreadId.make("ses_01") },
      appUrl!,
    ),
  ).toBe("https://ade.paddockai.dev/threads/agt_01/ses_01");
});

it("has no web app in a build without one", () => {
  vi.stubEnv("EXPO_PUBLIC_PADCODE_WEB_URL", "");
  expect(padcodeWebUrl()).toBeNull();
});
