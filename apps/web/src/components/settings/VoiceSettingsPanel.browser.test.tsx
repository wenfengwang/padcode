import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";
import { installPadcodeAccount, SIGNED_IN } from "../../../test/paddockApp";
import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import { activatePadcodeAccount } from "../../state/padcodeAuth";
import {
  __setUserSettingsForTests,
  __userSettingsSavedForTests,
  clearUserSettings,
  readUserSettings,
} from "../../state/userSettings";
import { toastManager } from "../ui/toast";
import { PadcodePaddockProvider } from "../PadcodePaddockProvider";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { chooseRecordingMicrophone } from "../../speech/browserMicrophones";
import { chooseTranscriptCleanup } from "../../speech/voiceConsent";
import { AppRouteModal } from "../AppRouteModal";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { SpeechLanguageRow, VoiceSettingsPanel } from "./VoiceSettingsPanel";

vi.unmock("../../padcodeEvents");

function VoicePanel() {
  return (
    <AppAtomRegistryProvider>
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <VoiceSettingsPanel />
      </SettingsScopeProvider>
    </AppAtomRegistryProvider>
  );
}

function ComposerDestination() {
  const destination = useVoiceTranscriptionDestination();
  return <output>{destination.label ?? (destination.offerFirstRunSetup ? "setup" : "off")}</output>;
}

it("keeps a mounted composer and Voice settings current across account changes and missed events", async () => {
  using cleanup = new DisposableStack();
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  cleanup.defer(() => vi.unstubAllEnvs());
  cleanup.defer(clearUserSettings);
  cleanup.use(installPadcodeAccount());
  using _devices = vi.spyOn(navigator.mediaDevices, "enumerateDevices").mockResolvedValue([]);
  const empty: VoiceConfig = { configured: false, provider: null, model: null, maskedKey: null };
  let config: VoiceConfig = empty;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const events = new ReadableStream<Uint8Array>({
    start: (controller) => {
      stream = controller;
    },
  });
  const send = (id: number, data: object) =>
    stream.enqueue(new TextEncoder().encode(`id: ${id}\ndata: ${JSON.stringify(data)}\n\n`));
  const requests: string[] = [];
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    requests.push(path);
    switch (path) {
      case "/events":
        return new Response(events);
      case "/voice/config":
        return Response.json(config);
      case "/paddock/agents":
        return Response.json({ data: [], unavailableAgentIds: [] });
      case "/queue":
        return Response.json({ queues: [] });
      case "/read-state":
        return Response.json({ readState: [] });
      case "/scheduled-tasks":
        return Response.json({ tasks: [], timeZone: null });
      default:
        throw new Error(`Unexpected path ${path}`);
    }
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <PadcodePaddockProvider me={SIGNED_IN}>
        <ComposerDestination />
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <VoiceSettingsPanel />
        </SettingsScopeProvider>
      </PadcodePaddockProvider>
    </AppAtomRegistryProvider>,
  );
  const input = screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" });
  await expect.element(input).toBeDisabled();
  send(1, { type: "ready", cursor: 1 });
  const composer = screen.getByRole("status").first();
  const provider = screen.getByRole("combobox", { name: "Transcribe with" });
  await expect.element(composer).toHaveTextContent("setup");
  await expect.element(provider).toHaveTextContent("Not set");
  await expect.element(input).toBeEnabled();
  await userEvent.fill(input, "Pending");
  config = {
    configured: true,
    provider: "openai",
    model: "whisper-1",
    maskedKey: "••••0123",
    revision: "first",
  };
  send(2, { type: "voice.changed" });
  const language = screen.getByRole("combobox", { name: "Transcription language" });
  const automatic = "The provider detects your language automatically.";
  await expect.element(language).toHaveTextContent("Auto-detect");
  const hint = page
    .elementLocator(language.element().closest('[data-slot="settings-row"]')!)
    .getByRole("paragraph");
  await expect.element(hint).toHaveTextContent(automatic);
  await userEvent.click(language);
  await userEvent.click(page.getByRole("option", { name: "Chinese" }));
  await __userSettingsSavedForTests();
  await expect.element(language).toHaveTextContent("Chinese");
  await expect.element(hint).toHaveTextContent("Speech recognition is set to Chinese.");
  send(3, {
    type: "settings.changed",
    settings: {
      speechLanguage: "fr",
      speechCustomWords: [{ term: "Padcode", aliases: ["pad coat"] }],
    },
  });
  await expect.element(composer).toHaveTextContent("OpenAI");
  await expect.element(screen.getByRole("button", { name: "Remove Padcode" })).toBeVisible();
  expect(getClientSettings().speechCustomWords).toEqual([
    { term: "Padcode", aliases: ["pad coat"] },
  ]);
  await expect.element(input).toHaveValue("Pending");
  await expect.element(provider).toHaveTextContent("OpenAI via Padcode");
  await expect.element(language).toHaveTextContent("French");
  await expect.element(hint).toHaveTextContent("Speech recognition is set to French.");
  send(4, { type: "settings.changed", settings: { speechLanguage: "auto" } });
  await expect.element(language).toHaveTextContent("Auto-detect");
  await expect.element(hint).toHaveTextContent(automatic);
  await userEvent.click(screen.getByRole("button", { name: "Manage key" }));
  await userEvent.click(page.getByRole("button", { name: "Remove key…" }));
  config = {
    configured: true,
    provider: "xai",
    model: "grok",
    maskedKey: "••••4321",
    revision: "second",
  };
  send(5, { type: "voice.changed" });
  await expect.element(provider).toHaveTextContent("Grok Voice Transcribe via Padcode");
  send(6, { type: "settings.changed", settings: { speechLanguage: "!!" } });
  await expect.element(language).toHaveTextContent("Auto-detect (!! unavailable)");
  await expect.element(hint).toHaveTextContent(automatic);
  await expect
    .element(page.getByRole("button", { name: "Remove key", exact: true }))
    .not.toBeInTheDocument();
  config = empty;
  window.dispatchEvent(new FocusEvent("focus"));
  await expect.element(composer).toHaveTextContent("setup");
  await expect.element(provider).toHaveTextContent("Not set");
  expect(requests.filter((path) => path === "/events")).toHaveLength(1);
  await act(() => activatePadcodeAccount(null));
  await expect.element(composer).toHaveTextContent("off");
  await expect.element(input).toHaveValue("");
  await expect.element(input).toBeDisabled();
  expect(getClientSettings()).toMatchObject({ speechLanguage: "auto", speechCustomWords: [] });
});

