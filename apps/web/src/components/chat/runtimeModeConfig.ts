import {
  managedRuntimeModeDenial,
  providerRuntimeModeLimitMessage,
} from "@t3tools/client-runtime/contract-labels";
import type {
  ManagedPolicySummary,
  ProviderRuntimeModeLimit,
  RuntimeMode,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import {
  type LucideIcon,
  LockIcon,
  PenLineIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
} from "lucide-react";

type RuntimeModeConfigEntry = { label: string | Msg; description: string; icon: LucideIcon };

export const runtimeModeConfig: Record<RuntimeMode, RuntimeModeConfigEntry> = {
  "approval-required": {
    label: msg({ context: "permission mode, agent asks before acting" })`Supervised`,
    description: msg("Ask before commands and file changes."),
    icon: LockIcon,
  },
  "auto-accept-edits": {
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
    icon: PenLineIcon,
  },
  auto: {
    label: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
    description: msg("Supported providers approve routine actions; others still ask."),
    icon: ShieldCheckIcon,
  },
  "full-access": {
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
    // An open lock reads like a closed one at small sizes; a crossed shield does not.
    icon: ShieldOffIcon,
  },
};

export const runtimeModeOptions: ReadonlyArray<RuntimeMode> = [
  "auto-accept-edits",
  "auto",
  "full-access",
];

/**
 * The Paddock driver maps its three permission modes 1:1 onto runtime modes
 * (full-access = bypass, auto = auto, auto-accept-edits = workspace) and shows its own names.
 */
const paddockRuntimeModeConfig: Partial<Record<RuntimeMode, RuntimeModeConfigEntry>> = {
  "full-access": {
    label: msg({ context: "Paddock permission mode, nothing is asked" })`Bypass`,
    description: msg("Everything; nothing is asked."),
    icon: ShieldOffIcon,
  },
  auto: {
    label: runtimeModeConfig.auto.label,
    description: msg(
      "The harness's own automatic reviewer decides each risky call; no person is asked.",
    ),
    icon: ShieldCheckIcon,
  },
  "auto-accept-edits": {
    label: msg({ context: "Paddock permission mode, writes only inside the workspace" })`Workspace`,
    description: msg("Writes only inside the workspace; every other permission request is denied."),
    icon: PenLineIcon,
  },
};
const paddockRuntimeModeOrder: ReadonlyArray<RuntimeMode> = [
  "full-access",
  "auto",
  "auto-accept-edits",
];

/** A mode's label, description and icon as the provider driver names it. */
export function runtimeModeConfigFor(mode: RuntimeMode, driver?: string): RuntimeModeConfigEntry {
  return (
    (driver === "paddock" ? paddockRuntimeModeConfig[mode] : undefined) ?? runtimeModeConfig[mode]
  );
}

/** The order the picker lists modes in for a driver. */
export function orderRuntimeModes(modes: ReadonlyArray<RuntimeMode>, driver?: string) {
  if (driver !== "paddock") return modes;
  const rank = (mode: RuntimeMode) => {
    const index = paddockRuntimeModeOrder.indexOf(mode);
    return index === -1 ? paddockRuntimeModeOrder.length : index;
  };
  return modes.toSorted((a, b) => rank(a) - rank(b));
}

/**
 * The provider driver every thread a draft's send starts will use, or undefined when the selected
 * models span drivers.
 */
export function draftRuntimeModeDriver(
  activeDriver: string | undefined,
  multipleModelSelections: ReadonlyArray<{ readonly instanceId: string }> | null,
  providers: ReadonlyArray<{ readonly instanceId: string; readonly driver: string }>,
): string | undefined {
  if (multipleModelSelections === null || multipleModelSelections.length === 0) {
    return activeDriver;
  }
  const drivers = new Set(
    multipleModelSelections.map(
      (selection) =>
        providers.find((provider) => provider.instanceId === selection.instanceId)?.driver,
    ),
  );
  return drivers.size === 1 ? [...drivers][0] : undefined;
}

/** The modes a provider supports (all when it reports none) and the mode a thread really runs in. */
export function resolveCompatibleRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
) {
  const modes =
    supportedRuntimeModes && supportedRuntimeModes.length > 0
      ? runtimeModeOptions.filter((mode) => supportedRuntimeModes.includes(mode))
      : runtimeModeOptions;
  return { modes, mode: modes.includes(runtimeMode) ? runtimeMode : (modes[0] ?? runtimeMode) };
}

