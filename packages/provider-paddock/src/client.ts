import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { PaddockSettings } from "./settings.ts";

// No icon: each snapshot names the harness's driver in `iconDriverKind`.
export const paddockClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("paddock"),
  label: "Paddock",
  settingsSchema: PaddockSettings,
  hasDefaultInstance: false,
  supportsProviderHandoff: false,
});
