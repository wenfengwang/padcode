import { RegistryContext } from "@effect/atom-react";
import type { VoiceConfig, VoiceConfigInput } from "@t3tools/padcode-api/contract/voice";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    fetchVoiceConfig: vi.fn<() => Promise<VoiceConfig>>(),
    saveVoiceConfig: vi.fn<(input: VoiceConfigInput) => Promise<VoiceConfig>>(),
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
  fetchVoiceConfig: mocks.fetchVoiceConfig,
  saveVoiceConfig: mocks.saveVoiceConfig,
  deleteVoiceConfig: mocks.deleteVoiceConfig,
  fetchVoiceModels: mocks.fetchVoiceModels,
  toPadcodeApiError: (cause: unknown) => cause,
}));
vi.mock("../../state/padcodeAuthState", async () => {
  const { Atom } = await import("effect/reactivity");
  return { padcodeUserIdAtom: Atom.make<string | null>(null) };
});
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: (request: { onConfirm: () => void }) => request.onConfirm(),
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

import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import { CloudVoiceChoice } from "./CloudVoiceSection";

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
};
const OPENROUTER: VoiceConfig = {
  configured: true,
  provider: "openrouter",
  model: "openai/whisper-1",
  maskedKey: "••••wxyz",
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  mocks.inputs.clear();
  mocks.alert.mockReset();
  mocks.fetchVoiceConfig.mockReset();
  mocks.saveVoiceConfig.mockReset();
  mocks.deleteVoiceConfig.mockReset();
  mocks.fetchVoiceModels.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

function Choice() {
  const [open, setOpen] = useState(false);
  return <CloudVoiceChoice open={open} onOpenChange={setOpen} />;
}

async function renderChoice() {
  const registry = AtomRegistry.make();
  registry.set(padcodeUserIdAtom as Atom.Writable<string | null>, "user-1");
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Choice />
      </RegistryContext>,
    ),
  );
}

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

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith({
    provider: "openai",
    apiKey: "sk-test-key-1234",
  });
  expect(mocks.fetchVoiceConfig).toHaveBeenCalledTimes(2);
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
  mocks.saveVoiceConfig.mockResolvedValue({ ...OPENROUTER, model: "mistralai/voxtral-small" });
  await renderChoice();
  expect(radio("Cloud provider").getAttribute("aria-description")).toBe(
    "OpenRouter · openai/whisper-1",
  );

  await press(radio("Cloud provider"));
  await press(radio("OpenRouter"));
  expect(mocks.fetchVoiceModels).toHaveBeenCalledOnce();
  await press(radio("Voxtral Small"));
  await press(action("Save"));

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith({
    provider: "openrouter",
    model: "mistralai/voxtral-small",
  });
});

it("keeps the sheet open and reports a key the API rejects", async () => {
  mocks.fetchVoiceConfig.mockResolvedValue(NOT_CONFIGURED);
  mocks.saveVoiceConfig.mockRejectedValue(new Error("invalid_voice_config"));
  await renderChoice();

  await press(radio("Cloud provider"));
  await press(radio("Grok Voice Transcribe"));
  await act(async () => mocks.inputs.get("Grok Voice Transcribe API key")!("xai-test-key"));
  await press(action("Save and enable"));

  expect(mocks.saveVoiceConfig).toHaveBeenCalledExactlyOnceWith({
    provider: "xai",
    apiKey: "xai-test-key",
  });
  expect(mocks.alert).toHaveBeenCalledOnce();
  expect(container.querySelector('section[aria-label="Grok Voice Transcribe"]')).not.toBeNull();
});
