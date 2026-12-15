import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import type { UsageModelPriceOverride } from "./usagePriceForm";

export interface UsagePriceTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly prices: Readonly<Record<string, UsageModelPriceOverride>> | null;
  readonly aliases: Readonly<Record<string, string>> | null;
  readonly unavailable: string | null;
}

/** `null` removes the model's custom price or mapping. */
export type UsagePriceChange =
  | { readonly model: string; readonly price: UsageModelPriceOverride | null }
  | { readonly model: string; readonly alias: string | null };

export interface UsagePricePatch {
  readonly usagePriceOverrides?: Readonly<Record<string, UsageModelPriceOverride | null>>;
  readonly usageModelAliases?: Readonly<Record<string, string | null>>;
}

function patched<V>(
  current: Readonly<Record<string, V>>,
  changes: Readonly<Record<string, V | null>>,
): Record<string, V> {
  const next = { ...current };
  for (const [model, value] of Object.entries(changes)) {
    if (value === null) delete next[model];
    else next[model] = value;
  }
  return next;
}

/** The Padcode settings a price patch writes: each changed record whole, with the patch applied. */
export function usagePriceSettingsPatch(
  current: {
    readonly usagePriceOverrides: Readonly<Record<string, UsageModelPriceOverride>>;
    readonly usageModelAliases: Readonly<Record<string, string>>;
  },
  patch: UsagePricePatch,
) {
  return {
    ...(patch.usagePriceOverrides === undefined
      ? {}
      : { usagePriceOverrides: patched(current.usagePriceOverrides, patch.usagePriceOverrides) }),
    ...(patch.usageModelAliases === undefined
      ? {}
      : { usageModelAliases: patched(current.usageModelAliases, patch.usageModelAliases) }),
  };
}

export type UsagePriceWriteResult =
  | { readonly status: "saved" }
  | { readonly status: "failed"; readonly error: string };

/** Destinations settle independently; retries pass only failures. */
export async function writeUsagePrices(input: {
  readonly targets: readonly UsagePriceTarget[];
  readonly changes: ReadonlyMap<EnvironmentId, readonly UsagePriceChange[]>;
  readonly write: (input: {
    environmentId: EnvironmentId;
    input: { patch: UsagePricePatch };
  }) => Promise<{ readonly _tag: "Success" | "Failure" }>;
  readonly onResult: (environmentId: EnvironmentId, result: UsagePriceWriteResult) => void;
}) {
  await Promise.all(
    input.targets.map(async (target) => {
      let result: UsagePriceWriteResult;
      const changes = input.changes.get(target.environmentId) ?? [];
      const prices = changes.flatMap((change) =>
        "price" in change ? [[change.model, change.price] as const] : [],
      );
      const aliases = changes.flatMap((change) =>
        "alias" in change ? [[change.model, change.alias] as const] : [],
      );
      if (target.unavailable !== null) {
        result = { status: "failed", error: target.unavailable };
      } else if (aliases.length > 0 && target.aliases === null) {
        result = { status: "failed", error: m(msg("Update server to map models")) };
      } else {
        try {
          const saved =
            changes.length === 0
              ? { _tag: "Success" as const }
              : await input.write({
                  environmentId: target.environmentId,
                  input: {
                    patch: {
                      ...(prices.length > 0
                        ? { usagePriceOverrides: Object.fromEntries(prices) }
                        : {}),
                      ...(aliases.length > 0
                        ? { usageModelAliases: Object.fromEntries(aliases) }
                        : {}),
                    },
                  },
                });
          result =
            saved._tag === "Success"
              ? { status: "saved" }
              : { status: "failed", error: m(msg("Could not save. Try again.")) };
        } catch {
          result = { status: "failed", error: m(msg("Could not save. Try again.")) };
        }
      }
      input.onResult(target.environmentId, result);
    }),
  );
}
