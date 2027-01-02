import type {
  Agent,
  Command,
  CreateSessionRequest,
  LayerConfigInput,
  LiveFacts,
  Model,
  PaddockClient,
  Session,
} from "@paddockai/client";

import {
  isProviderAvailable,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ProviderOptionSelection,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { mFallback, msg, type M, type Msg } from "gt-i18n";

import { AGENT_CAPABILITIES } from "./agents/capabilities.ts";
import {
  PADDOCK_EFFORT_OPTION_ID,
  paddockModelIsDefault,
  sessionModelSelection,
} from "./paddockSessions.ts";
import type { PaddockTimelineNode } from "./paddockTimeline.ts";
import { PADDOCK_DRIVER } from "./providerClients.ts";

export type PaddockEffort = NonNullable<LayerConfigInput["effort"]>;
export type PaddockPermissionMode = NonNullable<LayerConfigInput["permissionMode"]>;

/**
 * The harness of Padcode's template (apps/api/src/template.ts); the agent config's model runs on it.
 */
export const PADCODE_HARNESS = "claude-code";

const PADDOCK_EFFORTS: ReadonlyArray<{ readonly id: PaddockEffort; readonly label: string | Msg }> =
  [
    { id: "low", label: msg({ context: "reasoning effort level" })`Low` },
    { id: "medium", label: msg({ context: "reasoning effort level" })`Medium` },
    { id: "high", label: msg({ context: "reasoning effort level" })`High` },
    { id: "xhigh", label: msg({ context: "reasoning effort level" })`Extra high` },
    { id: "max", label: msg({ context: "reasoning effort level" })`Max` },
  ];

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

const HARNESS_ICON_DRIVERS: Readonly<Record<string, string>> = {
  "claude-code": "claudeAgent",
  codex: "codex",
  pi: "pi",
};

/**
 * The Paddock permission mode a T3 runtime mode carries: full-access = bypass, auto = auto,
 * auto-accept-edits = workspace. Paddock has no per-call approvals, so approval-required also
 * runs in workspace, the narrowest mode.
 */
export function paddockPermissionMode(mode: RuntimeMode): PaddockPermissionMode {
  switch (mode) {
    case "full-access":
      return "bypass";
    case "auto":
      return "auto";
    case "auto-accept-edits":
    case "approval-required":
      return "workspace";
  }
}

export function paddockEffort(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): PaddockEffort | null {
  const value = options?.find((option) => option.id === PADDOCK_EFFORT_OPTION_ID)?.value;
  return PADDOCK_EFFORTS.find((effort) => effort.id === value)?.id ?? null;
}

function effortStatus(effort: PaddockEffort, confirmed: boolean, resolve: M) {
  const level = PADDOCK_EFFORTS.find(({ id }) => id === effort);
  const label = level ? resolve(level.label) : effort;
  return confirmed ? label : resolve(msg`Unconfirmed: ${{ effort: label }}`);
}

// A saved choice or live report can outlast its menu option. Keep it visible, not selectable.
export function paddockUnlistedEffortStatus(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
  live: Pick<LiveFacts, "model" | "effort"> | null,
  resolve: M = mFallback,
): string | null {
  const effort = paddockEffort(selection?.options);
  if (!selection || !effort) return null;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (provider?.driver !== PADDOCK_DRIVER) return null;
  const model = provider.models.find((entry) => entry.slug === selection.model);
  const descriptors = model?.capabilities?.optionDescriptors;
  if (!descriptors) return null;
  const menu = descriptors.find(({ id }) => id === PADDOCK_EFFORT_OPTION_ID);
  if (menu?.type === "select" && menu.options.some(({ id }) => id === effort)) return null;
  return effortStatus(effort, live?.model === selection.model && live.effort === effort, resolve);
}

// A session update has no application revision. Use a rejection only to stop showing an
// outstanding request, never to infer what is active. Only the harness can report that.
function effortRejected(nodes: ReadonlyArray<PaddockTimelineNode>, effort: PaddockEffort): boolean {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i]!;
    const entries = node.kind === "turn" ? node.entries : [node];
    for (let j = entries.length - 1; j >= 0; j--) {
      const entry = entries[j]!;
      if (entry.kind !== "marker") continue;
      const { type, data } = entry.marker;
      if (type === "session.config.updated") {
        if (data.from.model !== data.to.model || data.from.effort !== data.to.effort) return false;
      } else if (type === "session.config.applied" && data.config.effort === effort) {
        if ("effort" in data.refused) return true;
        if ("effort" in data.had) return false;
      }
    }
  }
  return false;
}

