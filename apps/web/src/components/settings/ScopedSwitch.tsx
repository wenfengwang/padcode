import type { ServerSettings } from "@t3tools/contracts";
import type { ComponentProps } from "react";

import { Switch } from "../ui/switch";
import { useComparedSettingsTargets } from "./useScopedSettings";

export function ScopedSwitch({
  settingKeys,
  checked,
  ...props
}: ComponentProps<typeof Switch> & { settingKeys: readonly (keyof ServerSettings)[] }) {
  const mixed = useComparedSettingsTargets(settingKeys).mixed;
  return <Switch {...props} mixed={mixed} checked={mixed ? false : checked} />;
}
