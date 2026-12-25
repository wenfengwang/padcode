import { RegistryContext } from "@effect/atom-react";
import type { VoiceConfig, VoiceConfigInput } from "@t3tools/padcode-api/contract/voice";
import { DEFAULT_USER_SETTINGS, type SettingsAt } from "@t3tools/client-runtime/user-settings";
import type { Settings, SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import type { PadcodeEventsListener } from "../../padcodeEvents";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    listeners: new Set<PadcodeEventsListener>(),
    patchSettings: vi.fn<(patch: SettingsPatch, signal: AbortSignal) => Promise<SettingsAt>>(),
    fetchVoiceConfig: vi.fn<() => Promise<VoiceConfig>>(),
    saveVoiceConfig:
      vi.fn<(input: VoiceConfigInput, signal: AbortSignal) => Promise<VoiceConfig>>(),
    confirm: vi.fn(({ onConfirm }: { onConfirm: () => void }) => onConfirm()),
    deleteVoiceConfig: vi.fn<() => Promise<void>>(),
    fetchVoiceModels: vi.fn<() => Promise<ReadonlyArray<{ id: string; name: string }>>>(),
    alert: vi.fn(),
    inputs: new Map<string, (text: string) => void>(),
  },
}));

vi.mock("react-native", () => ({
  View: Slot,
  ScrollView: Slot,
  TextInput: (props: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (text: string) => void;
  }) => {
    mocks.inputs.set(props.accessibilityLabel, props.onChangeText);
    return <input aria-label={props.accessibilityLabel} value={props.value} readOnly />;
  },
}));
vi.mock("../../padcodeApi", () => ({
  patchSettings: mocks.patchSettings,
  fetchVoiceConfig: mocks.fetchVoiceConfig,
  saveVoiceConfig: mocks.saveVoiceConfig,
  deleteVoiceConfig: mocks.deleteVoiceConfig,
  fetchVoiceModels: mocks.fetchVoiceModels,
  toPadcodeApiError: (cause: unknown) => cause,
}));
vi.mock("../../padcodeEvents", () => ({
  subscribePadcodeEvents: (listener: PadcodeEventsListener) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  },
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Chip", () => ({ Chip: () => null }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: ({ children, footer }: { children?: ReactNode; footer?: string }) => (
    <div>
      {children}
      {footer ? <p>{footer}</p> : null}
    </div>
  ),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: (props: {
    label: string;
    detail?: string;
    description?: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      aria-description={props.detail ?? props.description}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: (props: {
    label: string;
    description?: string;
    selected: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button
      role="radio"
      aria-checked={props.selected}
      aria-label={props.label}
      aria-description={props.description}
      disabled={props.disabled}
      onClick={props.onPress}
    />
  ),
}));

import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeAuthAtom } from "../../state/padcodeAuthState";
import { clearUserSettings, startUserSettingsSync } from "../../state/userSettings";
import { clearVoiceConfig, startVoiceConfigSync } from "../../state/voiceConfig";
import { CloudVoiceChoice } from "./CloudVoiceSection";
import { SpeechPreferencesSection } from "./SpeechPreferencesSection";

const NOT_CONFIGURED: VoiceConfig = {
  configured: false,
  provider: null,
  model: null,
  maskedKey: null,
};
const OPENAI: VoiceConfig = {
  configured: true,
  provider: "openai",
  model: "gpt-transcribe",
  maskedKey: "••••abcd",
  revision: "revision-1",
};
const OPENROUTER: VoiceConfig = {
  configured: true,
  provider: "openrouter",
  model: "openai/whisper-1",
  maskedKey: "••••wxyz",
  revision: "revision-2",
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
let stopSettings: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  mocks.inputs.clear();
  mocks.alert.mockReset();
  mocks.confirm.mockReset();
  mocks.patchSettings.mockReset();
  mocks.fetchVoiceConfig.mockReset();
  mocks.saveVoiceConfig.mockReset();
  mocks.deleteVoiceConfig.mockReset();
  mocks.fetchVoiceModels.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  stopSettings?.();
  clearUserSettings();
  clearVoiceConfig();
  appAtomRegistry.reset();
});

function Choice() {
  const [open, setOpen] = useState(false);
  return <CloudVoiceChoice open={open} onOpenChange={setOpen} />;
}

