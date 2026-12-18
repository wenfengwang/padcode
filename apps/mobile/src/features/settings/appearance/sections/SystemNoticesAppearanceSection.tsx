import { useAtomValue } from "@effect/atom-react";
import type { SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../../components/ui/AppText";
import * as Dialog from "../../../../components/ui/Dialog";
import {
  updateUserSettings,
  userRoutineNoticeSettingsAtom,
  userSettingsLoadedAtom,
} from "../../../../state/userSettings";
import { SettingsSection } from "../../components/SettingsSection";
import { SettingsSwitchRow } from "../../components/SettingsSwitchRow";

export function SystemNoticesAppearanceSection() {
  const gt = useGT();
  const settings = useAtomValue(userRoutineNoticeSettingsAtom);
  const loaded = useAtomValue(userSettingsLoadedAtom);
  const [saving, setSaving] = useState(false);
  const save = (patch: SettingsPatch) => {
    setSaving(true);
    void updateUserSettings(patch).then((saved) => {
      setSaving(false);
      if (!saved) Dialog.alert(gt`Setting not saved`, gt`An error occurred.`);
    });
  };
  const disabled = saving || !loaded;

  return (
    <View className="gap-3">
      <SettingsSection title={gt`System notices in chat`}>
        <SettingsSwitchRow
          label={gt`Sandbox sleep and wake`}
          value={settings.showSandboxSleepWakeNotices}
          disabled={disabled}
          onValueChange={(value) => save({ showSandboxSleepWakeNotices: value })}
        />
        <SettingsSwitchRow
          label={gt`Sandbox restarts`}
          value={settings.showSandboxRestartNotices}
          disabled={disabled}
          onValueChange={(value) => save({ showSandboxRestartNotices: value })}
        />
        <SettingsSwitchRow
          label={gt`Runtime upgrades`}
          value={settings.showRuntimeUpgradeNotices}
          disabled={disabled}
          onValueChange={(value) => save({ showRuntimeUpgradeNotices: value })}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Show routine notices about the agent's sandbox and runtime. Notices that need you, such as
          a lost sandbox or one that could not start, always show.
        </T>
      </Text>
    </View>
  );
}