it.each([
  ["speech-models", "voice-transcription-destination"],
  ["speech-hardware", "voice-transcription-destination"],
  ["speech-streaming", "voice-transcription-destination"],
  ["transcription-test", "voice-transcription-destination"],
  ["speech-correction-word", "speech-post-processing"],
  ["speech-post-processing-model", "speech-post-processing"],
])(
  "searching for disabled %s focuses its opt-in without enabling it",
  async (target, prerequisite) => {
    chooseTranscriptCleanup(false);
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <VoiceSettingsPanel />
      </SettingsScopeProvider>,
      { router: `/#${target}` },
    );
    await vi.waitFor(() => expect(document.activeElement?.id).toBe(prerequisite));
    await expect
      .element(screen.getByRole("combobox", { name: "Transcribe with" }))
      .toHaveTextContent("Off");
    await expect
      .element(screen.getByRole("switch", { name: "Clean up transcripts" }))
      .not.toBeChecked();
  },
);

it("shows the model's effective language and restores the saved preference when supported again", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechLanguage: "fr" });
  const model = { model: "Local", supportsLanguageDetection: true };
  await using screen = await render(
    <SpeechLanguageRow source="model" model={{ model: "Local", languages: ["en"] }} />,
  );
  const picker = screen.getByRole("combobox", { name: "Transcription language" });
  const hint = screen.getByRole("paragraph");
  await expect.element(picker).toHaveTextContent("English (French unavailable)");
  await expect.element(hint).toHaveTextContent("Speech recognition is set to English.");
  await screen.rerender(
    <SpeechLanguageRow source="model" model={{ ...model, languages: ["en", "de"] }} />,
  );
  await expect.element(picker).toHaveTextContent("Auto-detect (French unavailable)");
  await expect.element(hint).toHaveTextContent("Local detects the language automatically.");
  await screen.rerender(<SpeechLanguageRow source="device" languages={["en", "de"]} />);
  await expect.element(picker).toHaveTextContent("Auto (French unavailable)");
  await expect
    .element(hint)
    .toHaveTextContent(
      "Automatic uses your Mac’s language. The first use of a language downloads it.",
    );
  await screen.rerender(<SpeechLanguageRow source="device" languages={["en", "fr"]} />);
  await expect
    .element(hint)
    .toHaveTextContent("Your Mac downloads speech recognition for French on first use.");
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SpeechLanguageRow source="model" model={{ ...model, languages: ["en", "fr"] }} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(picker).toHaveTextContent("French");
  await expect.element(hint).toHaveTextContent("Speech recognition is set to French.");
  expect(getClientSettings().speechLanguage).toBe("fr");
  await userEvent.click(picker);
  await userEvent.click(page.getByRole("option", { name: "English" }));
  await __userSettingsSavedForTests();
  expect(readUserSettings().speechLanguage).toBe("en");
});