function signIn(userId: string) {
  stopSettings?.();
  appAtomRegistry.set(padcodeAuthAtom, {
    status: "signedIn",
    me: {
      userId,
      email: "user@example.test",
      projectId: "project",
      paddockBaseUrl: "https://example.test",
    },
  });
  stopSettings = startUserSettingsSync(userId);
  startVoiceConfigSync(userId);
}

async function renderChoice() {
  await act(async () => {
    signIn("user-1");
    root.render(
      <RegistryContext value={appAtomRegistry}>
        <Choice />
        <SpeechPreferencesSection />
      </RegistryContext>,
    );
  });
}

const publish = (
  event: Parameters<NonNullable<PadcodeEventsListener["onEvent"]>>[0],
  cursor: number,
) =>
  act(async () => {
    for (const listener of mocks.listeners) listener.onEvent?.(event, cursor);
  });
const settingsChanged = (cursor: number, patch: Partial<Settings> = {}) =>
  publish({ type: "settings.changed", settings: { ...DEFAULT_USER_SETTINGS, ...patch } }, cursor);

const radio = (label: string) =>
  container.querySelector<HTMLButtonElement>(`[role="radio"][aria-label="${label}"]`)!;
const action = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button:not([role])")].find(
    (button) => button.textContent === label,
  )!;
const press = (button: HTMLButtonElement) => act(async () => button.click());

it("shows the provider saved in the user's Padcode voice config", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENAI);
  await renderChoice();

  expect(mocks.fetchVoiceConfig).toHaveBeenCalledOnce();
  expect(radio("Cloud provider").getAttribute("aria-checked")).toBe("true");
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe("OpenAI");
});

it("says the config could not be loaded instead of offering a new key", async () => {
  mocks.fetchVoiceConfig.mockRejectedValue(new Error("offline"));
  await renderChoice();

  expect(radio("Cloud provider").getAttribute("aria-checked")).toBe("false");
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe(
    "Could not load keys · Retry",
  );
});

it("saves a new key to the Padcode API with a PUT and shows the result", async () => {
  mocks.fetchVoiceConfig.mockResolvedValueOnce(NOT_CONFIGURED).mockResolvedValue(OPENAI);
  mocks.saveVoiceConfig.mockResolvedValue(OPENAI);
  await renderChoice();
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe("Use your own API key");

  await press(radio("Cloud provider"));
  expect(radio("OpenAI").getAttribute("aria-description")).toBe(
    "Add an API key to use this provider",
  );
  await press(radio("OpenAI"));
  await act(async () => mocks.inputs.get("OpenAI API key")!("sk-test-key-1234"));
  await press(action("Save and enable"));

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith(
    {
      provider: "openai",
      apiKey: "sk-test-key-1234",
    },
    expect.any(AbortSignal),
  );
  expect(mocks.fetchVoiceConfig).toHaveBeenCalledOnce();
  expect(container.querySelector('section[aria-label="Cloud providers"]')).toBeNull();
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe("OpenAI");
});

it("clears the key on the Padcode API with a DELETE", async () => {
  mocks.fetchVoiceConfig.mockResolvedValueOnce(OPENAI).mockResolvedValue(NOT_CONFIGURED);
  mocks.deleteVoiceConfig.mockResolvedValue(undefined);
  await renderChoice();

  await press(radio("Cloud provider"));
  await press(radio("OpenAI"));
  await press(action("Remove key"));

  expect(mocks.deleteVoiceConfig).toHaveBeenCalledOnce();
  expect(mocks.saveVoiceConfig).not.toHaveBeenCalled();
  expect(radio("Cloud provider").getAttribute("aria-checked")).toBe("false");
});

it("changes only the OpenRouter model without sending the key again", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENROUTER);
  mocks.fetchVoiceModels.mockResolvedValue([
    { id: "openai/whisper-1", name: "Whisper" },
    { id: "mistralai/voxtral-small", name: "Voxtral Small" },
  ]);
  mocks.saveVoiceConfig.mockResolvedValue({
    ...OPENROUTER,
    model: "mistralai/voxtral-small",
    revision: "revision-3",
  });
  await renderChoice();
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe(
    "OpenRouter · openai/whisper-1",
  );

  await press(radio("Cloud provider"));
  await press(radio("OpenRouter"));
  expect(mocks.fetchVoiceModels).toHaveBeenCalledOnce();
  await press(radio("Voxtral Small"));
  await press(action("Save"));

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith(
    {
      provider: "openrouter",
      model: "mistralai/voxtral-small",
    },
    expect.any(AbortSignal),
  );
  expect(radio("Cloud provider").getAttribute("aria-description")).toContain(
    "mistralai/voxtral-small",
  );
});

