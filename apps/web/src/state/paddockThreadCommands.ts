import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
} from "@t3tools/client-runtime/paddock-thread-commands";

import { regenerateSessionTitle } from "../padcodeApi";
import { agentScopeFor } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { updateSessionList } from "./readState";

export const paddockThreadCommands = createPaddockThreadCommands({
  client: readPaddockClient,
  scopeFor: agentScopeFor,
  list: updateSessionList,
});

export const paddockTitleRegeneration = createPaddockTitleRegeneration({
  regenerate: regenerateSessionTitle,
  scopeFor: agentScopeFor,
});
