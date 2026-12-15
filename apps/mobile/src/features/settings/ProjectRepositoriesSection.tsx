import { useAtomValue } from "@effect/atom-react";
import { agentSandboxLabel } from "@t3tools/client-runtime/agents/sandbox-status";
import {
  appendTrackedFolders,
  suggestedTrackedFolders,
} from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  PROJECT_TRACKED_FOLDERS_MAX,
  type ProjectTrackedFolder,
  type WorkspaceFolderState,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { listAgentRepositories, useAgentAccess } from "../../state/agentFiles";
import { agentSandboxStatusAtom, isAgentAtom } from "../../state/agents";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

const FOLDER_STATE_LABELS: Record<WorkspaceFolderState, string | Msg> = {
  git: msg("Git repository"),
  plain: msg({ context: "a plain folder that is not a Git repository" })`Folder`,
  missing: msg({ context: "folder state: not found on disk" })`Missing`,
};

/**
 * Tracked folders are paths on one environment, so each checkout gets its own section. An agent
 * workspace lists the repositories found in its folder and has no tracked folders to change.
 */
export function ProjectRepositoriesSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
  const tracked = member.trackedFolders ?? [];
  const isAgent = useAtomValue(isAgentAtom(member.environmentId));
  const canEdit =
    useEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope) && !isAgent;
  const canReadT3Files = useEnvironmentScope(member.environmentId, AuthFilesystemReadScope);
  const agentAccess = useAgentAccess(isAgent ? member.environmentId : null);
  const sandbox = useAtomValue(agentSandboxStatusAtom(isAgent ? member.environmentId : null));
  const sandboxText =
    sandbox === null || sandbox.state === "awake" || sandbox.state === "unknown"
      ? null
      : agentSandboxLabel(sandbox, m).text;
  const canReadFiles = isAgent ? agentAccess.canReadFiles : canReadT3Files;
  const target = { environmentId: member.environmentId, input: { projectId: member.id } };
  // Read from disk: the project's own copy of the list can be a moment behind a clone.
  const listQuery = useEnvironmentQuery(
    canReadFiles
      ? isAgent
        ? listAgentRepositories(target)
        : filesystemEnvironment.listFolders(target)
      : null,
  );
  const folders: ReadonlyArray<ProjectTrackedFolder & { state?: WorkspaceFolderState }> =
    listQuery.data?.folders ?? tracked;
  // Only a workspace file's folders are offered: the rest is found without asking.
  const scanQuery = useEnvironmentQuery(
    canReadFiles && !isAgent
      ? filesystemEnvironment.scanFolders({
          environmentId: member.environmentId,
          input: { workspaceRoot: member.workspaceRoot },
        })
      : null,
  );
  const suggested = suggestedTrackedFolders(folders, scanQuery.data?.folders ?? []);
  const updateProject = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const [isSaving, setIsSaving] = useState(false);
  // A save builds on the listed folders, so it waits for the list that follows the last one.
  const isBusy = isSaving || listQuery.isPending;
  const added = folders.filter((folder) => folder.discovered !== true);

  // One folder in or out: the server applies it to its own list, which another client may have
  // changed while a confirmation was open here.
  const save = async (
    change: { readonly track: ProjectTrackedFolder } | { readonly untrack: string },
  ) => {
    setIsSaving(true);
    const result = await updateProject({
      environmentId: member.environmentId,
      input: {
        projectId: member.id,
        ...("track" in change
          ? { trackFolders: [{ path: change.track.path, name: change.track.name }] }
          : { untrackFolders: [change.untrack] }),
      },
    });
    setIsSaving(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          gt`Failed to update repositories`,
          error instanceof Error ? error.message : gt`An error occurred.`,
        );
      }
      return;
    }
    listQuery.refresh();
  };

  const remove = (folder: ProjectTrackedFolder) =>
    Dialog.confirm({
      title: gt`Remove folder`,
      message: gt`Agents in this workspace stop working in ${{ name: folder.name }}. Files on disk are not touched.`,
      confirmText: gt({ context: "verb, removes a folder from the project" })`Remove`,
      destructive: true,
      onConfirm: () => void save({ untrack: folder.path }),
    });

  const add = (folder: ProjectTrackedFolder) => {
    const next = appendTrackedFolders(added, [folder]);
    if (next === null) {
      Dialog.alert(
        gt`Too many folders`,
        gt`A workspace can cover up to ${{ max: PROJECT_TRACKED_FOLDERS_MAX }} folders.`,
      );
      return;
    }
    void save({ track: folder });
  };

  const agentStatus =
    !isAgent || listQuery.data !== null
      ? null
      : !canReadFiles
        ? agentAccess.isPending
          ? gt`Loading repositories…`
          : (agentAccess.error ?? gt`You cannot read files on this agent.`)
        : (listQuery.error ?? sandboxText ?? gt`Loading repositories…`);

  if (agentStatus !== null) {
    return (
      <SettingsSection title={props.title} footer={agentStatus}>
        {null}
      </SettingsSection>
    );
  }

  if (folders.length === 0 && suggested.length === 0) {
    return (
      <SettingsSection
        title={props.title}
        footer={
          listQuery.error ??
          gt`Repositories inside this workspace's folder are part of it as soon as they are there.`
        }
      >
        {null}
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title={props.title} {...(listQuery.error ? { footer: listQuery.error } : {})}>
      {folders.map((folder) => (
        <ListRowLayout
          key={folder.path}
          icon="folder"
          label={folder.name}
          description={folder.path}
          meta={
            folder.state === undefined ? undefined : (
              <Text
                textRole="footnote"
                className={
                  folder.state === "missing" ? "text-warning-foreground" : "text-foreground-muted"
                }
              >
                {m(FOLDER_STATE_LABELS[folder.state])}
              </Text>
            )
          }
          accessory={
            // A repository inside the project folder is there for as long as it is on disk.
            folder.discovered === true ? undefined : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ name: folder.name }} from the workspace`}
                disabled={!canEdit || isBusy}
                onPress={() => remove(folder)}
                className="rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
              >
                <Text className="font-t3-medium text-xs text-danger-foreground">
                  <T context="verb, removes a folder from the project">Remove</T>
                </Text>
              </Pressable>
            )
          }
        />
      ))}
      {suggested.map((folder) => (
        <ListActionRow
          key={folder.path}
          icon="plus"
          label={gt`Add ${{ name: folder.name }}`}
          description={gt`Listed in the workspace file · ${{ path: folder.path }}`}
          disabled={!canEdit || isBusy}
          onPress={() => add(folder)}
        />
      ))}
    </SettingsSection>
  );
}