export function paddockComposerModel(
  input: {
    readonly session: {
      readonly harness: Session["harness"];
      readonly config: Pick<Session["config"], "model" | "effort">;
    };
    readonly live: Pick<LiveFacts, "model" | "effort"> | null;
    readonly draft: ModelSelection | null | undefined;
    readonly nodes: ReadonlyArray<PaddockTimelineNode>;
  },
  resolve: M = mFallback,
): { selection: ModelSelection; status: string | null } {
  const { session, live, draft, nodes } = input;
  const model = draft?.model ?? session.config.model ?? live?.model ?? null;
  const requested = draft ? paddockEffort(draft.options) : session.config.effort;
  const confirmed = live?.model && live.model === model ? live.effort : null;
  const selection = sessionModelSelection(session, model, confirmed);
  if (!live?.model || live.model !== model) {
    return { selection, status: resolve(msg({ context: "model selection" })`Unconfirmed`) };
  }
  if (requested && requested !== confirmed) {
    if (!draft && effortRejected(nodes, requested)) {
      return { selection, status: confirmed ? null : resolve(msg("Effort unknown")) };
    }
    return { selection, status: effortStatus(requested, false, resolve) };
  }
  return { selection, status: null };
}

const pendingModelWrites = new Map<
  string,
  {
    readonly tail: Promise<void>;
    readonly model: Promise<void> | undefined;
  }
>();

export function pendingPaddockModelWrite(sessionId: string) {
  const pending = pendingModelWrites.get(sessionId);
  if (!pending?.model || pending.model === pending.tail) return pending?.tail;
  // An effort patch can succeed on the previous model. A send needs both writes to succeed.
  return Promise.all([pending.model, pending.tail]).then(() => {});
}

export function savePaddockModelPick(
  client: PaddockClient,
  sessionId: string,
  selection: ModelSelection,
  field: "model" | "effort",
): Promise<void> {
  const patch =
    field === "effort"
      ? { effort: paddockEffort(selection.options) }
      : paddockModelConfig(selection);
  const session = client.session(sessionId);
  const write = async () => {
    await session.config.update(patch);
  };
  const previous = pendingModelWrites.get(sessionId);
  const tail = (previous?.tail ?? Promise.resolve()).then(write, write).finally(() => {
    if (pendingModelWrites.get(sessionId)?.tail === tail) pendingModelWrites.delete(sessionId);
  });
  pendingModelWrites.set(sessionId, { tail, model: field === "model" ? tail : previous?.model });
  return tail;
}

export function paddockModelConfig(
  selection: ModelSelection,
): Pick<LayerConfigInput, "model" | "effort"> {
  return {
    ...(selection.model && !paddockModelIsDefault(selection) ? { model: selection.model } : {}),
    effort: paddockEffort(selection.options),
  };
}

/**
 * The harness a new session runs on: the picked model's harness. On the template's harness the
 * template supplies it, except for a bare agent, which has no template.
 */
export function draftSessionHarness(
  agents: ReadonlyArray<{
    readonly environmentId: string;
    readonly agent: Pick<Agent, "template">;
  }>,
  environmentId: string,
  modelSelection: Pick<ModelSelection, "instanceId"> | null,
): Pick<CreateSessionRequest, "harness"> {
  if (modelSelection !== null && modelSelection.instanceId !== PADCODE_HARNESS) {
    return { harness: modelSelection.instanceId };
  }
  const selected = agents.find((entry) => entry.environmentId === environmentId);
  return selected?.agent.template === null ? { harness: PADCODE_HARNESS } : {};
}

export function draftSessionConfig(input: {
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode | null;
}): LayerConfigInput {
  const effort = paddockEffort(input.modelSelection?.options);
  return {
    ...(input.modelSelection?.model ? { model: input.modelSelection.model } : {}),
    ...(effort ? { effort } : {}),
    ...(input.runtimeMode ? { permissionMode: paddockPermissionMode(input.runtimeMode) } : {}),
  };
}

interface HarnessModel {
  readonly name: string;
  readonly provider: string | null;
  readonly scope: Model["scope"];
  readonly efforts: Model["efforts"];
}

