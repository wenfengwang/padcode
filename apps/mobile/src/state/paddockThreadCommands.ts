import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
} from "@t3tools/client-runtime/paddock-thread-commands";

import { regenerateSessionTitle } from "../padcodeApi";
import { readPaddockClient } from "./paddockClient";
import { updateSessionList } from "./readState";

export const paddockThreadCommands = createPaddockThreadCommands({
  client: readPaddockClient,
  list: updateSessionList,
});

export const paddockTitleRegeneration = createPaddockTitleRegeneration({
  regenerate: regenerateSessionTitle,
});