it("restores the unsaved draft rather than overwriting a newer dictionary", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechCustomWords: [] });
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  await using screen = await render(<VoicePanel />);
  const input = screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" });
  await userEvent.fill(input, "Local");
  await act(async () => {
    input.element().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    __setUserSettingsForTests({ speechCustomWords: [{ term: "Remote", aliases: [] }] });
    await __userSettingsSavedForTests();
  });
  await expect.element(input).toHaveValue("Local");
  await expect.element(screen.getByRole("button", { name: "Remove Remote" })).toBeVisible();
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
});

it("keeps punctuation in a saved dictionary term and its alias", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, speechCustomWords: [] });
  await using screen = await render(<VoicePanel />);
  await userEvent.type(
    screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" }),
    "O'Reilly{Enter}",
  );
  expect(getClientSettings().speechCustomWords[0]?.term).toBe("O'Reilly");
  await userEvent.click(screen.getByRole("button", { name: "Add an alias for O'Reilly" }));
  await userEvent.type(
    screen.getByRole("textbox", { name: "Alias for O'Reilly" }),
    '"Oh Really"{Enter}',
  );
  expect(getClientSettings().speechCustomWords).toEqual([
    { term: "O'Reilly", aliases: ['"Oh Really"'] },
  ]);
});

it("keeps a dictionary term and alias draft on the Enter that confirms an IME candidate", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...previous,
    speechCustomWords: [{ term: "日本語", aliases: [] }],
  });
  await using screen = await render(<VoicePanel />);
  const composingEnter = () =>
    new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
  const term = screen.getByRole("textbox", { name: "Add a word or phrase to the dictionary" });
  await userEvent.fill(term, "にほん");
  term.element().dispatchEvent(composingEnter());
  await expect.element(term).toHaveValue("にほん");
  await userEvent.click(screen.getByRole("button", { name: "Add an alias for 日本語" }));
  const alias = screen.getByRole("textbox", { name: "Alias for 日本語" });
  await userEvent.fill(alias, "にほん");
  alias.element().dispatchEvent(composingEnter());
  expect(getClientSettings().speechCustomWords).toEqual([{ term: "日本語", aliases: [] }]);
  await expect.element(alias).toHaveValue("にほん");
});

