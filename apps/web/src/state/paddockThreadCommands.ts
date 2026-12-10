import { createPaddockThreadCommands } from "@t3tools/client-runtime/paddock-thread-commands";

import { readPaddockClient } from "./paddockClient";

export const paddockThreadCommands = createPaddockThreadCommands({ client: readPaddockClient });
