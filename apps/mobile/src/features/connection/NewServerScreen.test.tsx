import type { SandboxProviders } from "@t3tools/client-runtime/padcode-servers";
import type { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ProviderList = Pick<SandboxProviders, "providers" | "inUse" | "selected" | "status">;

const harness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const select = vi.fn();
  const reload = vi.fn();
  let list: SandboxProviders = {
    providers: [],
    inUse: [],
    selected: null,
    status: "loading",
    select,
    reload,
  };
  return {
    Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
    navigation: { goBack: vi.fn(), isFocused: vi.fn(() => true) },
    create: vi.fn(),
    userId: "user_a",
    mounts: 0,
    select,
    reload,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => list,
    setList: (next: Partial<ProviderList>) => {
      list = { ...list, ...next };
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("react-native", () => ({ View: harness.Children, Platform: { OS: "ios" } }));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({}) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => harness.navigation }));
vi.mock("@t3tools/client-runtime/padcode-servers", async (importOriginal) => {
  const { useEffect, useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/padcode-servers")>()),
    useSandboxProviders: () => {
      useEffect(() => {
        harness.mounts += 1;
      }, []);
      return useSyncExternalStore(harness.subscribe, harness.read);
    },
  };
});
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: {
    readonly closeAccessibilityLabel?: string;
    readonly onClose?: () => void;
    readonly confirm?: {
      readonly label: string;
      readonly onPress: () => void;
      readonly disabled?: boolean;
      readonly loading?: boolean;
    };
  }) => (
    <>
      <button onClick={props.onClose}>{props.closeAccessibilityLabel}</button>
      {props.confirm ? (
        <button
          disabled={props.confirm.disabled || props.confirm.loading}
          onClick={props.confirm.onPress}
        >
          {props.confirm.label}
        </button>
      ) : null}
    </>
  ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: (props: {
    readonly accessibilityLabel: string;
    readonly value: string;
    readonly editable?: boolean;
    readonly onChangeText: (value: string) => void;
    readonly onSubmitEditing?: () => void;
  }) => (
    <input
      aria-label={props.accessibilityLabel}
      value={props.value}
      disabled={props.editable === false}
      onChange={(event) => props.onChangeText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") props.onSubmitEditing?.();
      }}
    />
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: harness.Children }));
vi.mock("../../components/ui/ListSection", () => ({
  ListSection: (props: {
    readonly title?: string;
    readonly footer?: string;
    readonly children: ReactNode;
  }) => (
    <section aria-label={props.title}>
      {props.children}
      {props.footer ? <p>{props.footer}</p> : null}
    </section>
  ),
}));
vi.mock("../../components/ui/ListRowLayout", () => ({
  ListRowLayout: (props: { readonly label: string }) => <p>{props.label}</p>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: {
    readonly label: string;
    readonly disabled?: boolean;
    readonly onPress: () => void;
  }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../components/ui/ErrorBanner", () => ({
  ErrorBanner: (props: { readonly message: string }) => <p role="alert">{props.message}</p>,
}));
vi.mock("../../components/ui/RowPressable", () => ({
  RowPressable: (props: {
    readonly accessibilityLabel: string;
    readonly accessibilityState: { readonly checked: boolean };
    readonly disabled?: boolean;
    readonly onPress: () => void;
    readonly children: ReactNode;
  }) => (
    <button
      role="radio"
      aria-label={props.accessibilityLabel}
      aria-checked={props.accessibilityState.checked}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
}));
vi.mock("../../components/ui/RadioIndicator", () => ({ RadioIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../state/agentCommands", () => ({ createAgentOn: harness.create }));
vi.mock("../../state/padcodeAuthState", () => ({
  usePadcodeAuth: () => ({ status: "signedIn", me: { userId: harness.userId } }),
}));

import { PadcodeApiError } from "../../padcodeApi";
import { NewServerScreen } from "./NewServerScreen";

const provider = (
  id: string,
  name: string,
  extra: Partial<SandboxProviderOption> = {},
): SandboxProviderOption => ({
  id,
  name,
  kind: "e2b",
  scope: "project",
  default: false,
  inUse: false,
  ...extra,
});
const builtin = provider("e2b", "e2b", { scope: "deployment", default: true });
const sameName = provider("sbp_01", "e2b");
const ssh = provider("sbp_02", "ssh-box", { kind: "ssh" });

const refused = (code: string) =>
  AsyncResult.failure(
    Cause.fail(new PadcodeApiError({ status: 409, code, message: `Paddock refused: ${code}` })),
  );

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  harness.userId = "user_a";
  harness.mounts = 0;
  harness.setList({
    providers: [builtin, sameName, ssh],
    inUse: [],
    selected: builtin,
    status: "ready",
  });
  const el = document.createElement("div");
  const root = createRoot(el);
  let mounted = true;
  const button = (text: string) =>
    [...el.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  const name = () => el.querySelector<HTMLInputElement>('input[aria-label="Server name"]')!;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    act(() => root.unmount());
  };
  return {
    el,
    name,
    button,
    show: () => act(() => root.render(<NewServerScreen />)),
    type: (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          name(),
          value,
        );
        name().dispatchEvent(new Event("input", { bubbles: true }));
      }),
    enter: () =>
      act(() => {
        name().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }),
    press: (text: string) => act(async () => button(text)!.click()),
    rows: (section?: string) => [
      ...el.querySelectorAll<HTMLButtonElement>(
        section ? `section[aria-label="${section}"] button[role="radio"]` : 'button[role="radio"]',
      ),
    ],
    alerts: () => [...el.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent),
    unmount,
    [Symbol.dispose]: unmount,
  };
}

it("creates the server once on the chosen provider and closes, after showing a failed attempt", async () => {
  using screen = setup();
  await screen.show();
  expect(screen.rows().map((row) => row.getAttribute("aria-label"))).toEqual([
    "e2b, Default",
    "e2b, sbp_01",
    "ssh-box",
  ]);
  expect(screen.button("Create server")!.disabled).toBe(true);

  screen.type("  Build box ");
  harness.create.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new PadcodeApiError({
          status: 502,
          code: "paddock_unavailable",
          message: "Paddock did not answer",
        }),
      ),
    ),
  );
  await screen.press("Create server");
  expect(harness.create).toHaveBeenLastCalledWith("Build box", "e2b");
  expect(screen.alerts()).toEqual(["Paddock did not answer"]);
  screen.type("Build box");
  expect(screen.alerts()).toEqual([]);

  const created = Promise.withResolvers<unknown>();
  harness.create.mockReturnValueOnce(created.promise);
  act(() => {
    screen.button("Create server")!.click();
    screen.name().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(harness.create).toHaveBeenCalledTimes(2);
  expect(screen.button("Create server")!.disabled).toBe(true);
  expect(screen.name().disabled).toBe(true);
  expect(screen.rows().every((row) => row.disabled)).toBe(true);
  expect(harness.navigation.goBack).not.toHaveBeenCalled();

  await act(async () => {
    created.resolve(AsyncResult.success("agt_new"));
    await created.promise;
  });
  expect(harness.navigation.goBack).toHaveBeenCalledOnce();
});

