import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ProjectId,
  type SpeechCustomWords,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";

import { act, render } from "../../test/render";
import { AppRouteModal } from "../components/AppRouteModal";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import type { createBrowserVoiceInputPlatform } from "./browserVoiceInput";
import { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";
import { chooseTranscriptCleanup } from "./voiceConsent";

const mocks = vi.hoisted(() => ({
  voice: undefined as unknown as ReturnType<typeof useEnvironmentSpeechInput>,
  config: null as VoiceConfig | null,
  configError: null as string | null,
  settingsLoaded: true,
  settings: {} as Record<string, unknown>,
  platforms: 0,
  microphoneRequests: 0,
  transcribeCalls: 0,
  recordingOptions: [] as SpeechTranscriptionOptions[],
  projectWords: {} as Record<string, SpeechCustomWords>,
  transcripts: [] as Array<string | Error>,
  committed: vi.fn(),
  draft: "",
  storedDraft: "",
}));

vi.mock("../components/sidebar/mainAppLocation", () => ({
  useCloseAppModal: () => () => Promise.resolve(),
}));
vi.mock("./voiceConfig", () => ({
  useVoiceConfig: () => ({
    config: mocks.config,
    error: mocks.configError,
    settingsLoaded: mocks.settingsLoaded,
  }),
}));
vi.mock("../hooks/useSettings", () => ({
  updateClientSettings: vi.fn(),
  getClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings }),
  isClientSettingsHydrated: () => true,
  useClientSettingsHydrated: () => true,
  useClientSettings: (selector?: (settings: Record<string, unknown>) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings };
    return selector ? selector(settings) : settings;
  },
  useEnvironmentSettings: (
    environmentId: string,
    selector: (settings: Record<string, unknown>) => unknown,
  ) =>
    selector({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: Object.fromEntries(
        Object.entries(environmentId === THREAD_ENV ? mocks.projectWords : {}).map(
          ([projectId, words]) => [projectId, { speechProjectCustomWords: words }],
        ),
      ),
    }),
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("./browserVoiceInput", () => ({
  createBrowserVoiceInputPlatform: (input: Parameters<typeof createBrowserVoiceInputPlatform>[0]) =>
    mockPlatform(input),
}));

function mockPlatform(input: Parameters<typeof createBrowserVoiceInputPlatform>[0]) {
  mocks.platforms += 1;
  return {
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {
        mocks.microphoneRequests += 1;
      },
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => {
        mocks.recordingOptions.push(input.getTranscriptionOptions());
        return {
          locale: "en",
          transcribe: async () => {
            mocks.transcribeCalls += 1;
            const next = mocks.transcripts.shift() ?? "dictated";
            if (next instanceof Error) throw next;
            return next;
          },
        };
      },
    },
    cancelRecording() {},
    deleteRecording() {},
  };
}

const THREAD_ENV = "thread-env";
const OPENAI: VoiceConfig = {
  configured: true,
  provider: "openai",
  model: "gpt-transcribe",
  maskedKey: "••••abcd",
  revision: "openai-key",
};
const NOT_CONFIGURED: VoiceConfig = {
  configured: false,
  provider: null,
  model: null,
  maskedKey: null,
};

function setup(config: VoiceConfig | null = OPENAI) {
  mocks.config = config;
  mocks.configError = null;
  mocks.settingsLoaded = true;
  mocks.settings = {};
  chooseTranscriptCleanup(false);
  mocks.platforms = 0;
  mocks.microphoneRequests = 0;
  mocks.transcribeCalls = 0;
  mocks.recordingOptions = [];
  mocks.projectWords = {};
  mocks.transcripts = [];
  mocks.committed.mockClear();
  mocks.draft = "";
  mocks.storedDraft = "";
}

