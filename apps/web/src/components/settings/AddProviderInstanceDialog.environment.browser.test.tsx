import { EnvironmentId } from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

const actions = vi.hoisted(() => ({
  toast: vi.fn(),
  onOpenChange: vi.fn(),
  canManageProviders: true,
}));
const settingsHooks = vi.hoisted(() => ({
  read: vi.fn(() => ({ providerInstances: {} })),
  mutate: vi.fn(),
  useMutation: vi.fn(),
}));
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: settingsHooks.read as never,
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const hasScope = (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" && scope === "providers:manage" && actions.canManageProviders;
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: actions.toast } };
});
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const remoteEnvironmentId = EnvironmentId.make("remote-device");

const dialog = () => (
  <AddProviderInstanceDialog
    open
    environmentId={remoteEnvironmentId}
    environmentLabel="Remote device"
    onOpenChange={actions.onOpenChange}
  />
);
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
const click = (label: string) => act(async () => button(label).click());
const input = (selector: string) => {
  const found = document.querySelector<HTMLInputElement>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
async function type(selector: string, value: string) {
  await userEvent.fill(input(selector), value);
  await act(async () => input(selector).blur());
}

async function preparePaddockInstance() {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(dialog()));
  await click("Next");
  await type("#add-provider-label", "Work");
  await click("Next");
  stack.move();
  return screen;
}

function setup() {
  actions.canManageProviders = true;
  actions.toast.mockReset();
  actions.onOpenChange.mockReset();
  settingsHooks.read.mockReset().mockReturnValue({ providerInstances: {} });
  settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
}

describe("AddProviderInstanceDialog environment routing", () => {
  it("chooses an unused identity for another account without replacing configured instances", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: {
        paddock: { driver: "paddock", enabled: true },
        paddock_2: { driver: "paddock", enabled: false },
      },
    });
    await using _screen = await render(dialog());
    await click("Next");
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "paddock_3",
      instance: expect.objectContaining({
        driver: "paddock",
        enabled: true,
        displayName: "Paddock",
      }),
    });
  });

  it("includes the explicitly added default accent color when creating a provider", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Next");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Add accent color for Paddock"]')!
        .click(),
    );
    await click("Add color");
    await click("Next");
    await click("Add instance");

    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "paddock",
      instance: expect.objectContaining({ accentColor: "#2563eb" }),
    });
  });

  it("rejects a queued save after the provider grant is revoked", async () => {
    setup();
    await using screen = await preparePaddockInstance();
    const save = button("Add instance");
    actions.canManageProviders = false;
    // Click before React renders the revoked grant.
    await act(async () => save.click());

    expect(settingsHooks.mutate).not.toHaveBeenCalled();
    expect(actions.toast).not.toHaveBeenCalled();
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    await screen.rerender(dialog());
    expect(button("Add instance").disabled).toBe(true);
  });

  it("advances the identity step on Enter only when the instance ID is valid", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Next");

    await userEvent.fill(input("#add-provider-instance-id"), "bad id!");
    await userEvent.keyboard("{Enter}");
    expect(document.querySelector("#add-provider-instance-id-error")?.textContent).toBeTruthy();
    expect(button("Next")).toBeDefined();

    await userEvent.fill(input("#add-provider-instance-id"), "paddock_work");
    await userEvent.keyboard("{Enter}");
    expect(button("Add instance")).toBeDefined();
  });

  it("derives a fallback instance ID for non-Latin labels and advances to Config", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: { paddock: { driver: "paddock", enabled: true } },
    });
    await using _screen = await render(dialog());
    await click("Next");
    await type("#add-provider-label", "Работа");

    expect(input("#add-provider-instance-id").value).toBe("paddock_2");
    await click("Next");
    expect(document.querySelector("#add-provider-instance-id-error")).toBeNull();
    expect(button("Add instance")).toBeDefined();
  });
});
