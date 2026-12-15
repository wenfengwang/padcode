import {
  managedRuntimeModeDenial,
  providerRuntimeModeLimitMessage,
} from "@t3tools/client-runtime/contract-labels";
import {
  RuntimeMode,
  type ManagedPolicySummary,
  type ProviderRuntimeModeLimit,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { PADDOCK_DRIVER } from "@t3tools/client-runtime/paddock-timeline";

export const RUNTIME_MODE_CHOICES: ReadonlyArray<{
  readonly mode: RuntimeMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "auto-accept-edits",
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    mode: "auto",
    label: msg("Auto"),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    mode: "full-access",
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

/**
 * The Paddock driver maps its three permission modes 1:1 onto runtime modes (full-access = bypass,
 * auto = auto, auto-accept-edits = workspace) and shows them under its own names, as the web does.
 */
const PADDOCK_RUNTIME_MODE_CHOICES: typeof RUNTIME_MODE_CHOICES = [
  {
    mode: "full-access",
    label: msg("Bypass"),
    description: msg("Everything; nothing is asked."),
  },
  {
    mode: "auto",
    label: msg("Auto"),
    description: msg(
      "The harness's own automatic reviewer decides each risky call; no person is asked.",
    ),
  },
  {
    mode: "auto-accept-edits",
    label: msg("Workspace"),
    description: msg("Writes only inside the workspace; every other permission request is denied."),
  },
];

/** The modes a provider lists in the picker (all when it reports none), named as its driver names them. */
export function runtimeModeChoicesForSupportedModes(
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
  driver?: string,
) {
  const choices = driver === PADDOCK_DRIVER ? PADDOCK_RUNTIME_MODE_CHOICES : RUNTIME_MODE_CHOICES;
  return supportedRuntimeModes && supportedRuntimeModes.length > 0
    ? choices.filter((choice) => supportedRuntimeModes.includes(choice.mode))
    : choices;
}

export type RuntimeModeChoice = (typeof RUNTIME_MODE_CHOICES)[number] & {
  /** Set when a managed policy caps modes below this one, or the provider cannot run it here. */
  readonly disabledReason?: string;
};

/**
 * Marks modes above a managed runtime ceiling. A control acting on several environments is
 * managed when any of them is, so the first target that refuses a mode supplies its reason.
 */
export function withManagedRuntimeModeLimits(
  choices: ReadonlyArray<RuntimeModeChoice>,
  policies: ReadonlyArray<ManagedPolicySummary | undefined>,
  resolve: MessageResolver = m,
): ReadonlyArray<RuntimeModeChoice> {
  return choices.map((choice) => {
    const reason = policies
      .map((policy) => managedRuntimeModeDenial(policy, choice.mode, resolve))
      .find((denial) => denial !== undefined);
    return reason === undefined ? choice : { ...choice, disabledReason: reason };
  });
}

/**
 * Marks modes the provider cannot run in the thread's folder. They stay listed, and a thread
 * already in one keeps it, with the reason in place of the description.
 */
export function withProviderRuntimeModeLimits(
  choices: ReadonlyArray<RuntimeModeChoice>,
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  resolve: MessageResolver = m,
): ReadonlyArray<RuntimeModeChoice> {
  if (limits === undefined || limits.length === 0) return choices;
  return choices.map((choice) => {
    if (choice.disabledReason !== undefined) return choice;
    const reason = providerRuntimeModeLimitMessage(limits, choice.mode, resolve);
    return reason === undefined ? choice : { ...choice, disabledReason: reason };
  });
}

/**
 * A new thread's mode: the draft's choice unless the managed ceiling refuses it, then the
 * default, which the server already reads back at or below the ceiling.
 */
export function resolveNewThreadRuntimeMode(
  draftMode: RuntimeMode | undefined,
  defaultMode: RuntimeMode,
  policy: ManagedPolicySummary | undefined,
): RuntimeMode {
  return draftMode !== undefined && managedRuntimeModeDenial(policy, draftMode) === undefined
    ? draftMode
    : defaultMode;
}

/** The choices' modes from the most restrictive to the most permissive. */
export function choiceModesByRank(choices: ReadonlyArray<{ readonly mode: RuntimeMode }>) {
  return RuntimeMode.literals.filter((mode) => choices.some((choice) => choice.mode === mode));
}

export function compatibleRuntimeModeForChoices(
  runtimeMode: RuntimeMode,
  choices: ReadonlyArray<{ readonly mode: RuntimeMode }>,
): RuntimeMode {
  return choices.some((choice) => choice.mode === runtimeMode)
    ? runtimeMode
    : (choiceModesByRank(choices)[0] ?? runtimeMode);
}

export { selectableProviderOptionChoices as selectableChoices } from "@t3tools/client-runtime/model-traits";
