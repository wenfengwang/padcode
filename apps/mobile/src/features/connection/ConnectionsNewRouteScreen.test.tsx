import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    signIn: vi.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-label={label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./paddockSignIn", () => ({ PADDOCK_SERVER_ADDRESS: "code.paddockai.dev" }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSignInWithPaddock: harness.signIn,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("does not show another feature's error as a pairing failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
  expect(container.textContent).not.toContain("Could not send the message.");
  choosePairing(container);

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain("For machines on your local network or tailnet.");

  act(() => root.unmount());
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    choosePairing(container);
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

function choosePairing(container: HTMLElement) {
  act(() =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Pair with a code"]')!.click(),
  );
}

function mountForm(options: { readonly pairing: boolean } = { pairing: true }) {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
  if (options.pairing) choosePairing(el);
  const address = () => el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const setAddress = (v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address(), v);
      address().dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { el, address, submit, setAddress, unmount: () => act(() => root.unmount()) };
}

it("keeps a reopened or unfocused form open when an earlier pairing succeeds", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;

  type Outcome = { ok: boolean; error: string | null };
  const firstPairing = Promise.withResolvers<Outcome>();
  const blurredPairing = Promise.withResolvers<Outcome>();
  const finish = (d: PromiseWithResolvers<Outcome>) =>
    act(async () => {
      d.resolve({ ok: true, error: null });
      await d.promise;
    });
  harness.connectPress
    .mockReturnValueOnce(firstPairing.promise)
    .mockReturnValueOnce(blurredPairing.promise)
    .mockResolvedValueOnce({ ok: true, error: null });

  const first = mountForm();
  let second: ReturnType<typeof mountForm> | undefined;
  try {
    first.setAddress("http://100.82.53.91:3773");
    act(() => first.submit().click());
    first.unmount();

    second = mountForm();
    second.setAddress("http://100.82.53.92:3773");
    await finish(firstPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.navigation.dispatch).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.address().value).toBe("http://100.82.53.92:3773");

    act(() => second!.submit().click());
    harness.isFocused = false;
    await finish(blurredPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.submit().disabled).toBe(false);

    harness.isFocused = true;
    await act(async () => second!.submit().click());
    expect(harness.haptics).toHaveBeenCalledWith("success");
    expect(harness.leaveSettingsPage).toHaveBeenCalledWith(
      harness.navigation,
      false,
      "SettingsEnvironments",
    );
  } finally {
    first.unmount();
    second?.unmount();
  }
});

it("signs in with Paddock by default and opens the pairing form on request", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;
  harness.signIn
    .mockResolvedValueOnce({ ok: false, error: "The server did not accept the sign-in." })
    .mockResolvedValueOnce({ ok: false, error: null, cancelled: true })
    .mockResolvedValueOnce({ ok: true, error: null });

  const form = mountForm({ pairing: false });
  try {
    const signInButton = () =>
      form.el.querySelector<HTMLButtonElement>('button[aria-label="Sign in with Paddock"]')!;
    expect(form.el.querySelector('input[aria-label="Code"]')).toBeNull();
    expect(form.address().value).toBe("code.paddockai.dev");
    expect(signInButton().disabled).toBe(false);

    form.setAddress("");
    expect(form.submit().disabled).toBe(true);
    expect(signInButton().disabled).toBe(true);

    form.setAddress("ade.paddockai.dev");
    await act(async () => signInButton().click());
    expect(harness.signIn).toHaveBeenLastCalledWith("ade.paddockai.dev");
    expect(form.el.textContent).toContain("The server did not accept the sign-in.");
    expect(harness.haptics).toHaveBeenLastCalledWith("error");

    harness.haptics.mockClear();
    await act(async () => form.submit().click());
    expect(form.el.textContent).not.toContain("The server did not accept the sign-in.");
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();

    await act(async () => form.submit().click());
    expect(harness.signIn).toHaveBeenCalledTimes(3);
    expect(harness.haptics).toHaveBeenCalledWith("success");
    expect(harness.leaveSettingsPage).toHaveBeenCalledWith(
      harness.navigation,
      false,
      "SettingsEnvironments",
    );

    choosePairing(form.el);
    expect(form.el.querySelector('input[aria-label="Code"]')).not.toBeNull();
  } finally {
    form.unmount();
  }
});

it("signs in once per tap and unlocks the form when the sign-in throws", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;
  const pending = Promise.withResolvers<never>();
  harness.signIn.mockReturnValueOnce(pending.promise);

  const form = mountForm({ pairing: false });
  try {
    const signInButton = () =>
      form.el.querySelector<HTMLButtonElement>('button[aria-label="Sign in with Paddock"]')!;
    form.setAddress("ade.paddockai.dev");
    act(() => {
      form.submit().click();
      signInButton().click();
    });
    expect(harness.signIn).toHaveBeenCalledTimes(1);
    expect(form.submit().disabled).toBe(true);

    await act(async () => {
      pending.reject(new Error("The sign-in sheet is already open."));
      await pending.promise.catch(() => {});
    });
    expect(form.submit().disabled).toBe(false);
    expect(form.el.textContent).toContain("Failed to connect to the server.");
    expect(harness.haptics).toHaveBeenCalledWith("error");
  } finally {
    form.unmount();
  }
});
