import {
  normalizeProviderAccentColor,
  providerIconDriverKind,
  resolveProviderInstanceDisplayName,
  shouldShowInstanceBadge,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";

import type {
  ModelCapabilities,
  ModelSelection,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import { isManagedDriverAllowed, isProviderDriverKind } from "@t3tools/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import {
  isPaddockProviderAvailable,
  paddockDraftModelSelection,
} from "@t3tools/client-runtime/paddock-session-config";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";

/** The contracts `disallowedProviderMessage` English, as translatable sentences. */
function disallowedProviderText(organization: string | undefined, label: string): string {
  return organization === undefined
    ? m(msg`Your organization policy does not allow the ${{ label }} provider.`)
    : m(msg`${{ organization }}'s policy does not allow the ${{ label }} provider.`);
}
export type ModelOption = {
  readonly key: string;
  readonly label: string;
  readonly shortName?: string;
  readonly subtitle: string;
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly providerDriver: string;
  readonly providerIconDriver: string;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly providerBadge?: {
    readonly displayName: string;
    readonly accentColor?: string;
    readonly showBadge: boolean;
  };
  readonly isDefault: boolean;
  readonly isLegacy: boolean;
  readonly isUnavailable?: boolean;
  readonly isHidden?: boolean;
  readonly canHide?: boolean;
  readonly capabilities: ModelCapabilities | null;
  readonly selection: ModelSelection;
  readonly providerUpdateRequired?: ProviderUpdateRequired;
  readonly providerSubProviders?: T3ServerConfig["providers"][number]["subProviders"];
};

type ProviderUpdateRequired = Pick<
  T3ServerConfig["providers"][number],
  "driver" | "updateRequiredModels" | "versionAdvisory"
>;

export type ProviderGroup = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly models: ReadonlyArray<ModelOption>;
  readonly updateRequired?: ProviderUpdateRequired;
  readonly subProviders?: ModelOption["providerSubProviders"];
  /** Why the provider offers no models; such a group has none. */
  readonly unavailableReason?: string;
  /** The icon of a group with no models to take it from. */
  readonly providerIconDriver?: string;
};

function providerDisplayLabel(provider: {
  readonly displayName?: string | undefined;
  readonly driver: string;
  readonly instanceId: string;
}): string {
  if (provider.displayName) return provider.displayName;
  if (provider.driver === "codex") return "Codex";
  if (provider.driver === "claudeAgent") return "Claude";
  if (provider.driver === "pi") return "Pi";
  return provider.instanceId;
}

/** Whether the environment's managed policy leaves this driver out; the server refuses its turns. */
function isDriverDisallowed(config: T3ServerConfig | null | undefined, driver: string | undefined) {
  return (
    driver !== undefined &&
    isProviderDriverKind(driver) &&
    !isManagedDriverAllowed(config?.managedPolicy, driver)
  );
}

function normalizeSelectionOptions(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null,
): ModelSelection {
  if (!capabilities) {
    return selection;
  }
  if (!selection.options?.length) {
    return { instanceId: selection.instanceId, model: selection.model };
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({
      caps: capabilities,
      selections: selection.options,
    }),
    selection.options,
  );
  return options
    ? { ...selection, options }
    : {
        instanceId: selection.instanceId,
        model: selection.model,
      };
}

/** The config as a project at `cwd` sees it, with that project's own provider models. */
export function serverConfigForCwd<C extends T3ServerConfig | null | undefined>(
  config: C,
  cwd: string | null,
): C {
  if (!config) return config;
  const providers = resolveProvidersForCwd(config.providers, cwd);
  return providers === config.providers ? config : { ...config, providers };
}

export function isModelSelectionUnavailable(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null | undefined,
): boolean {
  if (!config || !selection) {
    return false;
  }
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  return (
    provider !== undefined &&
    (!isPaddockProviderAvailable(config.providers, provider.instanceId) ||
      isDriverDisallowed(config, provider.driver))
  );
}

export function describeUnavailableModelSelection(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection,
): { readonly title: string; readonly detail: string } {
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  if (provider && isDriverDisallowed(config, provider.driver)) {
    const label = providerDisplayLabel(provider);
    return {
      title: m(msg("Provider not allowed")),
      detail: m(
        msg`${{ message: disallowedProviderText(config?.managedPolicy?.organization, label) }} Choose another model.`,
      ),
    };
  }
  return {
    title: m(msg("Model turned off for this workspace")),
    detail: m(msg("Turn it back on from web or desktop, or choose another model.")),
  };
}

export function resolveSelectableModelSelection(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null,
): ModelSelection | null {
  if (!selection || !config) {
    return selection;
  }
  const provider = config.providers.find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  return provider &&
    isPaddockProviderAvailable(config.providers, provider.instanceId) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated"
    ? paddockDraftModelSelection(config.providers, selection)
    : null;
}

