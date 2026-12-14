import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
} from "@t3tools/client-runtime/paddock-thread-commands";

import { regenerateSessionTitle } from "../padcodeApi";
import { readPaddockClient } from "./paddockClient";

export const paddockThreadCommands = createPaddockThreadCommands({ client: readPaddockClient });

export const paddockTitleRegeneration = createPaddockTitleRegeneration({
  regenerate: regenerateSessionTitle,
});
