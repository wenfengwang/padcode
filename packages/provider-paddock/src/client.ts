import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { PaddockSettings } from "./settings.ts";

// Registry entry only: no icon, so clients show their generic initials fallback.
export const paddockClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("paddock"),
  label: "Paddock",
  settingsSchema: PaddockSettings,
});