function Probe(props: {
  readonly projectId?: string;
  readonly projectName?: string;
  readonly ownerKey?: string;
  readonly persistent?: boolean;
}) {
  const value = useEnvironmentSpeechInput({
    environmentId: THREAD_ENV as EnvironmentId,
    projectId: props.projectId as ProjectId | undefined,
    projectName: props.projectName,
    ownerKey: props.ownerKey ?? "draft",
    persistentDraft: props.persistent
      ? {
          readStoredText: () => mocks.storedDraft,
          commitStoredText: (text) => {
            mocks.storedDraft = text;
          },
          open: () => {},
        }
      : undefined,
    readDraft: () => ({
      text: mocks.draft,
      selection: { start: mocks.draft.length, end: mocks.draft.length },
    }),
    commitDraft: mocks.committed,
  });
  useLayoutEffect(() => {
    mocks.voice = value;
  });
  return null;
}

function expectNoAudioSent() {
  expect(mocks.platforms).toBe(0);
  expect(mocks.microphoneRequests).toBe(0);
  expect(mocks.transcribeCalls).toBe(0);
}

it("opens voice settings without sending audio while no provider is configured", async () => {
  setup(NOT_CONFIGURED);
  await using screen = await render(<Probe />);
  // The composer mic and the dictation shortcut both gate on this.
  expect(mocks.voice.available).toBe(true);
  await act(() => mocks.voice.start());
  expect(screen.router?.state.location).toMatchObject({
    pathname: "/settings/voice",
    hash: "voice-transcription-destination",
  });
  expectNoAudioSent();
  expect(mocks.committed).not.toHaveBeenCalled();
  expect(mocks.voice.state.phase).toBe("idle");
  expect(mocks.voice.transcriptionEnvironmentLabel).toBeNull();
});

it.each([
  ["is still loading", () => setup(null)],
  [
    "could not be loaded",
    () => {
      setup(null);
      mocks.configError = "offline";
    },
  ],
])("offers no voice input while the voice config %s", async (_, arrange) => {
  arrange();
  await using _screen = await render(<Probe />);
  expect(mocks.voice.available).toBe(false);
  await act(() => mocks.voice.start());
  expectNoAudioSent();
});

it("waits for account settings instead of recording with the cached dictionary", async () => {
  setup();
  mocks.settingsLoaded = false;
  mocks.settings = { speechLanguage: "en", speechCustomWords: [{ term: "Old", aliases: [] }] };
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.microphoneRequests).toBe(0);
  expect(mocks.voice.available).toBe(false);
  mocks.settingsLoaded = true;
  mocks.settings = { speechLanguage: "fr", speechCustomWords: [{ term: "New", aliases: [] }] };
  await screen.rerender(<Probe />);
  expect(mocks.voice.available).toBe(true);
  await act(() => mocks.voice.start());
  expect(mocks.recordingOptions).toHaveLength(1);
  expect(mocks.recordingOptions[0]).toMatchObject(mocks.settings);
});

it.each([true, false])(
  "transcribes through the configured provider with silence filtering %s",
  async (speechSilenceFiltering) => {
    setup();
    mocks.settings = { speechSilenceFiltering };
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentLabel).toBe("OpenAI");
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toBe(1);
    expect(mocks.recordingOptions[0]?.speechSilenceFiltering).toBe(speechSilenceFiltering);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it.each([
  NOT_CONFIGURED,
  { ...OPENAI, revision: "another-key-same-suffix" },
  { ...OPENAI, provider: "xai", model: "grok", maskedKey: "••••efgh", revision: "xai-key" },
] as const)(
  "abandons an in-progress recording when the destination becomes $provider",
  async (next) => {
    setup();
    await using screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    mocks.config = next;
    await screen.rerender(<Probe />);
    expect(mocks.voice.state.phase).toBe("idle");
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toBe(0);
    expect(mocks.committed).not.toHaveBeenCalled();
  },
);

it("retries a failed transcription", async () => {
  setup();
  mocks.transcripts = [new Error("inference failed"), "second try"];
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.voice.state).toMatchObject({ phase: "error", errorAction: "retry" });
  await act(() => mocks.voice.start());
  if (mocks.voice.state.phase === "recording") await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toBe(2);
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("second try", expect.anything());
});

