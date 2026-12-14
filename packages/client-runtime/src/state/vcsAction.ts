import { mFallback, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { type MarkedText, markedTextEnglish } from "../errors/translatable.ts";
import {
  EnvironmentId,
  type EnvironmentId as EnvironmentIdType,
  GitActionProgressPhase,
  type GitActionProgressEvent,
  type GitRunStackedActionResult,
  GitStackedAction,
  type ThreadId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { type AtomCommandResult } from "./runtime.ts";

export const VcsActionOperation = Schema.Literals([
  "refresh_status",
  "run_change_request",
  "pull",
  "switch_ref",
  "create_ref",
  "create_worktree",
  "init",
  "publish_repository",
  "prepare_pull_request_thread",
]);
export type VcsActionOperation = typeof VcsActionOperation.Type;

export interface VcsActionState {
  readonly isRunning: boolean;
  readonly operation: VcsActionOperation | null;
  readonly actionId: string | null;
  readonly action: GitStackedAction | null;
  readonly currentLabel: string | null;
  readonly currentPhaseLabel: string | null;
  readonly hookName: string | null;
  readonly lastOutputLine: string | null;
  readonly phaseStartedAtMs: number | null;
  readonly hookStartedAtMs: number | null;
  readonly error: string | null;
}

export interface VcsActionTarget {
  readonly environmentId: EnvironmentIdType | null;
  readonly cwd: string | null;
}

export interface ResolvedVcsActionTarget {
  readonly environmentId: EnvironmentIdType;
  readonly cwd: string;
}

export interface BeginVcsActionInput {
  readonly operation: VcsActionOperation;
  readonly label: string;
  readonly actionId?: string;
}

export interface RunVcsStackedActionInput {
  readonly actionId: string;
  readonly action: GitStackedAction;
  readonly commitMessage?: string;
  readonly featureBranch?: boolean;
  readonly expectedBranch?: string;
  readonly filePaths?: ReadonlyArray<string>;
  readonly threadId?: ThreadId;
  readonly projectId?: ProjectId;
  readonly onProgress?: (event: GitActionProgressEvent) => void;
}

export class VcsActionUnavailableError extends Schema.TaggedError<VcsActionUnavailableError>()(
  "VcsActionUnavailableError",
  {
    operation: VcsActionOperation,
    environmentId: Schema.NullOr(EnvironmentId),
    cwd: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Source control operation '${{ operation: this.operation.replaceAll("_", " ") }}' is unavailable.`,
    ];
  }
}

export class VcsActionRemoteFailureError extends Schema.TaggedError<VcsActionRemoteFailureError>()(
  "VcsActionRemoteFailureError",
  {
    actionId: Schema.String,
    transportActionId: Schema.String,
    action: GitStackedAction,
    environmentId: EnvironmentId,
    cwd: Schema.String,
    phase: Schema.NullOr(GitActionProgressPhase),
    remoteMessageLength: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      this.phase === null
        ? msg`Source control action '${{ action: this.action }}' failed during execution.`
        : msg`Source control action '${{ action: this.action }}' failed during ${{ phase: this.phase }}.`,
    ];
  }
}

export class VcsActionMissingTerminalEventError extends Schema.TaggedError<VcsActionMissingTerminalEventError>()(
  "VcsActionMissingTerminalEventError",
  {
    actionId: Schema.String,
    transportActionId: Schema.String,
    action: GitStackedAction,
    environmentId: EnvironmentId,
    cwd: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Source control action '${{ action: this.action }}' ended without a terminal result.`,
    ];
  }
}

export class VcsActionTargetKeyParseError extends Schema.TaggedError<VcsActionTargetKeyParseError>()(
  "VcsActionTargetKeyParseError",
  {
    keyLength: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Invalid source control action target key (${this.keyLength} characters).`;
  }
}

export const VcsActionExecutionError = Schema.Union([
  VcsActionRemoteFailureError,
  VcsActionMissingTerminalEventError,
]);
export type VcsActionExecutionError = typeof VcsActionExecutionError.Type;

const EMPTY_VCS_ACTION_STATE = Object.freeze<VcsActionState>({
  isRunning: false,
  operation: null,
  actionId: null,
  action: null,
  currentLabel: null,
  currentPhaseLabel: null,
  hookName: null,
  lastOutputLine: null,
  phaseStartedAtMs: null,
  hookStartedAtMs: null,
  error: null,
});

const nowMs = (): number => DateTime.toEpochMillis(DateTime.nowUnsafe());
let nextLocalActionId = 0;

const vcsActionStateAtom = Atom.family((key: string) => {
  return Atom.make(EMPTY_VCS_ACTION_STATE).pipe(
    Atom.keepAlive,
    Atom.withLabel(`vcs-action:${key}`),
  );
});

const EMPTY_VCS_ACTION_ATOM = Atom.make(EMPTY_VCS_ACTION_STATE).pipe(
  Atom.keepAlive,
  Atom.withLabel("vcs-action:null"),
);

function getVcsActionTargetKey(target: VcsActionTarget): string | null {
  if (target.environmentId === null || target.cwd === null) {
    return null;
  }
  return JSON.stringify([target.environmentId, target.cwd]);
}

export function getVcsActionStateAtom(target: VcsActionTarget) {
  const key = getVcsActionTargetKey(target);
  return key === null ? EMPTY_VCS_ACTION_ATOM : vcsActionStateAtom(key);
}

function createLocalActionId(): string {
  nextLocalActionId += 1;
  return `local-vcs-action:${nextLocalActionId}`;
}

export function beginVcsActionState(
  input: BeginVcsActionInput,
): VcsActionState & { readonly actionId: string } {
  const actionId = input.actionId ?? createLocalActionId();
  const startedAt = nowMs();
  return {
    ...EMPTY_VCS_ACTION_STATE,
    isRunning: true,
    operation: input.operation,
    actionId,
    currentLabel: input.label,
    currentPhaseLabel: input.label,
    phaseStartedAtMs: startedAt,
  };
}

const RUN_ACTION_LABEL = msg("Running source control action");
const ACTION_FAILED_ERROR = msg("Source control action failed.");

function hookRunningText(hookName: string): string | Msg {
  return msg`Running ${{ hook: hookName }}...`;
}

/**
 * The action's progress label in the active language. Labels this module wrote translate;
 * phase labels from the server stay as they are.
 * @public
 */
export function vcsActionLabelText(
  state: Pick<VcsActionState, "currentLabel" | "hookName">,
  resolve: M = mFallback,
): string | null {
  const label = state.currentLabel;
  if (label === RUN_ACTION_LABEL) return resolve(RUN_ACTION_LABEL);
  if (state.hookName !== null && label === markedTextEnglish([hookRunningText(state.hookName)])) {
    return resolve(hookRunningText(state.hookName));
  }
  return label;
}

/** @public The action's error in the active language; messages from the server stay as they are. */
export function vcsActionErrorText(
  state: Pick<VcsActionState, "error">,
  resolve: M = mFallback,
): string | null {
  return state.error === ACTION_FAILED_ERROR ? resolve(ACTION_FAILED_ERROR) : state.error;
}

function failVcsActionState(
  operation: VcsActionOperation,
  actionId: string,
  error: unknown,
): VcsActionState {
  return {
    ...EMPTY_VCS_ACTION_STATE,
    operation,
    actionId,
    error: error instanceof Error ? error.message : ACTION_FAILED_ERROR,
  };
}

export function applyVcsActionProgressEvent(
  current: VcsActionState,
  event: GitActionProgressEvent,
): VcsActionState {
  if (current.actionId !== event.actionId) {
    return current;
  }
  const now = nowMs();

  switch (event.kind) {
    case "action_started":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        phaseStartedAtMs: now,
        hookStartedAtMs: null,
        hookName: null,
        lastOutputLine: null,
        error: null,
      };
    case "phase_started":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        currentLabel: event.label,
        currentPhaseLabel: event.label,
        phaseStartedAtMs: now,
        hookStartedAtMs: null,
        hookName: null,
        lastOutputLine: null,
        error: null,
      };
    case "hook_started":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        currentLabel: markedTextEnglish([hookRunningText(event.hookName)]),
        hookName: event.hookName,
        hookStartedAtMs: now,
        lastOutputLine: null,
        error: null,
      };
    case "hook_output":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        lastOutputLine: event.text,
        error: null,
      };
    case "hook_finished":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        currentLabel: current.currentPhaseLabel,
        hookName: null,
        hookStartedAtMs: null,
        lastOutputLine: null,
        error: null,
      };
    case "action_finished":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        error: null,
      };
    case "action_failed":
      return {
        ...current,
        isRunning: true,
        actionId: event.actionId,
        action: event.action,
        operation: "run_change_request",
        error: event.message,
      };
  }
}

export async function trackVcsAction<A, E>(
  registry: AtomRegistry.AtomRegistry,
  target: VcsActionTarget,
  input: BeginVcsActionInput,
  action: () => Promise<AtomCommandResult<A, E>>,
): Promise<AtomCommandResult<A, E | VcsActionUnavailableError>> {
  const key = getVcsActionTargetKey(target);
  if (key === null) {
    return AsyncResult.failure<never, VcsActionUnavailableError>(
      Cause.fail(
        new VcsActionUnavailableError({
          operation: input.operation,
          environmentId: target.environmentId,
          cwd: target.cwd,
        }),
      ),
    );
  }
  const stateAtom = vcsActionStateAtom(key);
  const next = beginVcsActionState(input);
  registry.set(stateAtom, next);
  const result = await action();
  const current = registry.get(stateAtom);
  if (current.actionId !== next.actionId) {
    return result;
  }
  if (AsyncResult.isSuccess(result) || Cause.hasInterruptsOnly(result.cause)) {
    registry.set(stateAtom, EMPTY_VCS_ACTION_STATE);
  } else {
    registry.set(
      stateAtom,
      failVcsActionState(input.operation, next.actionId, Cause.squash(result.cause)),
    );
  }
  return result;
}

export function resetVcsActionError(
  registry: AtomRegistry.AtomRegistry,
  target: VcsActionTarget,
  operation: VcsActionOperation,
): void {
  const key = getVcsActionTargetKey(target);
  if (key === null) {
    return;
  }
  const stateAtom = vcsActionStateAtom(key);
  const current = registry.get(stateAtom);
  if (!current.isRunning && current.operation === operation) {
    registry.set(stateAtom, EMPTY_VCS_ACTION_STATE);
  }
}

export function trackVcsStackedAction<E, R>(
  registry: AtomRegistry.AtomRegistry,
  target: ResolvedVcsActionTarget,
  input: RunVcsStackedActionInput,
  execute: (
    emit: (event: GitActionProgressEvent) => void,
  ) => Effect.Effect<GitRunStackedActionResult, E, R>,
): Effect.Effect<GitRunStackedActionResult, E, R> {
  const stateAtom = vcsActionStateAtom(JSON.stringify([target.environmentId, target.cwd]));
  const owned = () => registry.get(stateAtom).actionId === input.actionId;
  const clear = Effect.sync(() => {
    if (owned()) registry.set(stateAtom, EMPTY_VCS_ACTION_STATE);
  });
  const emit = (event: GitActionProgressEvent) => {
    if (!owned()) return;
    registry.set(stateAtom, applyVcsActionProgressEvent(registry.get(stateAtom), event));
    try {
      input.onProgress?.(event);
    } catch {}
  };
  return Effect.suspend(() => {
    registry.set(
      stateAtom,
      beginVcsActionState({
        operation: "run_change_request",
        label: RUN_ACTION_LABEL,
        actionId: input.actionId,
      }),
    );
    return execute(emit);
  }).pipe(
    Effect.tap(() => clear),
    Effect.tapError((error) =>
      Effect.sync(() => {
        if (owned()) {
          registry.set(stateAtom, failVcsActionState("run_change_request", input.actionId, error));
        }
      }),
    ),
    Effect.onInterrupt(() => clear),
  );
}
