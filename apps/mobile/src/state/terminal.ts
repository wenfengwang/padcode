import {
  createPaddockTerminalAtoms,
  type PaddockTerminalLaunch,
} from "@t3tools/client-runtime/state/paddock-terminal";
import {
  createTerminalSession,
  type TerminalSessionOptions,
} from "@t3tools/client-runtime/state/terminal";
import {
  DEFAULT_TERMINAL_ID,
  type TerminalAttachInput,
  type TerminalOpenInput,
} from "@t3tools/contracts";

import { readPaddockClient } from "./paddockClient";

const paddockTerminals = createPaddockTerminalAtoms(readPaddockClient);

/** The part of a T3 attach or open Paddock keeps; one launch is one attach socket. */
export function paddockTerminalLaunch(
  input: TerminalAttachInput | TerminalOpenInput,
): PaddockTerminalLaunch {
  return {
    threadId: input.threadId,
    terminalId: input.terminalId,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.cols === undefined ? {} : { cols: input.cols }),
    ...(input.rows === undefined ? {} : { rows: input.rows }),
  };
}

export const terminalEnvironment = {
  ...paddockTerminals,
  createSession: (options: TerminalSessionOptions) =>
    createTerminalSession(
      {
        attach: ({ environmentId, input }) =>
          paddockTerminals.attach({ environmentId, input: paddockTerminalLaunch(input) }),
        observe: ({ environmentId, input }) =>
          paddockTerminals.attach({
            environmentId,
            input: { threadId: input.threadId, terminalId: input.terminalId },
          }),
        open: {
          label: paddockTerminals.open.label,
          run: (registry, { environmentId, input }) =>
            paddockTerminals.open.run(registry, {
              environmentId,
              input: paddockTerminalLaunch(input),
            }),
        },
        resize: paddockTerminals.resize,
        write: paddockTerminals.write,
        close: {
          label: paddockTerminals.close.label,
          run: (registry, { environmentId, input }) =>
            paddockTerminals.close.run(registry, {
              environmentId,
              input: {
                threadId: input.threadId,
                terminalId: input.terminalId ?? DEFAULT_TERMINAL_ID,
              },
            }),
        },
      },
      options,
    ),
};
