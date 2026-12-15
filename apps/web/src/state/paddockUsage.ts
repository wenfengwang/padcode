import { createPaddockUsage } from "@t3tools/client-runtime/paddock-usage";

import { fetchUsagePrices } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentDirectoryAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { userUsagePriceSettingsAtom } from "./userSettings";

const usage = createPaddockUsage({
  client: readPaddockClient,
  agentDirectoryAtom,
  agentSessionsAtom,
  fetchPrices: fetchUsagePrices,
  priceSettingsAtom: userUsagePriceSettingsAtom,
  label: "web-paddock-usage",
});

export const paddockUsageStatusesAtom = usage.usageStatusesAtom;

export function refreshPaddockUsage(windowKey: string): void {
  usage.refreshUsage(appAtomRegistry, windowKey);
}
