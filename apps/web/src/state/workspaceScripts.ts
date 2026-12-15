import { useAtomValue } from "@effect/atom-react";
import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AuthEnvironmentScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type KeybindingRule,
  type ProjectId,
} from "@t3tools/contracts";
import type { Settings } from "@t3tools/padcode-api/contract/settings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { agentWorkspaceKey } from "@t3tools/client-runtime/paddock-projects";

import { m } from "../i18n/messages";
import {
  nextScriptKeybindings,
  nextWorkspaceScripts,
  withoutScriptRoles,
  type WorkspaceScriptChange,
} from "../projectScripts";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentAccessAtom, isAgentAtom } from "./agents";
import { agentProjectCommands, userWorkspacesAtom } from "./projects";
import { readEnvironmentScope, useEnvironmentScope } from "./session";
import { useAtomCommand } from "./use-atom-command";
import { readUserSettings, updateUserSettings, whenUserSettingsLoaded } from "./userSettings";

export interface WorkspaceActionsAccess {
  readonly canEditActions: boolean;
  readonly canChangeKeybinding: boolean;
  /** Whether anything runs actions when a worktree is created or a thread settles. */
  readonly runsLifecycleActions: boolean;
}

/**
 * On an agent, whoever operates its sessions may change its workspaces' actions and their
 * shortcuts, which Padcode keeps in the user's settings; on a T3 environment, its scopes decide.
 * Only a T3 server runs actions on worktree creation or thread settle.
 */
export function useWorkspaceActionsAccess(
  environmentId: EnvironmentId,
  editScope: AuthEnvironmentScope,
): WorkspaceActionsAccess {
  const isAgent = useAtomValue(isAgentAtom(environmentId));
  const canOperateAgent = useAtomValue(
    agentAccessAtom(isAgent ? environmentId : null),
  ).canOperateThreads;
  const canEditActions = useEnvironmentScope(environmentId, editScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return isAgent
    ? {
        canEditActions: canOperateAgent,
        canChangeKeybinding: canOperateAgent,
        runsLifecycleActions: false,
      }
    : { canEditActions, canChangeKeybinding: canWriteSettings, runsLifecycleActions: true };
}

export function readWorkspaceActionsAccess(
  environmentId: EnvironmentId,
  editScope: AuthEnvironmentScope,
): WorkspaceActionsAccess {
  if (appAtomRegistry.get(isAgentAtom(environmentId))) {
    const allowed = appAtomRegistry.get(agentAccessAtom(environmentId)).canOperateThreads;
    return { canEditActions: allowed, canChangeKeybinding: allowed, runsLifecycleActions: false };
  }
  return {
    canEditActions: readEnvironmentScope(environmentId, editScope),
    canChangeKeybinding: readEnvironmentScope(environmentId, AuthSettingsWriteScope),
    runsLifecycleActions: true,
  };
}

const fail = (message: string): AtomCommandResult<void, unknown> =>
  AsyncResult.failure(Cause.fail(new Error(message)));

/**
 * The action ids in the user's workspace records, but `exceptKey`'s. The user's keybindings bind
 * actions by id, and a record can outlive its workspace's listing.
 */
export function agentScriptIds(exceptKey?: string): ReadonlySet<string> {
  return new Set(
    Object.entries(appAtomRegistry.get(userWorkspacesAtom)).flatMap(([key, workspace]) =>
      key === exceptKey ? [] : (workspace.scripts ?? []).map((script) => script.id),
    ),
  );
}

/**
 * Saves one change to an agent workspace's actions in its workspace record, then the action's
 * shortcut in the user's keybindings. `onScriptsSaved` runs once the record is saved.
 */
export function useAgentWorkspaceScripts() {
  const updateWorkspace = useAtomCommand(agentProjectCommands.updateWorkspace, {
    reportFailure: false,
  });
  return async (
    workspace: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
    change: WorkspaceScriptChange,
    onScriptsSaved?: () => void,
  ): Promise<AtomCommandResult<void, unknown>> => {
    const { environmentId, projectId } = workspace;
    if (!appAtomRegistry.get(agentAccessAtom(environmentId)).canOperateThreads) {
      return fail(m(msg("This connection cannot change workspace actions.")));
    }
    const key = agentWorkspaceKey(environmentId, projectId);
    const roleless: WorkspaceScriptChange =
      change.type === "save" ? { ...change, input: withoutScriptRoles(change.input) } : change;
    const scripts = nextWorkspaceScripts(
      appAtomRegistry.get(userWorkspacesAtom)[key]?.scripts ?? [],
      roleless,
    );
    if (scripts === null) return fail(m(msg("Script not found.")));
    const usedElsewhere = agentScriptIds(key).has(change.scriptId);
    const saved = mapAtomCommandResult(
      await updateWorkspace({ environmentId, input: { projectId, scripts } }),
      () => undefined,
    );
    if (saved._tag === "Failure") return saved;
    onScriptsSaved?.();
    try {
      await whenUserSettingsLoaded();
      const keybindings = nextScriptKeybindings(
        readUserSettings().keybindings as ReadonlyArray<KeybindingRule>,
        change,
        usedElsewhere,
      );
      if (keybindings !== null) {
        await updateUserSettings({ keybindings: keybindings as Settings["keybindings"] });
      }
    } catch (error) {
      return AsyncResult.failure(Cause.fail(error));
    }
    return saved;
  };
}
