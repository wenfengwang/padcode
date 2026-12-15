import { useAtomValue } from "@effect/atom-react";
import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";

import { ModelProvidersSettings } from "../components/settings/ModelProvidersSettings";
import {
  AgentHarnessSettings,
  ProviderSettingsPanel,
} from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { agentDirectoryAtom, isAgentAtom } from "../state/agents";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const agents = useAtomValue(agentDirectoryAtom);
  const isAgent = useAtomValue(isAgentAtom(environment?.environmentId ?? null));
  if (environment && isAgent) {
    return (
      <SettingsPageContainer className="@container/providers gap-8">
        <ModelProvidersSettings />
        <AgentHarnessSettings
          key={environment.environmentId}
          agentId={environment.environmentId}
          targetInstanceId={target.instanceId}
        />
      </SettingsPageContainer>
    );
  }
  if (!environment) {
    return (
      <SettingsPageContainer>
        <ModelProvidersSettings />
        {scope.kind === "environment" ||
        (AsyncResult.isSuccess(agents) && agents.value.length === 0) ? (
          <p className="px-4 text-sm text-muted-foreground">
            {scope.kind === "environment"
              ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
              : gt`Connect an environment to set up its providers.`}
          </p>
        ) : null}
      </SettingsPageContainer>
    );
  }
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
      scoped
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
