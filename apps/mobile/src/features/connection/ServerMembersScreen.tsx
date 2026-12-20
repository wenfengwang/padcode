import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  serverAccessNotice,
  serverInviteNotice,
  serverRemovalNotice,
  useServerMembers,
} from "@t3tools/client-runtime/padcode-servers";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { padcodeServers } from "../../padcodeApi";
import { agentEntryAtom } from "../../state/agents";

export function ServerMembersScreen({
  route,
}: StaticScreenProps<{ environmentId: EnvironmentId }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const entry = useAtomValue(agentEntryAtom(route.params.environmentId));
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`Members`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Done`}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 py-6"
      >
        {entry?.agent.role === "owner" ? (
          <>
            <Text className="text-xl font-t3-bold text-foreground">{entry.displayName}</Text>
            <Members key={entry.environmentId} agentId={entry.agent.id} />
          </>
        ) : (
          <Text className="text-base text-foreground-muted">{gt`Only the server owner can manage members.`}</Text>
        )}
      </ScreenScrollView>
    </View>
  );
}

function Members({ agentId }: { readonly agentId: string }) {
  const gt = useGT();
  const m = useMessages();
  const { listing, created, busy, failed, refresh, update } = useServerMembers(
    padcodeServers,
    agentId,
  );
  const [copied, setCopied] = useState(false);
  const expiresAt = listing?.inviteExpiresAt;
  const expired = useDeadlinePassed(expiresAt ? Date.parse(expiresAt) : null);
  const active = expiresAt && !expired;
  const disabled = busy || failed;
  return (
    <>
      <Text className="text-base leading-normal text-foreground">{m(serverAccessNotice)}</Text>
      <View className="gap-3 rounded-[20px] bg-grouped-card p-4">
        <Text className="text-sm leading-normal text-foreground-muted">
          {m(serverInviteNotice)}
        </Text>
        {active ? (
          <Text className="text-sm text-foreground">{gt`Expires ${{ time: new Date(expiresAt).toLocaleString() }}`}</Text>
        ) : null}
        {listing ? (
          <>
            {active && created ? (
              <Button
                label={copied ? gt`Copied` : gt`Copy link`}
                tone="primary"
                disabled={disabled}
                onPress={async () => {
                  const ok = await tryCopyTextWithHaptic(created.url, {
                    target: "invitation link",
                  });
                  setCopied(ok);
                  if (!ok) Dialog.alert(gt`Could not copy`, gt`Try again.`);
                }}
              />
            ) : null}
            <Button
              label={active ? gt`Replace link` : gt`Create invitation link`}
              tone={active ? "secondary" : "primary"}
              disabled={disabled}
              onPress={() => {
                setCopied(false);
                void update("replace");
              }}
            />
            {active ? (
              <Button
                label={gt`Revoke link`}
                tone="danger"
                disabled={disabled}
                onPress={() => void update("revoke")}
              />
            ) : null}
          </>
        ) : null}
      </View>
      {failed ? (
        <Text
          accessibilityLiveRegion="polite"
          className="text-sm text-danger-foreground"
        >{gt`Could not update members. Refresh and try again.`}</Text>
      ) : null}
      {listing?.members.length === 0 ? (
        <Text className="text-sm text-foreground-muted">{gt`No other members yet`}</Text>
      ) : null}
      {listing?.members.map(({ userId, name }) => (
        <View key={userId} className="flex-row items-center gap-2">
          <Text className="flex-1 text-base text-foreground">{name || userId}</Text>
          <Button
            label={gt`Remove`}
            size="compact"
            tone="danger"
            disabled={disabled}
            onPress={() =>
              Dialog.confirm({
                title: gt`Remove ${{ name: name || userId }}?`,
                message: m(serverRemovalNotice),
                confirmText: gt`Remove member`,
                destructive: true,
                onConfirm: () => void update({ remove: userId }),
              })
            }
          />
        </View>
      ))}
      <Button label={gt`Refresh`} tone="text" loading={busy} onPress={refresh} />
    </>
  );
}