function paddockModel(
  model: HarnessModel,
  live: LiveFacts | null,
  defaultModel: string | null,
  resolve: M,
): ServerProviderModel {
  const project = model.scope === "project";
  // Vendor facts can rule out a level, not guarantee the harness will accept it. Null is unknown.
  const efforts = PADDOCK_EFFORTS.filter(({ id }) => model.efforts?.includes(id) ?? true);
  return {
    slug: model.name,
    name: model.name,
    ...(project && model.provider ? { subProvider: model.provider } : {}),
    isCustom: project,
    ...((live?.model ?? defaultModel) === model.name ? { isDefault: true } : {}),
    capabilities: {
      optionDescriptors:
        efforts.length === 0
          ? []
          : [
              {
                id: PADDOCK_EFFORT_OPTION_ID,
                label: resolve(msg({ context: "model option name" })`Effort`),
                type: "select",
                role: "reasoning",
                options: efforts.map((effort) => ({
                  id: effort.id,
                  label: resolve(effort.label),
                })),
                ...(live?.model === model.name && live.effort ? { currentValue: live.effort } : {}),
              },
            ],
    },
  };
}

function harnessModels(
  models: ReadonlyArray<Model>,
  own: ReadonlyArray<string | null | undefined>,
): ReadonlyArray<HarnessModel> {
  const listed: Array<HarnessModel> = [...models];
  for (const name of own) {
    if (name && !listed.some((model) => model.name === name)) {
      listed.push({ name, provider: null, scope: "deployment", efforts: null });
    }
  }
  return listed;
}

export function paddockProvider(
  input: {
    readonly harness: string;
    /** The models to list, the harness's share of `agent.models()`. */
    readonly models: ReadonlyArray<Model>;
    readonly live: LiveFacts | null;
    readonly sessionModel?: string | null;
    /** The model a new session runs with until the harness reports one: the agent config's model. */
    readonly defaultModel?: string | null;
    readonly checkedAt: string;
    /** The harness probe's commands, until the session reports its own. */
    readonly commands?: ReadonlyArray<Command> | null;
  },
  resolve: M = mFallback,
): ServerProvider {
  const { harness, live } = input;
  const defaultModel = input.sessionModel ?? input.defaultModel ?? null;
  const iconDriver = HARNESS_ICON_DRIVERS[harness];
  return {
    instanceId: ProviderInstanceId.make(harness),
    driver: PADDOCK_DRIVER,
    displayName: HARNESS_LABELS[harness] ?? harness,
    ...(iconDriver ? { iconDriverKind: ProviderDriverKind.make(iconDriver) } : {}),
    // A session's harness never changes, so a started thread's picker keeps to its own.
    continuation: { groupKey: harness },
    showInteractionModeToggle: false,
    supportedRuntimeModes:
      harness === "pi" ? ["full-access"] : ["full-access", "auto", "auto-accept-edits"],
    supportsConversationRollback: AGENT_CAPABILITIES.rollback,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: input.checkedAt,
    models: harnessModels(input.models, [live?.model, defaultModel]).map((model) =>
      paddockModel(model, live, defaultModel, resolve),
    ),
    slashCommands: (live?.commands ?? input.commands ?? []).flatMap((command) => {
      const name = command.name.replace(/^\//, "").trim();
      if (name === "") return [];
      return [
        {
          name,
          ...(command.description?.trim() ? { description: command.description.trim() } : {}),
          ...(command.argumentHint?.trim() ? { input: { hint: command.argumentHint.trim() } } : {}),
        },
      ];
    }),
    skills: (live?.skills ?? []).map((skill) => ({
      name: skill.name,
      ...(skill.description?.trim() ? { description: skill.description.trim() } : {}),
      path: skill.name,
      ...(skill.scope ? { scope: skill.scope } : {}),
      enabled: skill.enabled,
    })),
  };
}

/**
 * Whether a selection on `instanceId` can run: it names one of the agent's harness providers
 * (`paddockProvider`) and that provider is enabled. Padcode has no T3 provider-instance settings.
 */
export function isPaddockProviderAvailable(
  providers: ReadonlyArray<ServerProvider>,
  instanceId: string,
): boolean {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return provider !== undefined && provider.enabled && isProviderAvailable(provider);
}

/**
 * A new session's pick where the agent can run it, otherwise null: an unfit pick counts as none.
 * It stands while the agent's models are unread, since nothing says it does not fit.
 */
export function paddockDraftModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
): ModelSelection | null {
  if (!selection || providers.length === 0) return selection ?? null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.modelsIncomplete === true ||
    provider?.models.some((model) => model.slug === selection.model)
    ? selection
    : null;
}

/**
 * The user's default model where the agent can run it: on an available harness that lists the
 * model. Otherwise null, and a new session runs on the agent config's model.
 */
export function paddockDefaultModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
): ModelSelection | null {
  if (!selection || !isPaddockProviderAvailable(providers, selection.instanceId)) return null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.models.some((model) => model.slug === selection.model) ? selection : null;
}
