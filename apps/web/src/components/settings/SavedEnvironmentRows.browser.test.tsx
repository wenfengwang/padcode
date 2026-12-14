import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { CloudLinkRow } from "./SavedEnvironmentRows";

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentCanConfigureRelay: () => true,
}));
vi.mock(import("../clerk/useT3ConnectAuthPrompt"), async (original) => ({
  ...(await original()),
  useT3ConnectAuthPrompt: (() => ({ openAuthPrompt: () => {} })) as never,
}));

describe("CloudLinkRow", () => {
  it("renders the T3 Connect row with its sign-in action", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <CloudLinkRow
          environmentId={EnvironmentId.make("inert-cloud-link")}
          canReadRelay
          canManageRelay
          connectDeviceApproval={null}
        />
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("T3 Connect")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in" }).first()).toBeVisible();
  });
});
