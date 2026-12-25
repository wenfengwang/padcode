import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SettingsAt } from "~/padcodeApi";

const persistenceMocks = vi.hoisted(() => ({
  getClientSettings: vi.fn<() => Promise<ClientSettings | null>>(),
  setClientSettings: vi.fn<(settings: ClientSettings) => Promise<void>>(),
}));

vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ persistence: persistenceMocks }),
}));

const patchSettings = vi.hoisted(() =>
  vi.fn<(patch: SettingsPatch) => Promise<SettingsAt>>(() => new Promise<never>(() => {})),
);
vi.mock(import("~/padcodeApi"), async (original) => ({ ...(await original()), patchSettings }));

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  ensureClientSettingsHydrated,
  getClientSettings,
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  persistClientSettingsUpdate,
  toggleModelFavorite,
  updateModelPreferences,
  updateSettings,
} from "./useSettings";
import { toastManager } from "~/components/ui/toast";
import {
  __setUserSettingsForTests,
  __userSettingsSavedForTests,
  readUserSettings,
} from "~/state/userSettings";

const DEFAULT_USER_SETTINGS = Schema.decodeSync(Settings)({});

beforeEach(() => {
  patchSettings.mockReset();
  persistenceMocks.getClientSettings.mockReset().mockResolvedValue(null);
  persistenceMocks.setClientSettings.mockReset().mockResolvedValue(undefined);
  __resetClientSettingsPersistenceForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("client settings hydration", () => {
  const savedSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: true };
  const voiceMicrophone = "usb-mic";
  const complete = (current: ClientSettings) => ({ ...current, voiceMicrophone });

  it("rejects completion after a failed read and preserves saved preferences on retry", async () => {
    const failure = new Error("storage unavailable");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    persistenceMocks.getClientSettings
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(savedSettings);

    await expect(persistClientSettingsUpdate(complete)).rejects.toBe(failure);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);

    const completedSettings = { ...savedSettings, voiceMicrophone };
    await expect(persistClientSettingsUpdate(complete)).resolves.toEqual(completedSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith(completedSettings);
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledTimes(2);
  });

  it("holds patches until a pending read supplies the saved preferences", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    persistenceMocks.getClientSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const persisted = new Promise<ClientSettings>((resolve) => {
      persistenceMocks.setClientSettings.mockImplementationOnce(async (settings) => {
        resolve(settings);
      });
    });

    const hydration = ensureClientSettingsHydrated();
    persistClientSettingsPatch({ speechStreaming: false });
    expect(getClientSettings()).toBe(DEFAULT_CLIENT_SETTINGS);
    expect(persistenceMocks.setClientSettings).not.toHaveBeenCalled();

    finishRead(savedSettings);
    await hydration;
    await expect(persisted).resolves.toEqual({ ...savedSettings, speechStreaming: false });
    expect(persistenceMocks.getClientSettings).toHaveBeenCalledOnce();
  });

  it("preserves patch order across hydration and a blocked completion write", async () => {
    let finishRead!: (settings: ClientSettings) => void;
    const read = new Promise<ClientSettings>((resolve) => {
      finishRead = resolve;
    });
    persistenceMocks.getClientSettings.mockReturnValue(read);
    let finishCompletionWrite!: () => void;
    const blockedWrite = new Promise<void>((resolve) => {
      finishCompletionWrite = resolve;
    });
    let signalCompletionWrite!: () => void;
    const completionWriteStarted = new Promise<void>((resolve) => {
      signalCompletionWrite = resolve;
    });
    let durableSettings: ClientSettings = savedSettings;
    const persist = vi
      .fn<(settings: ClientSettings) => Promise<void>>()
      .mockImplementationOnce(async (settings) => {
        signalCompletionWrite();
        await blockedWrite;
        durableSettings = settings;
      })
      .mockImplementation(async (settings) => {
        durableSettings = settings;
      });

    const completion = persistClientSettingsUpdate(complete, persist);
    persistClientSettingsPatch({ speechStreaming: false }, persist);
    finishRead(savedSettings);
    await completionWriteStarted;
    persistClientSettingsPatch({ speechStreaming: true }, persist);
    const finalWrite = persistClientSettingsUpdate((current) => current, persist);

    finishCompletionWrite();
    await completion;
    await finalWrite;

    const expected = { ...savedSettings, voiceMicrophone, speechStreaming: true };
    expect(getClientSettings()).toEqual(expected);
    expect(durableSettings).toEqual(expected);
  });
});

