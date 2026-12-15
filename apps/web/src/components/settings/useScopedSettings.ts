import {
  requiredScopesForServerSettingsPatch,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import type { UpdateProjectInput } from "@t3tools/client-runtime/state/projects";
import {
  type EnvironmentId,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts";

import {
  persistClientSettingsPatch,
  updateSettings,
  useMergedSettings,
} from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { agentEnvironmentIdsAtom } from "../../state/agents";
import { readEnvironment } from "../../state/environments";
import { agentProjectCommands } from "../../state/projects";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { isUserSettingKey } from "../../state/userSettings";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  planProjectOverridesClear,
  planScopedSettingsClear,
  scopedSettingsAreMixed,
  scopedSettingsSource,
  settlePendingScopedWrites,
  type ProjectOverrideEntry,
  withoutAgents,
} from "./scopedSettings";

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;
const writeScopedSettings = createScopedSettingsWriter(readSettings);

const WORKSPACE_DEFAULT_KEYS: ReadonlySet<string> = new Set<keyof ServerSettings>([
  "defaultModelSelection",
  "defaultThreadEnvMode",
]);

function useAgentWorkspaceMembers() {
  const context = useOptionalSettingsScope();
  const agentIds = useAtomValue(agentEnvironmentIdsAtom);
  const scope = context?.scope;
  if (scope?.kind !== "project" && scope?.kind !== "checkout") return null;
  return scope.members.length > 0 &&
    scope.members.every((member) => agentIds.has(member.environmentId))
    ? scope.members
    : null;
}

/** Whether `keys` are new-thread defaults the agent workspaces on screen keep for themselves. */
export function useWorkspaceLevelSetting(keys: readonly string[]): boolean {
  return (
    useAgentWorkspaceMembers() !== null &&
    keys.length > 0 &&
    keys.every((key) => WORKSPACE_DEFAULT_KEYS.has(key))
  );
}

export function useScopedSettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const members = useAgentWorkspaceMembers();
  const target = useOptionalSettingsScope()?.target ?? null;
  const settings = useAtomValue(primaryServerSettingsAtom);
  return useMergedSettings(
    members !== null && target !== null
      ? {
          ...settings,
          defaultModelSelection: target.settings.defaultModelSelection,
          defaultThreadEnvMode: target.settings.defaultThreadEnvMode,
        }
      : settings,
    selector,
  );
}

/** Whether Padcode keeps every one of `keys` for the user, so one value applies in every scope. */
export function isUserLevelSetting(keys: readonly string[]): boolean {
  return keys.length > 0 && keys.every(isUserSettingKey);
}

export function useScopedSettingsMixed(keys: readonly (keyof ServerSettings)[]): boolean {
  const { targets } = useSettingsScope();
  const workspaceLevel = useWorkspaceLevelSetting(keys);
  return (workspaceLevel || !isUserLevelSetting(keys)) && scopedSettingsAreMixed(targets, keys);
}

/** The scope's T3 environments, without agents, for pages about a T3 server's own tools. */
export function useScopedT3Environments() {
  return withoutAgents(useSettingsScope(), useAtomValue(agentEnvironmentIdsAtom));
}

export function useScopedSettingSource(keys: readonly (keyof ServerSettings)[]) {
  const { targets } = useSettingsScope();
  return scopedSettingsSource(targets, keys);
}

