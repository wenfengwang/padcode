import { createPaddockSandboxActivity } from "@t3tools/client-runtime/state/paddock-sandbox";

import { readPaddockClient } from "./paddockClient";

export const sandboxActivity = createPaddockSandboxActivity(readPaddockClient);
