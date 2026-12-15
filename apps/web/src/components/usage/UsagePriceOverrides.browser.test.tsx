import { Settings, type SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

const saved = vi.hoisted(() => ({ patches: [] as SettingsPatch[] }));

vi.mock(import("~/padcodeApi"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    patchSettings: async (patch: SettingsPatch) => {
      saved.patches.push(patch);
      const { readUserSettings } = await import("~/state/userSettings");
      return { settings: { ...readUserSettings(), ...patch }, cursor: saved.patches.length };
    },
  };
});

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { __resetUserSettingsForTests, __setUserSettingsForTests } from "~/state/userSettings";
import { UsagePriceOverrides } from "./UsagePriceOverrides";

const DEFAULTS = Schema.decodeSync(Settings)({});

function userSettings(patch: SettingsPatch): Disposable {
  __setUserSettingsForTests(patch);
  return {
    [Symbol.dispose]: () => {
      saved.patches.length = 0;
      __resetUserSettingsForTests();
    },
  };
}

const renderPrices = (initialModel?: string) =>
  render(
    <AppAtomRegistryProvider>
      <UsagePriceOverrides
        usage={[]}
        initialSelectedEnvironmentIds={null}
        initialModel={initialModel}
        onOpenChange={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

describe("UsagePriceOverrides", () => {
  it("keeps a typed price on an unpriced model's new row", async () => {
    await using _screen = await renderPrices("glm-5.3");
    const modelId = page.getByLabelText("New model ID");
    await expect.element(modelId).toHaveValue("glm-5.3");

    expect(page.getByRole("alert").elements()).toEqual([]);
    await expect.element(modelId).not.toHaveAttribute("aria-invalid");

    await userEvent.type(page.getByLabelText("Input price for glm-5.3"), "2");
    await expect.element(page.getByLabelText("Input price for glm-5.3")).toHaveValue("2");
  });

  it("asks for a model ID once a new row maps to a model", async () => {
    await using _screen = await renderPrices();
    await page.getByRole("button", { name: "Add model price" }).click();
    const modelId = page.getByLabelText("New model ID");
    await expect.element(modelId).toHaveValue("");

    expect(page.getByRole("alert").elements()).toEqual([]);
    await expect.element(modelId).not.toHaveAttribute("aria-invalid");

    await userEvent.type(page.getByLabelText("Map new model to model"), "gpt-4o");
    await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a model ID.");
    await expect.element(modelId).toHaveAttribute("aria-invalid", "true");
    await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  });

  it("saves prices and mappings into the user's Padcode settings", async () => {
    using _settings = userSettings({
      usagePriceOverrides: {
        "priced-model": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
      },
      usageModelAliases: { "old-model": "priced-model" },
    });
    await using _screen = await renderPrices("glm-5.3");
    await expect.element(page.getByLabelText("Input price for priced-model")).toHaveValue("3");

    await userEvent.type(page.getByLabelText("Input price for glm-5.3"), "1");
    await userEvent.type(page.getByLabelText("Output price for glm-5.3"), "4");
    await page.getByRole("button", { name: "Reset price for old-model to automatic" }).click();
    (page.getByRole("button", { name: "Save changes" }).element() as HTMLButtonElement).click();

    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(saved.patches).toEqual([
      {
        usagePriceOverrides: {
          "priced-model": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
          "glm-5.3": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 4 },
        },
        usageModelAliases: DEFAULTS.usageModelAliases,
      },
    ]);
  });
});