export function resolveDefaultableModelSelection(
  config: T3ServerConfig | null | undefined,
  selection: ModelSelection | null,
): ModelSelection | null {
  const usable = resolveSelectableModelSelection(config, selection);
  if (!usable || !config) {
    return usable;
  }
  const provider = config.providers.find((candidate) => candidate.instanceId === usable.instanceId);
  const model = provider?.models.find((candidate) => candidate.slug === usable.model);
  return model === undefined || model.isLegacy === true ? null : usable;
}

export function resolveNewTaskModelSelection(input: {
  readonly draftSelection: ModelSelection | null;
  readonly projectDefaultSelection: ModelSelection | null;
  readonly stickySelection: ModelSelection | null;
  readonly modelOptions: ReadonlyArray<ModelOption>;
}): ModelSelection | null {
  return (
    input.draftSelection ??
    input.projectDefaultSelection ??
    input.stickySelection ??
    input.modelOptions.find((option) => option.isDefault && !option.isUnavailable)?.selection ??
    input.modelOptions.find((option) => !option.isUnavailable)?.selection ??
    null
  );
}

// Rows built after a pick on another instance carry no options for the thread's own model.
export function withStoredThreadModelOptions(
  selection: ModelSelection,
  stored: ModelSelection,
): ModelSelection {
  if (
    (selection.options?.length ?? 0) > 0 ||
    !stored.options?.length ||
    selection.instanceId !== stored.instanceId ||
    selection.model !== stored.model
  ) {
    return selection;
  }
  return { ...selection, options: stored.options };
}

export function buildModelOptions(
  config: T3ServerConfig | null | undefined,
  fallbackModelSelection: ModelSelection | null,
  providerInstanceId: ModelSelection["instanceId"] | undefined,
  includeHidden = false,
): ReadonlyArray<ModelOption> {
  const options = new Map<string, ModelOption>();
  const lockedProvider = config?.providers.find(
    (provider) => provider.instanceId === providerInstanceId,
  );
  const matchesLockedProvider = (provider: T3ServerConfig["providers"][number]) => {
    if (providerInstanceId === undefined || provider.instanceId === providerInstanceId) return true;
    if (!lockedProvider || provider.driver !== lockedProvider.driver) return false;
    const groupKey = lockedProvider.continuation?.groupKey;
    return !groupKey || provider.continuation?.groupKey === groupKey;
  };
  const providers = config?.providers ?? [];
  const badgeEntries = providers.map((provider) => ({
    driverKind: provider.driver,
    iconDriverKind: provider.iconDriverKind,
    enabled: provider.enabled,
  }));
  const providerBadgeFor = (instanceId: ModelSelection["instanceId"]) => {
    const snapshot = providers.find((provider) => provider.instanceId === instanceId);
    if (!snapshot) return undefined;
    const accentColor = normalizeProviderAccentColor(snapshot.accentColor);
    return {
      displayName: resolveProviderInstanceDisplayName(snapshot),
      ...(accentColor ? { accentColor } : {}),
      showBadge: shouldShowInstanceBadge(
        {
          driverKind: snapshot.driver,
          iconDriverKind: snapshot.iconDriverKind,
          accentColor,
          enabled: snapshot.enabled,
        },
        badgeEntries,
      ),
    };
  };

  for (const provider of providers) {
    if (
      !matchesLockedProvider(provider) ||
      isDriverDisallowed(config, provider.driver) ||
      !isPaddockProviderAvailable(providers, provider.instanceId) ||
      !provider.installed ||
      provider.auth.status === "unauthenticated"
    ) {
      continue;
    }

    const providerLabel = providerDisplayLabel(provider);
    const providerBadge = providerBadgeFor(provider.instanceId);
    const updateRequired = provider.updateRequiredModels?.length
      ? {
          driver: provider.driver,
          updateRequiredModels: provider.updateRequiredModels,
          ...(provider.versionAdvisory ? { versionAdvisory: provider.versionAdvisory } : {}),
        }
      : undefined;
    const preferences = config?.settings?.providerModelPreferences?.[provider.instanceId];
    const hiddenModels = new Set(preferences?.hiddenModels ?? []);
    const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
    const models = provider.models.filter(
      (model) => includeHidden || model.isCustom || !hiddenModels.has(model.slug),
    );
    if (order.size > 0)
      models.sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity));
    for (const model of models) {
      const key = `${provider.instanceId}:${model.slug}`;
      const shortName = resolveModelShortName(model, provider.driver);
      options.set(key, {
        key,
        label: model.name,
        ...(shortName ? { shortName } : {}),
        subtitle: model.subProvider ?? "",
        providerKey: provider.instanceId,
        providerLabel,
        providerDriver: provider.driver,
        providerIconDriver: providerIconDriverKind(provider),
        providerBadge,
        ...(provider.supportedRuntimeModes === undefined
          ? {}
          : { supportedRuntimeModes: provider.supportedRuntimeModes }),
        isHidden: !model.isCustom && hiddenModels.has(model.slug),
        canHide: !model.isCustom,
        isDefault: model.isDefault === true,
        isLegacy: model.isLegacy === true,
        ...(updateRequired ? { providerUpdateRequired: updateRequired } : {}),
        ...(provider.subProviders?.length ? { providerSubProviders: provider.subProviders } : {}),
        capabilities: model.capabilities,
        selection: normalizeSelectionOptions(
          {
            instanceId: provider.instanceId,
            model: model.slug,
          },
          model.capabilities,
        ),
      });
    }
  }

  if (
    fallbackModelSelection &&
    (providerInstanceId === undefined ||
      fallbackModelSelection.instanceId === providerInstanceId) &&
    (!config?.settings?.providerModelPreferences?.[
      fallbackModelSelection.instanceId
    ]?.hiddenModels?.includes(fallbackModelSelection.model) ||
      providers
        .find((provider) => provider.instanceId === fallbackModelSelection.instanceId)
        ?.models.find((model) => model.slug === fallbackModelSelection.model)?.isCustom)
  ) {
    const key = `${fallbackModelSelection.instanceId}:${fallbackModelSelection.model}`;
    const existing = options.get(key);
    if (existing) {
      options.set(key, {
        ...existing,
        selection: normalizeSelectionOptions(fallbackModelSelection, existing.capabilities),
      });
    } else {
      const provider = providers.find(
        (candidate) => candidate.instanceId === fallbackModelSelection.instanceId,
      );
      const model = provider?.models.find(
        (candidate) => candidate.slug === fallbackModelSelection.model,
      );
      const providerDriver = provider?.driver ?? fallbackModelSelection.instanceId;
      const providerLabel = providerDisplayLabel({
        driver: providerDriver,
        displayName: provider?.displayName,
        instanceId: fallbackModelSelection.instanceId,
      });
      const shortName = model
        ? resolveModelShortName(model, isProviderDriverKind(providerDriver) ? providerDriver : null)
        : undefined;
      options.set(key, {
        key,
        label: model?.name ?? fallbackModelSelection.model,
        ...(shortName ? { shortName } : {}),
        subtitle: model?.subProvider ?? "",
        providerKey: fallbackModelSelection.instanceId,
        providerLabel,
        providerDriver,
        providerIconDriver: provider ? providerIconDriverKind(provider) : providerDriver,
        providerBadge: providerBadgeFor(fallbackModelSelection.instanceId),
        isDefault: false,
        isLegacy: model?.isLegacy === true,
        ...(isModelSelectionUnavailable(config, fallbackModelSelection) ||
        provider?.updateRequiredModels?.some((gated) => gated.slug === fallbackModelSelection.model)
          ? { isUnavailable: true }
          : {}),
        capabilities: model?.capabilities ?? null,
        selection: fallbackModelSelection,
      });
    }
  }

  return [...options.values()];
}