it.each([
  ["sandbox_provider_in_use", "This sandbox provider is already in use."],
  ["sandbox_provider_unavailable", "This sandbox provider is unavailable."],
])(
  "keeps the name and the chosen provider on %s, offering a refresh or another provider",
  async (code, message) => {
    using screen = setup();
    harness.setList({ selected: ssh });
    await screen.show();
    screen.type("Build box");
    harness.create.mockResolvedValueOnce(refused(code));
    await screen.press("Create server");
    expect(harness.create).toHaveBeenLastCalledWith("Build box", "sbp_02");
    expect(screen.alerts()).toEqual([message]);
    expect(screen.name().value).toBe("Build box");
    expect(screen.rows()[2]!.getAttribute("aria-checked")).toBe("true");
    expect(harness.select).not.toHaveBeenCalled();
    expect(screen.button("Create server")!.disabled).toBe(false);

    screen.type("Build box 2");
    expect(screen.alerts()).toEqual([message]);
    act(() => screen.rows()[0]!.click());
    expect(harness.select).toHaveBeenCalledExactlyOnceWith("e2b");
    expect(screen.alerts()).toEqual([]);

    harness.create.mockResolvedValueOnce(refused(code));
    await screen.press("Create server");
    expect(screen.alerts()).toEqual([message]);
    await screen.press("Refresh");
    expect(harness.reload).toHaveBeenCalledOnce();
    expect(screen.alerts()).toEqual([]);

    act(() =>
      harness.setList({
        providers: [builtin, sameName],
        inUse: [{ ...ssh, inUse: true }],
        selected: null,
      }),
    );
    expect(
      screen.rows("Not available").map((row) => [row.getAttribute("aria-label"), row.disabled]),
    ).toEqual([["ssh-box, In use", true]]);
    expect(screen.name().value).toBe("Build box 2");
    expect(screen.button("Create server")!.disabled).toBe(true);
    expect(harness.navigation.goBack).not.toHaveBeenCalled();
  },
);

