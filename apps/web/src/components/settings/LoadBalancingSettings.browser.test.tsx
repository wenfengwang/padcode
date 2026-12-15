import { type ClientSettings, EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { act, render } from "../../../test/render";

vi.mock(import("./EnvironmentRow"), async (original) => ({
  ...(await original()),
  EnvironmentTransportLabel: () => "Paddock",
}));

import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "../../hooks/useSettings";
import { ensureLocalApi } from "../../localApi";
import type { EnvironmentPresentation } from "../../state/environments";
import { LoadBalancingSettings } from "./LoadBalancingSettings";

const machine = (id: string) =>
  ({
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: null,
  }) as unknown as EnvironmentPresentation;

it("keeps automatic machine choice off, with its controls disabled, even when it was turned on", async () => {
  const { persistence } = ensureLocalApi();
  let saved: ClientSettings | null = null;
  using _read = vi.spyOn(persistence, "getClientSettings").mockImplementation(async () => saved);
  using _write = vi.spyOn(persistence, "setClientSettings").mockImplementation(async (next) => {
    saved = next;
  });
  __resetClientSettingsPersistenceForTests();
  await act(() => updateClientSettings({ loadBalancingEnabled: true }));
  expect(saved).toMatchObject({ loadBalancingEnabled: true });

  await using screen = await render(
    <LoadBalancingSettings environments={[machine("agt_one"), machine("agt_two")]} />,
  );

  const toggle = screen.getByRole("switch", { name: "Automatically balance load" });
  await expect.element(toggle).not.toBeChecked();
  await expect.element(toggle).toBeDisabled();
  await expect.element(screen.getByText("Off", { exact: true })).toBeVisible();
});
