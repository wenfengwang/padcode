import { createPaddockTerminalAtoms } from "@t3tools/client-runtime/state/paddock-terminal";

import { readPaddockClient } from "./paddockClient";

export const terminalEnvironment = createPaddockTerminalAtoms(readPaddockClient);