it("drops a draft API key when the account changes with the sheet open", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENAI);
  await renderChoice();
  await press(radio("Cloud provider"));
  await press(radio("OpenAI"));
  await act(async () => mocks.inputs.get("OpenAI API key")!("first-user-key"));
  mocks.confirm.mockImplementationOnce(() => {});
  await press(action("Remove key"));
  const [pending] = mocks.confirm.mock.lastCall!;
  await act(async () => signIn("user-2"));
  expect(container.querySelector('input[aria-label="OpenAI API key"]')).toBeNull();
  await act(async () => pending.onConfirm());
  expect(mocks.deleteVoiceConfig).not.toHaveBeenCalled();
  expect(mocks.saveVoiceConfig).not.toHaveBeenCalled();
});

it("ignores an old account's rejected save after a switch", async () => {
  const late = Promise.withResolvers<VoiceConfig>();
  mocks.fetchVoiceConfig.mockResolvedValueOnce(NOT_CONFIGURED).mockResolvedValueOnce(OPENROUTER);
  mocks.saveVoiceConfig.mockReturnValueOnce(late.promise);
  await renderChoice();
  await press(radio("Cloud provider"));
  await press(radio("OpenAI"));
  await type("OpenAI API key", "first-user-key");
  await press(action("Save and enable"));
  const [, signal] = mocks.saveVoiceConfig.mock.lastCall!;
  await act(async () => signIn("user-2"));
  expect(signal.aborted).toBe(true);
  await act(async () => late.reject(new Error("rejected")));
  expect(mocks.alert).not.toHaveBeenCalled();
  expect(radio("OpenRouter").getAttribute("aria-checked")).toBe("true");
});

it("updates the open provider picker after another device enables, switches and removes dictation", async () => {
  mocks.fetchVoiceConfig
    .mockResolvedValueOnce(NOT_CONFIGURED)
    .mockResolvedValueOnce(OPENAI)
    .mockResolvedValueOnce(OPENROUTER)
    .mockResolvedValueOnce(NOT_CONFIGURED);
  await renderChoice();
  await press(radio("Cloud provider"));
  await publish({ type: "voice.changed" }, 1);
  expect(radio("OpenAI").getAttribute("aria-checked")).toBe("true");
  await press(radio("OpenAI"));
  await act(async () => mocks.inputs.get("OpenAI API key")!("local-draft"));
  await publish({ type: "voice.changed" }, 2);
  expect(container.querySelector("input")).toBeNull();
  expect(radio("OpenRouter").getAttribute("aria-checked")).toBe("true");
  await publish({ type: "voice.changed" }, 3);
  expect(radio("Cloud provider").getAttribute("aria-checked")).toBe("false");
  expect(radio("OpenRouter").getAttribute("aria-checked")).toBe("false");
});

it("reflects remote language changes in the open picker and saves only the speech language", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENAI);
  await renderChoice();
  expect(action("Transcription language").disabled).toBe(true);
  expect(action("Personal dictionary").disabled).toBe(true);
  await settingsChanged(1);
  await press(action("Transcription language"));
  expect(radio("Auto-detect").getAttribute("aria-checked")).toBe("true");
  await settingsChanged(2, { speechLanguage: "fr" });
  expect(radio("French").getAttribute("aria-checked")).toBe("true");
  mocks.patchSettings.mockResolvedValueOnce({ settings: DEFAULT_USER_SETTINGS, cursor: 3 });
  await press(radio("Auto-detect"));
  expect(mocks.patchSettings).toHaveBeenCalledExactlyOnceWith(
    { speechLanguage: "auto" },
    expect.any(AbortSignal),
  );
  expect(action("Transcription language").getAttribute("aria-description")).toBe("Auto-detect");
});