function useRunScopedPlan() {
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    environments: Parameters<typeof writeScopedSettings>[0],
    planner: Parameters<typeof writeScopedSettings>[1],
    onFailed?: () => void,
  ) => {
    const plan = planner(environments);
    if (plan.unavailableReason) {
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: plan.unavailableReason,
      });
      onFailed?.();
      return;
    }
    const save = {};
    const settle = (environmentId: EnvironmentId, saved?: ServerSettings) =>
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
        settlePendingScopedWrites(
          writes,
          { save, environmentId },
          (id) => readSettings(id) ?? undefined,
          saved,
        ),
      );
    appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
      ...writes,
      ...plan.serverWrites.map(({ environmentId, patch }) => ({ save, environmentId, patch })),
    ]);
    void writeScopedSettings(
      environments,
      planner,
      async (request) => {
        const missing = requiredScopesForServerSettingsPatch(request.input.patch).find(
          (scope) => !readEnvironmentScope(request.environmentId, scope),
        );
        const result = missing
          ? AsyncResult.failure(
              Cause.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: missing,
                  message: m(msg("This connection lacks permission to change these settings.")),
                }),
              ),
            )
          : await persistServer(request).catch((error: unknown) => {
              settle(request.environmentId);
              throw error;
            });
        settle(request.environmentId, result._tag === "Success" ? result.value : undefined);
        return result;
      },
      persistClientSettingsPatch,
    ).then(({ failedEnvironments, savedEnvironments, savedEnvironmentCount }) => {
      if (failedEnvironments.length === 0) return;
      onFailed?.();
      toastManager.add({
        type: "error",
        title:
          savedEnvironmentCount > 0
            ? m(msg("Setting saved on some environments"))
            : m(msg("Setting not saved")),
        description: [
          ...failedEnvironments.map(({ label, message }) =>
            m(msg`Could not save on ${{ label }}: ${{ message }}`),
          ),
          ...(savedEnvironmentCount > 0
            ? [
                m(
                  msg`Saved on ${{ environments: savedEnvironments.map(({ label }) => label).join(", ") }}.`,
                ),
              ]
            : []),
        ].join("\n"),
      });
    });
  };
}

/** At an agent workspace, its new-thread defaults go to its workspace record; the rest to the user. */
export function useUpdateScopedSettings(): typeof updateSettings {
  const members = useAgentWorkspaceMembers();
  const saveWorkspaceDefaults = useSaveWorkspaceDefaults();
  if (members === null) return updateSettings;
  return (patch, options) => {
    const { defaultModelSelection, defaultThreadEnvMode, ...rest } = patch;
    saveWorkspaceDefaults(members, {
      ...(defaultModelSelection === undefined ? {} : { defaultModelSelection }),
      ...(defaultThreadEnvMode === undefined ? {} : { defaultThreadEnvMode }),
    });
    if (Object.keys(rest).length > 0) updateSettings(rest, options);
  };
}

export function useClearScopedSettings() {
  const context = useOptionalSettingsScope();
  const members = useAgentWorkspaceMembers();
  const saveWorkspaceDefaults = useSaveWorkspaceDefaults();
  const run = useRunScopedPlan();
  return (keys: readonly ProjectScopedServerSettingKey[]) => {
    if (context === null) return;
    if (members !== null) {
      saveWorkspaceDefaults(
        members,
        Object.fromEntries(
          keys.filter((key) => WORKSPACE_DEFAULT_KEYS.has(key)).map((key) => [key, null]),
        ),
      );
      return;
    }
    run(context.environments, (current) => planScopedSettingsClear(context.scope, current, keys));
  };
}

function useSaveWorkspaceDefaults() {
  const updateWorkspace = useAtomCommand(agentProjectCommands.updateWorkspace, {
    label: "workspace defaults",
  });
  return (
    members: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly id: ProjectId }>,
    defaults: Pick<UpdateProjectInput, "defaultModelSelection" | "defaultThreadEnvMode">,
  ) => {
    if (Object.keys(defaults).length === 0) return;
    for (const member of members) {
      void updateWorkspace({
        environmentId: member.environmentId,
        input: { projectId: member.id, ...defaults },
      });
    }
  };
}

export function useClearProjectOverrides() {
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (
    entries: readonly ProjectOverrideEntry[],
    keys: readonly ProjectScopedServerSettingKey[],
  ) => {
    if (context === null) return;
    run(context.environments, (current) => planProjectOverridesClear(current, entries, keys));
  };
}

// oxlint-disable-next-line t3code/no-hookless-use-function -- settings belong to the signed-in user, who may always change them
export function useScopedSettingsWriteAllowed() {
  return true;
}