it.each([
  ["a stored thread draft keeps recording into it", true],
  ["an editor-only draft is abandoned", false],
])("when the editor switches owner mid-recording, %s", async (_name, persistent) => {
  setup();
  mocks.storedDraft = "Earlier text";
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent={persistent} />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  // The indicator stays away while the recording's own editor is on screen.
  expect(page.getByRole("button", { name: "Finish voice input" }).query()).toBeNull();

  await screen.rerender(view("thread-b"));
  // One microphone: thread-b cannot start its own recording while thread-a's runs.
  expect(mocks.voice.available).toBe(!persistent);
  if (!persistent) {
    await expect
      .element(page.getByRole("button", { name: "Finish voice input" }))
      .not.toBeInTheDocument();
    expect(mocks.transcribeCalls).toBe(0);
    expect(mocks.storedDraft).toBe("Earlier text");
    return;
  }
  await page.getByRole("button", { name: "Finish voice input" }).click();

  await vi.waitFor(() => expect(mocks.storedDraft).toBe("Earlier text dictated"));
  expect(mocks.transcribeCalls).toBe(1);
  expect(mocks.committed).not.toHaveBeenCalled();
});

it("finishes an off-screen recording with the keyboard while Settings is open", async () => {
  setup();
  mocks.storedDraft = "Earlier text";
  await using screen = await render(
    <>
      <Probe ownerKey="thread-a" persistent />
      <GlobalVoiceInputIndicator />
    </>,
  );
  await act(() => mocks.voice.start());
  await screen.rerender(
    <>
      <AppRouteModal label="Settings">
        <button type="button">Settings control</button>
      </AppRouteModal>
      <GlobalVoiceInputIndicator hidden />
    </>,
  );
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(page.getByRole("button", { name: "Finish voice input" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(mocks.storedDraft).toBe("Earlier text dictated"));
});

it("sends the project's vocabulary and name as hints and commits the raw transcript", async () => {
  setup();
  chooseTranscriptCleanup(true);
  mocks.settings.speechCustomWords = [{ term: "Effect", aliases: ["a fact"] }];
  mocks.settings.speechCorrectionWord = "scratch that";
  mocks.projectWords = { "proj-1": [{ term: "effect", aliases: ["affect"] }] };
  await using _screen = await render(<Probe projectId="proj-1" projectName="Acme App" />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.recordingOptions.at(-1)?.speechCustomWords).toEqual([
    { term: "effect", aliases: ["affect"] },
  ]);
  expect(mocks.recordingOptions.at(-1)?.speechHints).toEqual(["Acme App"]);
  expect(mocks.recordingOptions.at(-1)?.speechCorrectionWord).toBeUndefined();
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
});

it("delivers a queued submission for a persistent draft after switching owners", async () => {
  setup();
  const submit = vi.fn();
  await using screen = await render(<Probe ownerKey="thread-a" persistent />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  await act(async () => {
    mocks.voice.submitAfterDictation(submit);
    await screen.rerender(<Probe ownerKey="thread-b" persistent />);
  });
  await vi.waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith("dictated"));
  expect(mocks.storedDraft).toBe("dictated");
});

it("drops a queued submission for a non-persistent draft when switching owners", async () => {
  setup();
  const submit = vi.fn();
  await using screen = await render(<Probe ownerKey="thread-a" />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  await act(async () => {
    mocks.voice.submitAfterDictation(submit);
    await screen.rerender(<Probe ownerKey="thread-b" />);
  });
  await vi.waitFor(() => expect(mocks.voice.state.phase).toBe("idle"));
  expect(submit).not.toHaveBeenCalled();
});
