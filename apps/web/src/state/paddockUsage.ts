import { createPaddockUsage } from "@t3tools/client-runtime/paddock-usage";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentDirectoryAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";

const usage = createPaddockUsage({
  client: readPaddockClient,
  agentDirectoryAtom,
  agentSessionsAtom,
  label: "web-paddock-usage",
});

export const paddockUsageStatusesAtom = usage.usageStatusesAtom;

export function refreshPaddockUsage(windowKey: string): void {
  usage.refreshUsage(appAtomRegistry, windowKey);
}