it("lists instances in use apart and disabled, and offers a refresh rather than an empty list when all are in use", async () => {
  using screen = setup();
  const office = provider("sbp_03", "Office", { kind: "ssh", inUse: true });
  const twin = provider("sbp_04", "ssh-box", { kind: "ssh", default: true, inUse: true });
  harness.setList({ providers: [builtin, ssh], inUse: [office, twin] });
  await screen.show();
  const labels = (section: string) =>
    screen.rows(section).map((row) => [row.getAttribute("aria-label"), row.disabled]);
  expect(labels("Sandbox provider")).toEqual([
    ["e2b, Default", false],
    ["ssh-box, sbp_02", false],
  ]);
  expect(labels("Not available")).toEqual([
    ["Office, In use", true],
    ["ssh-box, In use, sbp_04", true],
  ]);

  act(() => harness.setList({ providers: [], inUse: [office, twin], selected: null }));
  screen.type("Build box");
  expect(screen.rows()).toHaveLength(2);
  expect(labels("Not available")).toEqual([
    ["Office, In use", true],
    ["ssh-box, In use", true],
  ]);
  expect(screen.el.textContent).not.toContain("No sandbox providers available");
  expect(screen.button("Create server")!.disabled).toBe(true);
  screen.enter();
  expect(harness.create).not.toHaveBeenCalled();
  await screen.press("Refresh");
  expect(harness.reload).toHaveBeenCalledOnce();
});

it("creates nothing until the providers are ready and one is chosen, and retries a failed or empty list", async () => {
  using screen = setup();
  harness.setList({ providers: [], selected: null, status: "loading" });
  await screen.show();
  screen.type("Build box");
  expect(screen.el.textContent).toContain("Loading…");
  expect(screen.button("Create server")!.disabled).toBe(true);

  act(() => harness.setList({ status: "error" }));
  expect(screen.el.textContent).toContain("Could not load sandbox providers");
  expect(screen.button("Create server")!.disabled).toBe(true);
  await screen.press("Retry");
  expect(harness.reload).toHaveBeenCalledOnce();

  act(() => harness.setList({ status: "ready" }));
  expect(screen.el.textContent).toContain("No sandbox providers available");
  expect(screen.button("Create server")!.disabled).toBe(true);
  await screen.press("Retry");
  expect(harness.reload).toHaveBeenCalledTimes(2);

  act(() => harness.setList({ providers: [builtin, ssh] }));
  expect(screen.el.textContent).toContain("Select a sandbox provider");
  expect(screen.button("Create server")!.disabled).toBe(true);

  act(() => harness.setList({ selected: ssh, status: "loading" }));
  expect(screen.rows()).toHaveLength(2);
  expect(screen.rows().every((row) => row.disabled)).toBe(true);
  expect(screen.button("Create server")!.disabled).toBe(true);
  screen.enter();
  expect(harness.create).not.toHaveBeenCalled();

  act(() => harness.setList({ status: "ready" }));
  expect(screen.button("Create server")!.disabled).toBe(false);
});

it("drops a create that settles after the account changes, the form closes or it unmounts", async () => {
  using screen = setup();
  await screen.show();
  expect(harness.mounts).toBe(1);
  screen.type("Build box");
  const before = Promise.withResolvers<unknown>();
  harness.create.mockReturnValueOnce(before.promise);
  await screen.press("Create server");

  harness.userId = "user_b";
  await screen.show();
  expect(harness.mounts).toBe(2);
  expect(screen.name().value).toBe("");
  expect(screen.name().disabled).toBe(false);
  await act(async () => {
    before.resolve(refused("sandbox_provider_in_use"));
    await before.promise;
  });
  expect(screen.alerts()).toEqual([]);

  screen.type("Build box");
  const closing = Promise.withResolvers<unknown>();
  harness.create.mockReturnValueOnce(closing.promise);
  await screen.press("Create server");
  harness.navigation.isFocused.mockReturnValueOnce(false);
  await act(async () => {
    closing.resolve(AsyncResult.success("agt_new"));
    await closing.promise;
  });
  expect(harness.navigation.goBack).not.toHaveBeenCalled();

  harness.userId = "user_c";
  await screen.show();
  screen.type("Build box");
  const unmounted = Promise.withResolvers<unknown>();
  harness.create.mockReturnValueOnce(unmounted.promise);
  await screen.press("Create server");
  screen.unmount();
  await act(async () => {
    unmounted.resolve(AsyncResult.success("agt_new"));
    await unmounted.promise;
  });
  expect(harness.navigation.goBack).not.toHaveBeenCalled();
});
