import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A machine is one sandbox (a Paddock agent) where the user's workspaces live. */
const MachineId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
const MachineName = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

export const Machine = Schema.Struct({
  id: MachineId,
  name: Schema.String,
  createdAt: Schema.String,
});
export type Machine = typeof Machine.Type;

export const MachineListInput = Schema.Struct({});
export type MachineListInput = typeof MachineListInput.Type;

export const MachineListResult = Schema.Struct({
  machines: Schema.Array(Machine),
});
export type MachineListResult = typeof MachineListResult.Type;

export const MachineCreateInput = Schema.Struct({
  name: Schema.optional(MachineName),
});
export type MachineCreateInput = typeof MachineCreateInput.Type;

export const MachineRenameInput = Schema.Struct({
  machineId: MachineId,
  name: MachineName,
});
export type MachineRenameInput = typeof MachineRenameInput.Type;

export const MachineDeleteInput = Schema.Struct({
  machineId: MachineId,
});
export type MachineDeleteInput = typeof MachineDeleteInput.Type;

export class MachineError extends Schema.TaggedError<MachineError>()("MachineError", {
  message: Schema.String,
}) {}
