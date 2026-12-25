import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { startVoiceConfigSync } from "../../speech/voiceConfig";
import "~/index.css";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useConnectionEnvironments: () => ({
    environments: [
      {
        environmentId: "voice-host",
        label: "Laptop",
        connection: { phase: "available" },
        serverConfig: null,
      },
    ],
  }),
}));

const API = "https://api.padcode.test";
const NOT_CONFIGURED: VoiceConfig = {
  configured: false,
  provider: null,
  model: null,
  maskedKey: null,
};
const FIXED_MODELS = { openai: "gpt-transcribe", xai: "grok-voice-transcribe-2.0" } as const;

type Write = { readonly method: string; readonly body?: unknown };

async function withVoicePanel(
  initial: VoiceConfig,
  body: (input: {
    readonly screen: Awaited<ReturnType<typeof render>>;
    readonly writes: Write[];
    readonly failNextWrite: () => void;
  }) => Promise<void>,
) {
  vi.stubEnv("VITE_PADCODE_API_URL", API);
  using cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllEnvs());
  let config = initial;
  let failNext = false;
  const writes: Write[] = [];
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== API) return fetch(input, init);
    expect(init?.credentials).toBe("include");
    if (url.pathname === "/voice/models")
      return Response.json({
        models: [
          { id: "acme/transcribe-1", name: "Acme: Transcribe 1" },
          { id: "other/listen-2", name: "Other: Listen 2" },
        ],
      });
    if (url.pathname !== "/voice/config") return new Response(null, { status: 404 });
    if (request.method === "GET") return Response.json(config);
    if (failNext) {
      failNext = false;
      return Response.json({ error: { code: "internal", message: "nope" } }, { status: 500 });
    }
    if (request.method === "DELETE") {
      writes.push({ method: "DELETE" });
      config = NOT_CONFIGURED;
      return new Response(null, { status: 204 });
    }
    const payload = (await request.json()) as {
      provider: "openai" | "xai" | "openrouter";
      model?: string;
      apiKey?: string;
    };
    writes.push({ method: request.method, body: payload });
    const key = payload.apiKey ?? "kept-key-1234";
    config = {
      configured: true,
      provider: payload.provider,
      model: payload.provider === "openrouter" ? payload.model! : FIXED_MODELS[payload.provider],
      maskedKey: `••••${key.slice(-4)}`,
      revision: `saved-${writes.length}`,
    };
    return Response.json(config);
  });
  cleanup.defer(startVoiceConfigSync("test"));
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <VoiceSettingsPanel />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>,
  );
  await body({ screen, writes, failNextWrite: () => (failNext = true) });
}

it("cancelling a provider's setup writes nothing", async () => {
  await withVoicePanel(NOT_CONFIGURED, async ({ screen, writes }) => {
    const destination = screen.getByRole("combobox", { name: "Transcribe with" });
    await expect.element(destination).toHaveTextContent("Not set");
    await destination.click();
    await expect
      .element(page.getByRole("option", { name: "Laptop" }))
      .toHaveAttribute("aria-disabled", "true");
    await page.getByRole("option", { name: "OpenAI via Padcode" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(destination).toHaveTextContent("Not set");
    expect(writes).toEqual([]);
  });
});

it("enables the chosen provider only after the server saves its key", async () => {
  await withVoicePanel(NOT_CONFIGURED, async ({ screen, writes, failNextWrite }) => {
    const destination = screen.getByRole("combobox", { name: "Transcribe with" });
    await destination.click();
    await page.getByRole("option", { name: "OpenAI via Padcode" }).click();
    const dialog = page.getByRole("dialog");
    const save = dialog.getByRole("button", { name: "Save and enable" });
    await expect.element(save).toBeDisabled();
    await dialog.getByLabelText("OpenAI API key", { exact: true }).fill("https://not-a-key");
    await expect.element(save).toBeDisabled();
    failNextWrite();
    await dialog.getByLabelText("OpenAI API key", { exact: true }).fill("sk-test-abcd");
    await userEvent.keyboard("{Enter}");
    await expect.element(dialog.getByRole("alert")).toBeVisible();
    await save.click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(destination).toHaveTextContent("OpenAI via Padcode");
    expect(writes).toEqual([
      { method: "PUT", body: { provider: "openai", apiKey: "sk-test-abcd" } },
    ]);
  });
});

it("shows the masked saved key and replaces it without exposing the old one", async () => {
  await withVoicePanel(
    {
      configured: true,
      provider: "openai",
      model: "gpt-transcribe",
      maskedKey: "••••wxyz",
      revision: "initial",
    },
    async ({ screen, writes }) => {
      await screen.getByRole("button", { name: "Manage key" }).click();
      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByText(/Saved key\s*••••wxyz/)).toBeVisible();
      await dialog.getByLabelText("OpenAI API key", { exact: true }).fill("replacement");
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog).not.toBeInTheDocument();
      expect(writes).toEqual([
        { method: "PUT", body: { provider: "openai", apiKey: "replacement" } },
      ]);
    },
  );
});

it.each([
  ["Off", async () => page.getByRole("option", { name: "Off", exact: true }).click()],
  [
    "Remove key",
    async () => {
      await page.getByRole("dialog").getByRole("button", { name: "Remove key…" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Remove key" }).click();
    },
  ],
])("%s deletes the server voice config", async (name, remove) => {
  await withVoicePanel(
    {
      configured: true,
      provider: "xai",
      model: "grok-voice-transcribe-2.0",
      maskedKey: "••••",
      revision: "initial",
    },
    async ({ screen, writes }) => {
      const destination = screen.getByRole("combobox", { name: "Transcribe with" });
      await expect.element(destination).toHaveTextContent("Grok Voice Transcribe via Padcode");
      if (name === "Off") await destination.click();
      else await screen.getByRole("button", { name: "Manage key" }).click();
      await remove();
      await expect.element(destination).toHaveTextContent("Not set");
      expect(writes).toEqual([{ method: "DELETE" }]);
    },
  );
});

it("OpenRouter needs a listed model, and changing it sends no key", async () => {
  await withVoicePanel(NOT_CONFIGURED, async ({ screen, writes }) => {
    const destination = screen.getByRole("combobox", { name: "Transcribe with" });
    await destination.click();
    await page.getByRole("option", { name: "OpenRouter via Padcode" }).click();
    const dialog = page.getByRole("dialog");
    const save = dialog.getByRole("button", { name: "Save and enable" });
    const picker = dialog.getByRole("combobox", { name: "OpenRouter model" });
    await expect.element(picker).toBeVisible();
    await picker.fill("listen");
    await page.getByRole("option", { name: /Other: Listen 2/ }).click();
    await expect.element(save).toBeDisabled();
    await dialog.getByLabelText("OpenRouter API key", { exact: true }).fill("or-key-5678");
    await save.click();
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(destination).toHaveTextContent("OpenRouter via Padcode");
    await screen.getByRole("button", { name: "Manage OpenRouter" }).click();
    const current = dialog.getByRole("combobox", { name: "OpenRouter model" });
    await expect.element(current).toHaveValue("Other: Listen 2");
    await current.fill("acme");
    await page.getByRole("option", { name: /Acme: Transcribe 1/ }).click();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(writes).toEqual([
      {
        method: "PUT",
        body: { provider: "openrouter", model: "other/listen-2", apiKey: "or-key-5678" },
      },
      { method: "PUT", body: { provider: "openrouter", model: "acme/transcribe-1" } },
    ]);
  });
});
