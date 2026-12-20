import { useGT, plural, part } from "gt-react-native";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

/** The settings scope filter, as an `AppBar` menu. */
export function useSettingsEnvironmentMenu(): AppBarMenu {
  const gt = useGT();
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  return {
    title: gt`Filter settings`,
    icon:
      selectedIds === null && selectedProjectKey === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [
      ...(availableTargets.length > 1 || selectedIds !== null
        ? [
            {
              id: "environments",
              title:
                selectedIds === null
                  ? gt`All servers`
                  : gt`${plural(
                      { count: selectedTargets.length },
                      {
                        one: part`${{ count: selectedTargets.length }} server`,
                        other: part`${{ count: selectedTargets.length }} servers`,
                      },
                    )}`,
              items: [
                {
                  id: "all",
                  title: gt`All connected servers`,
                  selected: selectedIds === null,
                  onPress: selectAll,
                },
                ...availableTargets.map((entry) => ({
                  id: `environment:${entry.environmentId}`,
                  title: entry.label,
                  icon: ENVIRONMENT_MACHINE_SYMBOLS[
                    resolveEnvironmentMachineKind(entry.serverConfig)
                  ],
                  subtitle: entry.displayUrl ?? undefined,
                  selected: selectedIds === null || selectedIds.has(entry.environmentId),
                  onPress: () => toggleEnvironment(entry.environmentId),
                })),
              ],
            },
          ]
        : []),
      {
        id: "projects",
        title:
          selectableProjectGroups.find((group) => group.key === selectedProjectKey)?.label ??
          (selectedProjectKey === null ? gt`All folders` : gt`Unavailable folder`),
        items: [
          {
            id: "project:all",
            title: gt`All folders`,
            selected: selectedProjectKey === null,
            onPress: () => selectProject(null),
          },
          ...selectableProjectGroups.map((group) => ({
            id: `project:${group.key}`,
            title: group.archived ? gt`${{ project: group.label }} · Archived` : group.label,
            subtitle:
              selectedTargets.length > 1
                ? selectedTargets.find(
                    (target) => target.environmentId === group.representative.environmentId,
                  )?.label
                : undefined,
            selected: selectedProjectKey === group.key,
            onPress: () => selectProject(group.key),
          })),
        ],
      },
    ],
  };
}