export function groupByProvider(options: ReadonlyArray<ModelOption>): ReadonlyArray<ProviderGroup> {
  const groups = new Map<
    string,
    {
      providerLabel: string;
      models: ModelOption[];
      updateRequired: ProviderUpdateRequired | undefined;
      subProviders: ModelOption["providerSubProviders"];
    }
  >();
  for (const option of options) {
    const existing = groups.get(option.providerKey);
    if (existing) {
      existing.models.push(option);
      existing.updateRequired ??= option.providerUpdateRequired;
      existing.subProviders ??= option.providerSubProviders;
    } else {
      groups.set(option.providerKey, {
        providerLabel: option.providerLabel,
        models: [option],
        updateRequired: option.providerUpdateRequired,
        subProviders: option.providerSubProviders,
      });
    }
  }

  return [...groups.entries()].map(([providerKey, group]) => ({
    providerKey,
    providerLabel: group.providerLabel,
    models: group.models,
    ...(group.updateRequired ? { updateRequired: group.updateRequired } : {}),
    ...(group.subProviders ? { subProviders: group.subProviders } : {}),
  }));
}

/** The groups, then each provider of the config that offers no models, with why. */
export function withUnavailableProviders(
  groups: ReadonlyArray<ProviderGroup>,
  config: T3ServerConfig | null | undefined,
): ReadonlyArray<ProviderGroup> {
  const unavailable = (config?.providers ?? []).flatMap((provider): ReadonlyArray<ProviderGroup> =>
    provider.enabled &&
    provider.status === "error" &&
    provider.models.length === 0 &&
    provider.message !== undefined &&
    !groups.some((group) => group.providerKey === provider.instanceId)
      ? [
          {
            providerKey: provider.instanceId,
            providerLabel: providerDisplayLabel(provider),
            models: [],
            unavailableReason: provider.message,
            providerIconDriver: providerIconDriverKind(provider),
          },
        ]
      : [],
  );
  return unavailable.length === 0 ? groups : [...groups, ...unavailable];
}
