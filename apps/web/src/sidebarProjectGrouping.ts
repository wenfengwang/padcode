import { groupBy } from "effect/Array";
import type {
  EnvironmentId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroup,
  isPickableProjectMember,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { agentScratchProject } from "@t3tools/client-runtime/paddock-workspace-commands";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "./i18n/messages";
import type { Project } from "./types";

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string | Msg> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next = { ...overrides };
  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;
  return next;
}

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  serverScope?: boolean;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  allRemoteMembersAreDesktopLocal: boolean;
  allRemoteMembersAreWsl: boolean;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
  pinned: boolean;
  archived: boolean;
}

export function projectGroupsSpanEnvironments(
  groups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjects">>,
): boolean {
  const environmentIds = new Set<EnvironmentId>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      environmentIds.add(member.environmentId);
      if (environmentIds.size > 1) return true;
    }
  }
  return false;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
}

export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch && !group.serverScope) return group.projectKey;
  const project =
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ??
    group.memberProjects.find((member) => member.environmentId === projectRef?.environmentId) ??
    group;
  return (
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId: null }).get(
      derivePhysicalProjectKey(project),
    ) ?? group.projectKey
  );
}

export function resolveSidebarProjectScopeKey(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly key: string | null;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string | null {
  if (input.key === null) return null;
  const group =
    input.groups.find((candidate) => candidate.projectKey === input.key) ??
    input.groups.find(
      (candidate) =>
        candidate.isScratch &&
        resolveScratchProjectScopeKey(input.key, candidate.memberProjects, input.settings) ===
          candidate.projectKey,
    );
  return group?.projectKey ?? (input.canClearMissingScope ? null : input.key);
}

export function resolveSidebarProjectScopeKeys(input: {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}): string[] {
  return [
    ...new Set(input.keys.flatMap((key) => resolveSidebarProjectScopeKey({ ...input, key }) ?? [])),
  ];
}

const SERVER_SCOPE_PREFIX = "server:";

export function serverScopeKey(environmentId: EnvironmentId) {
  return `${SERVER_SCOPE_PREFIX}${environmentId}`;
}

/** null means all servers; an empty selection has no loaded target and must not fall back. */
export function selectedServerItems<T extends { readonly environmentId: EnvironmentId }>(
  keys: readonly string[],
  items: readonly T[],
): T[] | null {
  const scopes = keys.filter((key) => key.startsWith(SERVER_SCOPE_PREFIX));
  return scopes.length === 0
    ? null
    : items.filter((item) => scopes.includes(serverScopeKey(item.environmentId)));
}

function buildServerGroups(
  projects: ReadonlyArray<Project>,
  label: (environmentId: EnvironmentId) => string | null,
): ProjectGroup<Project>[] {
  return Object.values(groupBy(projects, (project) => project.environmentId)).map((folders) => {
    const environmentId = folders[0].environmentId;
    const root = agentScratchProject(folders, environmentId) ?? folders[0]!;
    return {
      key: serverScopeKey(environmentId),
      label: label(environmentId) ?? root.title,
      representative: root,
      members: folders.map((project) => ({
        project,
        physicalProjectKey: derivePhysicalProjectKey(project),
      })),
      memberProjectRefs: folders.map((project) => scopeProjectRef(environmentId, project.id)),
      pinned: root.pinnedAt != null,
      archived: false,
    };
  });
}

// Repository preferences group folders on the same server only.
function folderGroupKey(project: Project, key: string) {
  return key === derivePhysicalProjectKey(project) ? key : `${project.environmentId}:${key}`;
}

export function folderSettingsKey(project: Project, settings: ProjectGroupingSettings) {
  return folderGroupKey(project, deriveLogicalProjectKeyFromSettings(project, settings));
}

function buildFolderGroups(
  input: Parameters<typeof buildProjectGroups<Project>>[0],
  resolve: MessageResolver = m,
) {
  if (input.groupScratchProjects) return buildProjectGroups(input, resolve);
  return Object.values(groupBy(input.projects, (project) => project.environmentId)).flatMap(
    (projects) =>
      buildProjectGroups({ ...input, projects }, resolve).map((group) => ({
        ...group,
        key: folderGroupKey(group.representative, group.key),
      })),
  );
}

export function buildPhysicalToLogicalProjectKeyMap(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
}): Map<string, string> {
  const mapping = new Map<string, string>();
  const groups = buildFolderGroups({
    projects: input.projects,
    settings: input.settings,
    preferredEnvironmentId: input.primaryEnvironmentId,
  });
  for (const group of groups) {
    for (const member of group.members) {
      mapping.set(member.physicalProjectKey, group.key);
    }
  }
  return mapping;
}

interface SnapshotDisplay {
  primaryEnvironmentId: EnvironmentId | null;
  resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
  isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
  isWslEnvironment?: (environmentId: EnvironmentId) => boolean;
  byServer?: boolean;
}

export function buildSidebarProjectSnapshots(
  input: SnapshotDisplay & {
    projects: ReadonlyArray<Project>;
    settings: ProjectGroupingSettings;
    groupScratchProjects?: boolean;
  },
  resolve: MessageResolver = m,
): SidebarProjectSnapshot[] {
  const groups = input.byServer
    ? buildServerGroups(input.projects, input.resolveEnvironmentLabel)
    : buildFolderGroups(
        {
          projects: input.projects,
          groupScratchProjects: input.groupScratchProjects ?? false,
          settings: input.settings,
          preferredEnvironmentId: input.primaryEnvironmentId,
        },
        resolve,
      );
  return sidebarSnapshotsFromGroups(groups, input);
}

export function sidebarSnapshotsFromGroups(
  groups: ReadonlyArray<ProjectGroup<Project>>,
  input: SnapshotDisplay,
): SidebarProjectSnapshot[] {
  return groups.map((group): SidebarProjectSnapshot => {
    const members = group.members.map(
      ({ physicalProjectKey, project }): SidebarProjectGroupMember => ({
        ...project,
        physicalProjectKey,
        environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
      }),
    );
    const representative =
      members.find(
        (member) =>
          member.environmentId === group.representative.environmentId &&
          member.id === group.representative.id,
      ) ?? members[0]!;

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);
    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;
    const remoteMembers = members.filter(
      (member) =>
        input.primaryEnvironmentId !== null && member.environmentId !== input.primaryEnvironmentId,
    );
    const remoteEnvironmentLabels = remoteMembers
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);
    const isDesktopLocal = input.isDesktopLocalEnvironment ?? (() => false);
    const isWsl = input.isWslEnvironment ?? (() => false);
    const allRemoteMembersAreDesktopLocal =
      remoteMembers.length > 0 &&
      remoteMembers.every((member) => isDesktopLocal(member.environmentId));
    const allRemoteMembersAreWsl =
      remoteMembers.length > 0 && remoteMembers.every((member) => isWsl(member.environmentId));

    return {
      ...representative,
      projectKey: group.key,
      ...(input.byServer ? { serverScope: true } : {}),
      displayName: group.label,
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      allRemoteMembersAreDesktopLocal,
      allRemoteMembersAreWsl,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      remoteEnvironmentLabels,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(
      (member) => isPickableProjectMember(member) || (group.serverScope && group.id === member.id),
    );
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;
    const preferredProject = preferredProjectRef
      ? (members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        ) ??
        (group.serverScope
          ? null
          : selectGroupDefaultProject(
              members.filter(
                (project) => project.environmentId === preferredProjectRef.environmentId,
              ),
            )))
      : null;
    const targetProject =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!targetProject) return [];

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}
