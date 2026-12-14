import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { usageAccessReadsLabel } from "@t3tools/client-runtime/state/usage-access";
import type { EnvironmentId, UsageAccessRequest } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { environmentPresentations } from "../../state/presentation";
import { SettingsSection } from "../settings/components/SettingsSection";

export interface UsageAccessPrompt extends UsageAccessRequest {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

const promptKey = (prompt: UsageAccessPrompt) => `${prompt.environmentId}\0${prompt.instanceId}`;

/** Asks before T3 reads an agent's usage files or sign-in. It stays until every agent is answered. */
export function UsageAccessCard({ prompts }: { readonly prompts: readonly UsageAccessPrompt[] }) {
  const gt = useGT();
  const messages = useMessages();
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const [declined, setDeclined] = useState<ReadonlySet<string>>(() => new Set());
  const saving = false;
  const error: string | null = null;
  const showEnvironment = new Set(prompts.map((prompt) => prompt.environmentId)).size > 1;

  const answer = (_allowSelected: boolean) => Promise.resolve();

  return (
    <View>
      <EmptyState
        variant="plain"
        title={gt`Show agent usage?`}
        detail={gt`Padcode reads these from each agent, system-wide. Pick which agents to allow.`}
      />
      <View className="gap-5">
        <SettingsSection
          footer={gt`You can change this for each agent in web or desktop Settings → Providers.`}
        >
          {prompts.map((prompt) => {
            const key = promptKey(prompt);
            const snapshot = providersByEnvironment
              .get(prompt.environmentId)
              ?.find((provider) => provider.instanceId === prompt.instanceId);
            const label = resolveProviderInstanceDisplayName(
              snapshot ?? { instanceId: prompt.instanceId, driver: prompt.driver },
            );
            const allowed = !declined.has(key);
            return (
              <ListRowLayout
                key={key}
                leading={<ProviderIcon provider={prompt.driver} size={20} />}
                label={label}
                description={
                  showEnvironment
                    ? gt`${{ environment: prompt.environmentLabel }} · ${{ detail: usageAccessReadsLabel(prompt.driver, messages) }}`
                    : usageAccessReadsLabel(prompt.driver, messages)
                }
                disabled={saving}
                accessory={
                  <ThemedSwitch
                    accessibilityLabel={label}
                    disabled={saving}
                    style={{ alignSelf: "center" }}
                    value={allowed}
                    onValueChange={(value) =>
                      setDeclined((current) => {
                        const next = new Set(current);
                        if (value) next.delete(key);
                        else next.add(key);
                        return next;
                      })
                    }
                  />
                }
              />
            );
          })}
        </SettingsSection>
        {error ? <ErrorBanner message={error} /> : null}
        <View className="gap-2.5">
          <Button
            label={gt`Allow`}
            tone="primary"
            fullWidth
            loading={saving}
            disabled={prompts.every((prompt) => declined.has(promptKey(prompt)))}
            onPress={() => void answer(true)}
          />
          <Button
            label={gt`Don't allow`}
            fullWidth
            disabled={saving}
            onPress={() => void answer(false)}
          />
        </View>
      </View>
    </View>
  );
}
