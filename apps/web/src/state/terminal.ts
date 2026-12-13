import { createPaddockTerminalAtoms } from "@t3tools/client-runtime/state/paddock-terminal";

import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";

export const terminalEnvironment = createPaddockTerminalAtoms(readPaddockClient, sandboxActivity);
