import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { createContext, type ReactNode, useContext } from "react";

import { agentEnvironmentIdsAtom } from "../../state/agents";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
  resolveScopedSettingsTargets,
  selectScopedSettingsEnvironments,
} from "./scopedSettings";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import { selectSingleEnvironmentScope } from "./settingsScopeAxis";

function useResolvedSettingsScope(rawSearch: SettingsScopeSearch, singleEnvironment: boolean) {
  const groups = useSettingsProjectGroups();
  const { environments: availableEnvironments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const m = useMessages();
  const search = singleEnvironment
    ? selectSingleEnvironmentScope(
        rawSearch,
        resolveSettingsScope(rawSearch, groups, availableEnvironments, m),
        availableEnvironments,
        primaryEnvironmentId,
      )
    : rawSearch;
  const scope = resolveSettingsScope(search, groups, availableEnvironments, m);
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const agentIds = useAtomValue(agentEnvironmentIdsAtom);
  const selected = selectScopedSettingsEnvironments(
    scope,
    availableEnvironments,
    primaryEnvironmentId,
    agentIds,
  );
  const resolveTargets = ({
    connectedEnvironments,
    environment,
  }: Pick<typeof selected, "connectedEnvironments" | "environment">) => {
    const targets = resolveScopedSettingsTargets(
      scope,
      applyPendingScopedWrites(connectedEnvironments, pendingWrites),
    );
    const target =
      targets.find((candidate) => candidate.environmentId === environment?.environmentId) ??
      targets[0] ??
      null;
    return { targets, target };
  };
  return {
    scope,
    groups,
    search,
    ...selected,
    ...resolveTargets(selected),
    t3: { ...selected.t3, ...resolveTargets(selected.t3) },
    agents: { ...selected.agents, ...resolveTargets(selected.agents) },
  };
}

const SettingsScopeContext = createContext<
  | (ReturnType<typeof useResolvedSettingsScope> & {
      singleEnvironment: boolean;
      deviceOnly: boolean;
      search: SettingsScopeSearch;
      selectScope: (next: SettingsScopeSearch) => void;
    })
  | null
>(null);

export function SettingsScopeProvider({
  search,
  onChange,
  children,
  singleEnvironment = false,
  deviceOnly = false,
}: {
  singleEnvironment?: boolean;
  /** The page hides the scope picker, so its client settings save for this device. */
  deviceOnly?: boolean;
  search: SettingsScopeSearch;
  onChange: (next: SettingsScopeSearch) => void;
  children: ReactNode;
}) {
  const resolved = useResolvedSettingsScope(search, singleEnvironment);
  const value = { ...resolved, singleEnvironment, deviceOnly, selectScope: onChange };
  return <SettingsScopeContext value={value}>{children}</SettingsScopeContext>;
}

export function useOptionalSettingsScope() {
  return useContext(SettingsScopeContext);
}

export function useSettingsScope() {
  const scope = useOptionalSettingsScope();
  if (scope === null) throw new Error("Settings scope must be read inside SettingsScopeProvider.");
  return scope;
}
