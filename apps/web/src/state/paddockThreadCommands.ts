import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
} from "@t3tools/client-runtime/paddock-thread-commands";

import { regenerateSessionTitle } from "../padcodeApi";
import { agentScopeFor } from "./agents";
import { readPaddockClient } from "./paddockClient";

export const paddockThreadCommands = createPaddockThreadCommands({
  client: readPaddockClient,
  scopeFor: agentScopeFor,
});

export const paddockTitleRegeneration = createPaddockTitleRegeneration({
  regenerate: regenerateSessionTitle,
  scopeFor: agentScopeFor,
});