/**
 * The modes a draft's send can run in. A multi-model send gives every thread the draft's mode
 * and only that thread's provider narrows it, so the composer offers what any of them supports.
 */
export function draftSupportedRuntimeModes(
  activeProviderModes: ReadonlyArray<RuntimeMode> | undefined,
  multipleModelSelections: ReadonlyArray<{ readonly instanceId: string }> | null,
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode> | undefined;
  }>,
) {
  if (multipleModelSelections === null || multipleModelSelections.length === 0) {
    return activeProviderModes;
  }
  const supported = multipleModelSelections.map(
    (selection) =>
      providers.find((provider) => provider.instanceId === selection.instanceId)
        ?.supportedRuntimeModes ?? [],
  );
  // A provider that reports no modes supports them all.
  if (supported.some((modes) => modes.length === 0)) return undefined;
  return runtimeModeOptions.filter((mode) => supported.some((modes) => modes.includes(mode)));
}

/**
 * The provider whose folder limits a draft's send is under: the one every thread it starts will
 * use. Selected models on different providers share none, so no one provider's limits apply.
 */
export function draftRuntimeModeLimitsInstance<InstanceId extends string>(
  activeInstanceId: InstanceId | undefined,
  multipleModelSelections: ReadonlyArray<{ readonly instanceId: InstanceId }> | null,
): InstanceId | undefined {
  const first = multipleModelSelections?.[0];
  if (multipleModelSelections === null || first === undefined) return activeInstanceId;
  return multipleModelSelections.every((selection) => selection.instanceId === first.instanceId)
    ? first.instanceId
    : undefined;
}

export function resolveRuntimeModeOption(
  mode: RuntimeMode,
  resolve: MessageResolver = m,
  driver?: string,
): {
  mode: RuntimeMode;
  label: string;
  description: string;
  icon: LucideIcon;
  disabledReason?: string;
} {
  const config = runtimeModeConfigFor(mode, driver);
  return {
    mode,
    ...config,
    label: resolve(config.label),
    description: resolve(config.description),
  };
}

/** Why `mode` is unavailable under `managedPolicy`, or undefined when it is allowed. */
export function runtimeModeDenial(
  managedPolicy: ManagedPolicySummary | undefined,
  mode: RuntimeMode,
  resolve: MessageResolver = m,
  driver?: string,
) {
  const ceiling = managedPolicy?.limits?.maxRuntimeMode;
  if (ceiling === undefined || managedRuntimeModeDenial(managedPolicy, mode) === undefined) {
    return undefined;
  }
  return resolve(
    msg`${{ organization: managedPolicy!.organization }} limits threads to ${{ mode: resolve(runtimeModeConfigFor(ceiling, driver).label) }}.`,
  );
}

/**
 * `limits` are modes the provider cannot run in the current folder. They stay listed, disabled
 * with the reason; a thread already in one keeps it and shows that reason as its description.
 */
export function resolveRuntimeModeOptions(
  modes: ReadonlyArray<RuntimeMode>,
  managedPolicy: ManagedPolicySummary | undefined,
  resolve: MessageResolver = m,
  limits?: ReadonlyArray<ProviderRuntimeModeLimit>,
  driver?: string,
) {
  return orderRuntimeModes(modes, driver).map((mode) => {
    const option = resolveRuntimeModeOption(mode, resolve, driver);
    const disabledReason =
      runtimeModeDenial(managedPolicy, mode, resolve, driver) ??
      providerRuntimeModeLimitMessage(limits, mode, resolve);
    return disabledReason === undefined ? option : { ...option, disabledReason };
  });
}
