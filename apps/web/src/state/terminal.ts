import { createPaddockTerminalAtoms } from "@t3tools/client-runtime/state/paddock-terminal";

import { m } from "../i18n/messages";
import { agentScopeAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

export const terminalEnvironment = createPaddockTerminalAtoms(
  readPaddockClient,
  sandboxActivity,
  m,
  agentScopeAtom,
);