const input = (label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
const type = (label: string, text: string) => act(async () => mocks.inputs.get(label)!(text));

it("keeps the draft across another device's additions and a rejected save, preserving aliases", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENAI);
  const existing = { term: "Café", aliases: ["a,b", "Oh really"] };
  const remote = { term: "Server", aliases: ["serve her"] };
  await renderChoice();
  await settingsChanged(1, { speechCustomWords: [existing] });
  await press(action("Personal dictionary"));
  await press(action("Add word"));
  await type("Word or phrase", "café");
  expect(action("Save").disabled).toBe(true);
  await type("Word or phrase", "Padcode");
  await type("Alias 1", "oh REALLY");
  expect(action("Save").disabled).toBe(true);
  await type("Alias 1", "pad coat");
  await settingsChanged(2, { speechCustomWords: [remote, existing] });
  expect(input("Word or phrase")?.value).toBe("Padcode");
  mocks.patchSettings.mockRejectedValueOnce(new Error("offline"));
  await press(action("Save"));
  expect(mocks.alert).toHaveBeenCalledOnce();
  expect(input("Alias 1")?.value).toBe("pad coat");
  const speechCustomWords = [remote, existing, { term: "Padcode", aliases: ["pad coat"] }];
  mocks.patchSettings.mockResolvedValueOnce({
    settings: { ...DEFAULT_USER_SETTINGS, speechCustomWords },
    cursor: 3,
  });
  await press(action("Save"));
  expect(mocks.patchSettings).toHaveBeenLastCalledWith(
    { speechCustomWords },
    expect.any(AbortSignal),
  );
  expect(action("Padcode").getAttribute("aria-description")).toBe("pad coat");
  await press(action("Café"));
  expect(input("Alias 1")?.value).toBe("a,b");
  await type("Word or phrase", "Coffee");
  await settingsChanged(4, { speechCustomWords: [remote, { ...existing, aliases: ["new"] }] });
  expect(action("Save").disabled).toBe(true);
  expect(input("Word or phrase")?.value).toBe("Coffee");
  await act(async () => signIn("user-2"));
  expect(input("Word or phrase")).toBeNull();
});

it("edits a word after reordering, preserves punctuation, and removes only its own entry", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(OPENAI);
  const existing = { term: "Padcode", aliases: ["a,b", "pad coat"] };
  const other = { term: "Server", aliases: [] };
  await renderChoice();
  await settingsChanged(1, { speechCustomWords: [existing] });
  await press(action("Personal dictionary"));
  await press(action("Padcode"));
  await type("Alias 2", "");
  await settingsChanged(2, { speechCustomWords: [other, existing] });
  const speechCustomWords = [other, { term: "Padcode", aliases: ["a,b"] }];
  mocks.patchSettings.mockResolvedValueOnce({
    settings: { ...DEFAULT_USER_SETTINGS, speechCustomWords },
    cursor: 3,
  });
  await press(action("Save"));
  expect(mocks.patchSettings).toHaveBeenCalledExactlyOnceWith(
    { speechCustomWords },
    expect.any(AbortSignal),
  );
  await press(action("Padcode"));
  mocks.patchSettings.mockResolvedValueOnce({
    settings: { ...DEFAULT_USER_SETTINGS, speechCustomWords: [other] },
    cursor: 4,
  });
  await press(action("Remove"));
  expect(mocks.patchSettings).toHaveBeenLastCalledWith(
    { speechCustomWords: [other] },
    expect.any(AbortSignal),
  );
  expect(action("Padcode")).toBeUndefined();
});

it("keeps the sheet open and reports a key the API rejects", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(NOT_CONFIGURED);
  mocks.saveVoiceConfig.mockRejectedValue(new Error("invalid_voice_config"));
  await renderChoice();

  await press(radio("Cloud provider"));
  await press(radio("Grok Voice Transcribe"));
  await act(async () => mocks.inputs.get("Grok Voice Transcribe API key")!("xai-test-key"));
  await press(action("Save and enable"));

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith(
    {
      provider: "xai",
      apiKey: "xai-test-key",
    },
    expect.any(AbortSignal),
  );
  expect(mocks.alert).toHaveBeenCalledOnce();
  expect(container.querySelector('section[aria-label="Grok Voice Transcribe"]')).not.toBeNull();
});
