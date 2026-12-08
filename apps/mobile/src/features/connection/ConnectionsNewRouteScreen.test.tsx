import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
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

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useNavigation: () => harness.navigation,
}));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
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
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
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
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectedEnvironments: [],
    onSignInWithPaddock: harness.signIn,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("does not show another feature's error as a sign-in failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.pendingConnectionError = "Could not send the message.";
  const form = mountForm();
  try {
    expect(form.el.textContent).not.toContain("Could not send the message.");
    expect(form.el.textContent).toContain(
      "Opens Paddock to sign in, then connects to your workspace on this server.",
    );
  } finally {
    form.unmount();
  }
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

function mountForm() {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<ConnectionsNewRouteScreen />));
  const address = () => el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const setAddress = (v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address(), v);
      address().dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { el, address, submit, setAddress, unmount: () => act(() => root.unmount()) };
}

it("keeps a reopened or unfocused form open when an earlier sign-in succeeds", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  harness.isFocused = true;

  type Outcome = { ok: boolean; error: string | null };
  const firstSignIn = Promise.withResolvers<Outcome>();
  const blurredSignIn = Promise.withResolvers<Outcome>();
  const finish = (d: PromiseWithResolvers<Outcome>) =>
    act(async () => {
      d.resolve({ ok: true, error: null });
      await d.promise;
    });
  harness.signIn
    .mockReturnValueOnce(firstSignIn.promise)
    .mockReturnValueOnce(blurredSignIn.promise)
    .mockResolvedValueOnce({ ok: true, error: null });

  const first = mountForm();
  let second: ReturnType<typeof mountForm> | undefined;
  try {
    first.setAddress("ade.paddockai.dev");
    act(() => first.submit().click());
    first.unmount();

    second = mountForm();
    second.setAddress("code.paddockai.dev");
    await finish(firstSignIn);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.navigation.dispatch).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.address().value).toBe("code.paddockai.dev");

    act(() => second!.submit().click());
    harness.isFocused = false;
    await finish(blurredSignIn);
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

it("signs in with Paddock", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  harness.isFocused = true;
  harness.signIn
    .mockResolvedValueOnce({ ok: false, error: "The server did not accept the sign-in." })
    .mockResolvedValueOnce({ ok: false, error: null, cancelled: true })
    .mockResolvedValueOnce({ ok: true, error: null });

  const form = mountForm();
  try {
    const signInButton = () =>
      form.el.querySelector<HTMLButtonElement>('button[aria-label="Sign in with Paddock"]')!;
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
  } finally {
    form.unmount();
  }
});

it("signs in once per tap and unlocks the form when the sign-in throws", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  harness.isFocused = true;
  const pending = Promise.withResolvers<never>();
  harness.signIn.mockReturnValueOnce(pending.promise);

  const form = mountForm();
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