describe("persistClientSettingsPatch", () => {
  it("does not import a previous device dictionary into a fresh account", async () => {
    persistenceMocks.getClientSettings.mockResolvedValue({
      ...DEFAULT_CLIENT_SETTINGS,
      speechLanguage: "fr",
      speechCustomWords: [{ term: "Private", aliases: [] }],
    });
    await ensureClientSettingsHydrated();
    expect(getClientSettings()).toMatchObject({ speechLanguage: "auto", speechCustomWords: [] });
    await persistClientSettingsPatch({ voiceMicrophone: "usb" });
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it("saves only personal speech preferences to the account and reports a failed save", async () => {
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const speechCustomWords = [{ term: "Padcode", aliases: ["pad coat"] }];
    const speech = { speechLanguage: "fr", speechCustomWords };
    patchSettings.mockResolvedValueOnce({
      settings: { ...DEFAULT_USER_SETTINGS, ...speech },
      cursor: 1,
    });
    await persistClientSettingsPatch({
      ...speech,
      voiceMicrophone: "usb",
      speechSilenceFiltering: false,
    });
    expect(patchSettings).toHaveBeenCalledExactlyOnceWith(speech, expect.any(AbortSignal));
    expect(persistenceMocks.setClientSettings).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_CLIENT_SETTINGS,
      voiceMicrophone: "usb",
      speechSilenceFiltering: false,
    });
    patchSettings.mockRejectedValueOnce(new Error("offline"));
    await persistClientSettingsPatch({ speechLanguage: "auto", speechCustomWords: [] });
    expect(getClientSettings()).toMatchObject(speech);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
  });

  it("waits for settings writes in request order", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    let finishFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    persistenceMocks.setClientSettings.mockImplementationOnce(() => {
      markFirstStarted();
      return new Promise<void>((resolve) => {
        finishFirst = resolve;
      });
    });

    const firstSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotFlash: false };
    const secondSettings = { ...firstSettings, snapShotPlaySound: false };
    const first = persistClientSettingsPatch({ snapShotFlash: false });
    await firstStarted;
    const second = persistClientSettingsPatch({ snapShotPlaySound: false });

    expect(persistenceMocks.setClientSettings).toHaveBeenCalledTimes(1);
    expect(getClientSettings()).toEqual(secondSettings);
    finishFirst();
    await Promise.all([first, second]);

    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(1, firstSettings);
    expect(persistenceMocks.setClientSettings).toHaveBeenNthCalledWith(2, secondSettings);
  });

  // regression: #35010 a save in one tab reverted settings another tab saved after it loaded
  it("keeps a setting another tab saved after this tab loaded", async () => {
    vi.stubGlobal("window", new EventTarget());
    try {
      await ensureClientSettingsHydrated();
      const otherTabSettings = { ...DEFAULT_CLIENT_SETTINGS, snapShotEnabled: true };
      persistenceMocks.getClientSettings.mockResolvedValue(otherTabSettings);
      window.dispatchEvent(
        Object.assign(new Event("storage"), { key: "t3code:client-settings:v1" }),
      );

      await persistClientSettingsPatch({ speechStreaming: false });

      expect(persistenceMocks.setClientSettings).toHaveBeenLastCalledWith({
        ...otherTabSettings,
        speechStreaming: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("persistClientSettingsUpdate", () => {
  it("publishes the update only after persistence succeeds", async () => {
    let finishPersistence!: () => void;
    const persistence = new Promise<void>((resolve) => {
      finishPersistence = resolve;
    });
    const setClientSettings = vi.fn(() => persistence);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    const pending = persistClientSettingsUpdate(
      (current) => ({
        ...current,
        snapShotEnabled: true,
      }),
      setClientSettings,
    );

    expect(getClientSettings().timestampFormat).toBe(DEFAULT_CLIENT_SETTINGS.timestampFormat);
    finishPersistence();
    await expect(pending).resolves.toMatchObject({ snapShotEnabled: true });
    expect(getClientSettings().snapShotEnabled).toBe(true);
  });

  it("preserves an optimistic write made while an awaited update persists", async () => {
    let finishFirstPersistence!: () => void;
    let durableSettings = DEFAULT_CLIENT_SETTINGS;
    const firstPersistence = new Promise<void>((resolve) => {
      finishFirstPersistence = resolve;
    });
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockImplementationOnce((settings) =>
        firstPersistence.then(() => {
          durableSettings = settings;
        }),
      )
      .mockImplementation(async (settings) => {
        durableSettings = settings;
      });
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const importedProfile = { id: "profile-import", name: "Imported", kind: "persistent" as const };

    const pending = persistClientSettingsUpdate(
      (current) => ({
        ...current,
        browserProfiles: [...current.browserProfiles, importedProfile],
      }),
      persist,
    );
    await Promise.resolve();
    const patch = persistClientSettingsPatch({ speechStreaming: false }, persist);
    finishFirstPersistence();
    await Promise.all([pending, patch]);

    expect(persist).toHaveBeenCalledTimes(3);
    expect(persist.mock.calls[1]?.[0]).toMatchObject({
      speechStreaming: false,
    });
    expect(persist.mock.calls[1]?.[0].browserProfiles).toContainEqual(importedProfile);
    expect(durableSettings.speechStreaming).toBe(false);
    expect(durableSettings.browserProfiles).toContainEqual(importedProfile);
    expect(getClientSettings().speechStreaming).toBe(false);
    expect(getClientSettings().browserProfiles).toContainEqual(importedProfile);
  });
});

describe("mergeEnvironmentSettings", () => {
  it("keeps server settlement settings when legacy client data contains retired keys", () => {
    const serverSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarAutoSettleAfterDays: 14,
      sidebarAutoSettleOnMerge: false,
    };
    const legacyClientSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarAutoSettleAfterDays: 1,
      sidebarAutoSettleOnMerge: true,
    };

    const settings = mergeEnvironmentSettings(serverSettings, legacyClientSettings);

    expect(settings.sidebarAutoSettleAfterDays).toBe(14);
    expect(settings.sidebarAutoSettleOnMerge).toBe(false);
  });
});

describe("updateSettings", () => {
  it("saves the keys Padcode keeps and reports the ones it does not", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    patchSettings.mockImplementation(async (patch) => ({
      settings: { ...DEFAULT_USER_SETTINGS, ...patch } as Settings,
      cursor: 1,
    }));
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const onFailed = vi.fn();
    const snoozePresets = [{ kind: "after", minutes: 30 }] as const;

    updateSettings(
      { snoozePresets, browserLinkTarget: "app", autoResumeLimitedThreads: false },
      { onFailed },
    );
    expect(readUserSettings().snoozePresets).toEqual(snoozePresets);
    expect(getClientSettings().browserLinkTarget).toBe("app");
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
    expect(onFailed).not.toHaveBeenCalled();

    updateSettings({ autoResumeLimitedThreads: false }, { onFailed });
    expect(onFailed).toHaveBeenCalledOnce();
    await __userSettingsSavedForTests();
    expect(patchSettings).toHaveBeenCalledOnce();
    expect(patchSettings).toHaveBeenCalledWith({ snoozePresets }, expect.any(AbortSignal));
  });
});

describe("device setting persistence", () => {
  it("keeps a device setting unsaved after a failed save and preserves preferences on retry", async () => {
    const failure = new Error("disk full");
    const persist = vi
      .fn<(settings: typeof DEFAULT_CLIENT_SETTINGS) => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const existingSettings = {
      ...DEFAULT_CLIENT_SETTINGS,
      snapShotEnabled: true,
      favorites: [
        {
          provider: ProviderInstanceId.make("codex_work"),
          model: "gpt-5.6",
        },
      ],
    };
    __setClientSettingsForTests(existingSettings);
    const voiceMicrophone = "usb-mic";
    const complete = (current: typeof DEFAULT_CLIENT_SETTINGS) => ({
      ...current,
      voiceMicrophone,
    });

    await expect(persistClientSettingsUpdate(complete, persist)).rejects.toBe(failure);
    expect(getClientSettings()).toBe(existingSettings);
    expect(getClientSettings().voiceMicrophone).toBe("");

    const completedSettings = { ...existingSettings, voiceMicrophone };
    await expect(persistClientSettingsUpdate(complete, persist)).resolves.toEqual(
      completedSettings,
    );
    expect(getClientSettings()).toEqual(completedSettings);
    expect(persist).toHaveBeenLastCalledWith(completedSettings);
  });
});

it("uses the environment's model preferences after migration, including empty lists", () => {
  const client = {
    ...DEFAULT_CLIENT_SETTINGS,
    favorites: [{ provider: ProviderInstanceId.make("codex_work"), model: "old" }],
    providerModelPreferences: { codex_work: { hiddenModels: ["old"], modelOrder: [] } },
  };
  expect(mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, client).favorites).toEqual(
    client.favorites,
  );
  const merged = mergeEnvironmentSettings(
    { ...DEFAULT_SERVER_SETTINGS, favorites: [], providerModelPreferences: {} },
    client,
  );
  expect(merged.favorites).toEqual([]);
  expect(merged.providerModelPreferences).toEqual({});
});

describe("model preferences", () => {
  const provider = ProviderInstanceId.make("claude-code");
  let stored: Settings;
  let cursor: number;
  const save = (patch: SettingsPatch): SettingsAt => {
    stored = { ...stored, ...patch } as Settings;
    cursor += 1;
    return { settings: stored, cursor };
  };

  beforeEach(() => {
    stored = DEFAULT_USER_SETTINGS;
    cursor = 0;
    __setUserSettingsForTests({});
    patchSettings.mockImplementation(async (patch) => save(patch));
  });

  it("saves the default model for new threads as the user's setting", async () => {
    const defaultModelSelection = { instanceId: provider, model: "claude-opus-5-5" };
    updateSettings({ defaultModelSelection });
    expect(readUserSettings().defaultModelSelection).toEqual(defaultModelSelection);
    await __userSettingsSavedForTests();
    expect(patchSettings).toHaveBeenLastCalledWith(
      { defaultModelSelection },
      expect.any(AbortSignal),
    );
    expect(readUserSettings().defaultModelSelection).toEqual(defaultModelSelection);
  });

  it("saves favorites as the user's setting and toggles them back", async () => {
    await expect(toggleModelFavorite(provider, "claude-opus-5-5")).resolves.toBe(true);
    expect(patchSettings).toHaveBeenLastCalledWith(
      {
        favorites: [{ provider, model: "claude-opus-5-5" }],
      },
      expect.any(AbortSignal),
    );
    expect(readUserSettings().favorites).toEqual([{ provider, model: "claude-opus-5-5" }]);

    await toggleModelFavorite(provider, "claude-opus-5-5");
    expect(patchSettings).toHaveBeenLastCalledWith({ favorites: [] }, expect.any(AbortSignal));
    expect(readUserSettings().favorites).toEqual([]);
  });

  it("builds a second toggle on the first one before the save replies", async () => {
    let finish!: () => void;
    const replied = new Promise<void>((resolve) => {
      finish = resolve;
    });
    patchSettings.mockImplementationOnce(async (patch) => {
      await replied;
      return save(patch);
    });
    const first = toggleModelFavorite(provider, "claude-opus-5-5");
    const second = toggleModelFavorite(provider, "claude-sonnet-5-5");
    await vi.waitFor(() => expect(patchSettings).toHaveBeenCalledTimes(1));
    expect(readUserSettings().favorites).toHaveLength(2);
    finish();
    await Promise.all([first, second]);
    expect(patchSettings).toHaveBeenCalledTimes(2);
    expect(patchSettings).toHaveBeenLastCalledWith(
      {
        favorites: [
          { provider, model: "claude-opus-5-5" },
          { provider, model: "claude-sonnet-5-5" },
        ],
      },
      expect.any(AbortSignal),
    );
  });

  it("saves hidden models and order per harness without touching favorites", async () => {
    await updateModelPreferences({
      setModelsHidden: [{ provider, model: "claude-haiku-5-5", hidden: true }],
    });
    expect(patchSettings).toHaveBeenLastCalledWith(
      {
        providerModelPreferences: {
          [provider]: { hiddenModels: ["claude-haiku-5-5"], modelOrder: [] },
        },
      },
      expect.any(AbortSignal),
    );
    await updateModelPreferences({
      setProviderModelOrder: { provider, modelOrder: ["claude-sonnet-5-5", "claude-opus-5-5"] },
    });
    expect(readUserSettings().providerModelPreferences).toEqual({
      [provider]: {
        hiddenModels: ["claude-haiku-5-5"],
        modelOrder: ["claude-sonnet-5-5", "claude-opus-5-5"],
      },
    });
    expect(patchSettings.mock.calls.every(([patch]) => !("favorites" in patch))).toBe(true);
  });

  it("unstars a model starred a moment before, while that save is still out", async () => {
    let finish!: () => void;
    const replied = new Promise<void>((resolve) => {
      finish = resolve;
    });
    patchSettings.mockImplementationOnce(async (patch) => {
      await replied;
      return save(patch);
    });
    const star = toggleModelFavorite(provider, "claude-opus-5-5");
    const unstar = toggleModelFavorite(provider, "claude-opus-5-5");
    await vi.waitFor(() => expect(patchSettings).toHaveBeenCalledTimes(1));
    expect(readUserSettings().favorites).toEqual([]);
    finish();
    await Promise.all([star, unstar]);
    expect(patchSettings).toHaveBeenLastCalledWith({ favorites: [] }, expect.any(AbortSignal));
    expect(readUserSettings().favorites).toEqual([]);
  });

  it("drops the change and reports false when the save fails", async () => {
    patchSettings.mockRejectedValueOnce(new Error("offline"));
    await expect(toggleModelFavorite(provider, "claude-opus-5-5")).resolves.toBe(false);
    expect(readUserSettings().favorites).toEqual([]);
  });
});
