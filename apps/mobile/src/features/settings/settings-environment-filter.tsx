import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import {
  selectSettingsTargets,
  type SettingsTargetOf,
} from "@t3tools/client-runtime/state/shared-settings";
import { useLocale, useMessages } from "gt-react-native";
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

import type { MessageResolver } from "../../i18n/messages";
import { agentEnvironmentIdsAtom } from "../../state/agents";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { toggleSettingsEnvironment } from "./settings-environment-filter.logic";

export type SettingsTarget = SettingsTargetOf<EnvironmentPresentation>;

// Several mounted Settings components read the scope at once (the list, its header, a page and
// its editor), so share the derived lists across them for the same inputs.
const targetsCache = new WeakMap<
  readonly EnvironmentPresentation[],
  WeakMap<
    ReadonlySet<EnvironmentId>,
    ReturnType<typeof selectSettingsTargets<EnvironmentPresentation>>
  >
>();
const groupsCache = new WeakMap<
  object,
  Map<string, Map<string, ReturnType<typeof buildProjectGroups>>>
>();

function settingsTargets(
  environments: readonly EnvironmentPresentation[],
  agentIds: ReadonlySet<EnvironmentId>,
) {
  let byAgents = targetsCache.get(environments);
  if (!byAgents) targetsCache.set(environments, (byAgents = new WeakMap()));
  let targets = byAgents.get(agentIds);
  if (!targets) {
    targets = selectSettingsTargets(environments, agentIds);
    byAgents.set(agentIds, targets);
  }
  return targets;
}

function settingsProjectGroups(
  projects: Parameters<typeof buildProjectGroups>[0]["projects"],
  groupingMode: Parameters<typeof buildProjectGroups>[0]["settings"]["sidebarProjectGroupingMode"],
  resolve: MessageResolver,
  locale: string,
) {
  let byLocale = groupsCache.get(projects);
  if (!byLocale) groupsCache.set(projects, (byLocale = new Map()));
  let byMode = byLocale.get(locale);
  if (!byMode) byLocale.set(locale, (byMode = new Map()));
  let groups = byMode.get(groupingMode);
  if (!groups) {
    groups = [
      ...buildProjectGroups(
        {
          projects,
          settings: {
            sidebarProjectGroupingMode: groupingMode,
            sidebarProjectGroupingOverrides: {},
          },
        },
        resolve,
      ),
    ].sort((left, right) => left.label.localeCompare(right.label, locale));
    byMode.set(groupingMode, groups);
  }
  return groups;
}

interface SettingsEnvironmentSelection {
  readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  readonly selectedProjectKey: string | null;
  readonly setSelectedIds: Dispatch<SetStateAction<ReadonlySet<EnvironmentId> | null>>;
  readonly selectProject: (projectKey: string | null) => void;
  /** The selection as of now, for async work that outlives the render it started in. */
  readonly getSelectedProjectKey: () => string | null;
}

const SettingsEnvironmentSelectionContext = createContext<SettingsEnvironmentSelection | null>(
  null,
);

/**
 * Holds the Settings scope selection across Settings pages, which are separate root routes.
 * It stays mounted for the whole app, so it keeps only the selection; the environment and
 * project data is derived in the hook, by the Settings pages that are mounted. The selection
 * resets when Settings closes.
 */
export function SettingsEnvironmentFilterProvider(props: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  // Written only by selectProject, so it can keep a key that the close reset below cleared.
  // Its one reader, a project removal that finishes after Settings closed, then clears an
  // already empty selection, which is harmless.
  const currentProjectKey = useRef<string | null>(null);
  if (!props.open && (selectedIds !== null || selectedProjectKey !== null)) {
    setSelectedIds(null);
    setSelectedProjectKey(null);
  }
  const selectProject = (projectKey: string | null) => {
    currentProjectKey.current = projectKey;
    setSelectedProjectKey(projectKey);
  };
  const getSelectedProjectKey = () => currentProjectKey.current;
  const value = {
    selectedIds,
    selectedProjectKey,
    setSelectedIds,
    selectProject,
    getSelectedProjectKey,
  };
  return (
    <SettingsEnvironmentSelectionContext value={value}>
      {props.children}
    </SettingsEnvironmentSelectionContext>
  );
}

export function useSettingsEnvironmentFilter() {
  const selection = useContext(SettingsEnvironmentSelectionContext);
  if (selection === null) throw new Error("Settings environment filter provider is missing.");
  const { selectedIds, selectedProjectKey, setSelectedIds, selectProject, getSelectedProjectKey } =
    selection;
  const { environments } = useEnvironments();
  const projects = useProjects();
  const groupingSettings = useMobileProjectGroupingSettings();
  const groupingMode = groupingSettings.sidebarProjectGroupingMode;
  const messages = useMessages();
  const locale = useLocale();
  const projectGroups = settingsProjectGroups(projects, groupingMode, messages, locale);
  const agentIds = useAtomValue(agentEnvironmentIdsAtom);
  const split = settingsTargets(environments, agentIds);
  const availableTargets = split.targets;
  const selectedTargets = useMemo(
    () =>
      availableTargets.filter(
        (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
      ),
    [availableTargets, selectedIds],
  );
  const t3 = useMemo(
    () => ({
      availableTargets: split.t3.targets,
      selectedTargets: split.t3.targets.filter(
        (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
      ),
    }),
    [split, selectedIds],
  );
  const agents = useMemo(
    () => ({
      availableTargets: split.agents.targets,
      selectedTargets: split.agents.targets.filter(
        (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
      ),
    }),
    [split, selectedIds],
  );
  const selectableProjectGroups = useMemo(
    () =>
      projectGroups.filter((group) =>
        group.members.some((member) =>
          selectedTargets.some((target) => target.environmentId === member.project.environmentId),
        ),
      ),
    [projectGroups, selectedTargets],
  );
  return useMemo(
    () => ({
      availableTargets,
      selectedTargets,
      t3,
      agents,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      selectProject,
      getSelectedProjectKey,
      selectAll: () => setSelectedIds(null),
      toggleEnvironment: (environmentId: EnvironmentId) =>
        setSelectedIds((current) =>
          toggleSettingsEnvironment(current, availableTargets, environmentId, environments),
        ),
    }),
    [
      environments,
      availableTargets,
      selectedTargets,
      t3,
      agents,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      setSelectedIds,
      selectProject,
      getSelectedProjectKey,
    ],
  );
}
