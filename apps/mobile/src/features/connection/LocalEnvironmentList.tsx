import { T, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { usePadcodeAuth } from "../../state/padcodeAuthState";
import { agentDirectoryAtom, refreshAgents } from "../../state/agents";
import { useOpenServerSessions } from "../layout/workspace/useOpenServerSessions";
import { ConnectionEnvironmentRow } from "./ConnectionEnvironmentRow";

type EnvironmentRowProps = ComponentProps<typeof ConnectionEnvironmentRow>;

export function LocalEnvironmentList({
  environments,
  expandedId,
  onToggle,
  ...rowActions
}: Pick<
  EnvironmentRowProps,
  | "connectionReadOnly"
  | "onReconnect"
  | "onRemove"
  | "onSetEnabled"
  | "onUpdate"
  | "opensDetails"
  | "onMembers"
> & {
  readonly environments: ReadonlyArray<EnvironmentRowProps["environment"]>;
  readonly expandedId: EnvironmentId | null;
  readonly onToggle: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const directory = useAtomValue(agentDirectoryAtom);
  const auth = usePadcodeAuth();
  const servers = new Set(
    AsyncResult.isSuccess(directory) ? directory.value.map((entry) => entry.environmentId) : [],
  );
  const openSessions = useOpenServerSessions(servers);
  if (environments.length === 0 && AsyncResult.isFailure(directory)) {
    const cause = Cause.squash(directory.cause);
    return (
      <View
        collapsable={false}
        className="items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-8"
      >
        <Text className="text-center text-sm leading-normal text-foreground">
          {gt`Could not load servers`}
        </Text>
        {cause instanceof Error ? (
          <Text className="text-center text-sm leading-normal text-foreground-muted">
            {errorDisplayMessage(cause, messages) ?? cause.message}
          </Text>
        ) : null}
        <Button label={gt`Retry`} tone="secondary" onPress={refreshAgents} />
      </View>
    );
  }
  if (
    environments.length === 0 &&
    !(AsyncResult.isSuccess(directory) && directory.value.length === 0)
  ) {
    return (
      <View collapsable={false} className="items-center rounded-[24px] bg-grouped-card px-6 py-8">
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          {gt`Loading servers…`}
        </Text>
      </View>
    );
  }
  if (environments.length === 0) {
    return (
      <View
        collapsable={false}
        className="items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-8"
      >
        <View className="h-12 w-12 items-center justify-center rounded-[16px] bg-subtle">
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={20}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </View>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          {auth.status === "signedOut" ? gt`Not signed in` : gt`No servers yet`}
          {"\n"}
          {auth.status === "signedOut" ? (
            <T>
              Tap <Text className="font-t3-bold text-foreground">+</Text> to sign in with Paddock.
            </T>
          ) : (
            <T>
              Tap <Text className="font-t3-bold text-foreground">+</Text> to add one.
            </T>
          )}
        </Text>
      </View>
    );
  }

  return (
    <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
      {environments.map((environment) => (
        <View key={environment.environmentId} collapsable={false}>
          <ConnectionEnvironmentRow
            environment={environment}
            onOpenSessions={servers.has(environment.environmentId) ? openSessions : undefined}
            expanded={expandedId === environment.environmentId}
            onToggle={() => onToggle(environment.environmentId)}
            {...rowActions}
          />
        </View>
      ))}
    </View>
  );
}