it("cancels an alias draft on Esc without closing Settings", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({
    ...previous,
    speechCustomWords: [{ term: "Kubernetes", aliases: [] }],
  });
  await using screen = await render(
    <AppRouteModal label="Settings">
      <VoicePanel />
    </AppRouteModal>,
    { router: "/settings/voice" },
  );
  const settings = screen.getByRole("dialog", { name: "Settings" });
  const addAlias = screen.getByRole("button", { name: "Add an alias for Kubernetes" });
  await expect.element(addAlias).toBeVisible();
  (addAlias.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const alias = screen.getByRole("textbox", { name: "Alias for Kubernetes" });
  await expect.element(alias).toHaveFocus();
  await userEvent.keyboard("cooper");

  await userEvent.keyboard("{Escape}");

  await expect.element(alias).not.toBeInTheDocument();
  await expect.element(settings).toHaveAttribute("data-open");
  await expect.element(settings).toHaveFocus();
  expect(getClientSettings().speechCustomWords).toEqual([{ term: "Kubernetes", aliases: [] }]);

  await userEvent.keyboard("{Escape}");

  await expect.element(settings).not.toBeInTheDocument();
});

it("records from the first connected microphone in the saved order", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  // A single saved microphone from before the order existed comes first.
  __setClientSettingsForTests({ ...previous, voiceMicrophone: "yeti", voiceMicrophones: [] });
  const input = (deviceId: string, label: string) =>
    ({ deviceId, label, groupId: deviceId, kind: "audioinput" }) as MediaDeviceInfo;
  const yeti = input("yeti", "Blue Yeti");
  const airpods = input("airpods", "AirPods Pro");
  using devices = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockResolvedValue([yeti, airpods]);
  const saved = () =>
    getClientSettings().voiceMicrophones.map((entry) =>
      entry.kind === "default" ? "System default" : entry.label,
    );
  await using screen = await render(<VoicePanel />);
  const list = screen.getByRole("list", { name: "Microphones, preferred first" });
  await expect.poll(saved).toEqual(["Blue Yeti", "System default", "AirPods Pro"]);
  const row = (index: number) => list.getByRole("listitem").nth(index);
  await expect.element(row(0)).toHaveTextContent("1Blue YetiIn use");
  expect(await chooseRecordingMicrophone()).toBe("yeti");

  devices.mockResolvedValue([airpods]);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  await expect.element(row(0)).toHaveTextContent("1Blue YetiNot connected");
  await expect.element(row(1)).toHaveTextContent("2System defaultIn use");
  expect(await chooseRecordingMicrophone()).toBe("");

  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  await userEvent.click(screen.getByRole("button", { name: "Move AirPods Pro up" }));
  expect(saved()).toEqual(["AirPods Pro", "Blue Yeti", "System default"]);
  await expect.element(screen.getByRole("button", { name: "Move AirPods Pro up" })).toBeDisabled();
  expect(await chooseRecordingMicrophone()).toBe("airpods");

  await userEvent.click(screen.getByRole("button", { name: "Forget Blue Yeti" }));
  expect(saved()).toEqual(["AirPods Pro", "System default"]);
  await expect
    .element(screen.getByRole("button", { name: "Forget System default" }))
    .not.toBeInTheDocument();
});

it("keeps a newer microphone list when an older refresh finishes last", async () => {
  const previous = getClientSettings();
  using cleanup = new DisposableStack();
  cleanup.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...previous, voiceMicrophone: "usb", voiceMicrophones: [] });
  const input = (deviceId: string, label: string) =>
    ({ deviceId, label, groupId: deviceId, kind: "audioinput" }) as MediaDeviceInfo;
  const usb = input("usb", "USB microphone");
  const internal = input("internal", "Internal microphone");
  using devices = vi
    .spyOn(navigator.mediaDevices, "enumerateDevices")
    .mockResolvedValue([usb, internal]);
  await using screen = await render(<VoicePanel />);
  const row = screen
    .getByRole("list", { name: "Microphones, preferred first" })
    .getByRole("listitem")
    .nth(0);
  await expect.element(row).toHaveTextContent("1USB microphoneIn use");

  const olderScan = Promise.withResolvers<MediaDeviceInfo[]>();
  devices.mockReturnValueOnce(olderScan.promise);
  await userEvent.click(screen.getByRole("button", { name: "Refresh microphones" }));
  devices.mockResolvedValue([internal]);
  navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  await expect.element(row).toHaveTextContent("1USB microphoneNot connected");

  await act(async () => olderScan.resolve([usb, internal]));
  expect(row.element()).toHaveTextContent("1USB microphoneNot connected");
});
