import {
  type ChatAttachment,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2RunStatus,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderReplayTranscript,
  type ProviderUserInputAnswers,
  type RuntimeMode,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";

import type {
  OrchestratorV2ScenarioResult,
  OrchestratorV2ScenarioStep,
} from "../OrchestratorScenario.ts";
import type { RuntimePolicyV2Override } from "../../RuntimePolicy.ts";

export type OrchestratorFixtureInputStep =
  | {
      readonly type: "message";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
    }
  | {
      /** Forks the thread at a run into a second thread, then sends `text` there. */
      readonly type: "fork";
      readonly fromRunIndex: number;
      readonly text: string;
    }
  | {
      readonly type: "queue_message";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly createdBy?: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["createdBy"];
      readonly creationSource?: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" }
      >["creationSource"];
    }
  | {
      readonly type: "cancel_queued_run";
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "await_run_status";
      readonly targetRunIndex: number;
      readonly status: OrchestrationV2RunStatus;
      readonly waitForTurnItemType?: OrchestrationV2TurnItem["type"];
    }
  | {
      /** Replay finishes background-held runs through the adapter's debounce receipt. */
      readonly type: "finish_held_run";
      readonly targetRunIndex: number;
      readonly status: OrchestrationV2RunStatus;
    }
  | {
      readonly type: "capture_shell_snapshot";
      readonly key: string;
    }
  | {
      readonly type: "release_replay_gate";
      readonly label: string;
    }
  | {
      readonly type: "steer";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "restart";
      readonly text: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "interrupt";
      readonly targetRunIndex: number;
      readonly waitForTurnItemType?: OrchestrationV2TurnItem["type"];
      /** With waitForTurnItemType: wait until that item has this status. */
      readonly waitForTurnItemStatus?: OrchestrationV2TurnItem["status"];
      /** With waitForTurnItemType: wait for it in one of the run's subagent threads. */
      readonly inSubagentThread?: boolean;
    }
  | {
      readonly type: "stop_background_work";
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "release_replay_gate_after_waiting";
      readonly label: string;
      readonly targetRunIndex: number;
    }
  | {
      readonly type: "approve_next_runtime_request";
      readonly decision?: Extract<
        OrchestrationV2Command,
        { readonly type: "runtime-request.respond" }
      >["decision"];
      readonly shellSnapshotKeyWhilePending?: string;
    }
  | {
      readonly type: "answer_next_user_input_request";
      readonly answers: ProviderUserInputAnswers;
    }
  | {
      readonly type: "rollback";
      readonly checkpointScopeSuffix: string;
      readonly checkpointSuffix: string;
    }
  | {
      readonly type: "advance_clock";
      readonly duration: Duration.Input;
      /** The jump idle-releases the provider session; later steps wait for that release. */
      readonly releasesProviderSession?: boolean;
    }
  | {
      /** Picks another model of the same provider instance; later messages use it. */
      readonly type: "set_model";
      readonly model: string;
    };

export interface OrchestratorFixtureInput {
  readonly interactionMode?: ProviderInteractionMode;
  readonly runtimeMode?: RuntimeMode;
  /** Files committed before replay, keyed by relative path; seed the same files when recording so workspace reads match. */
  readonly workspaceFiles?: Readonly<Record<string, string>>;
  readonly steps: ReadonlyArray<OrchestratorFixtureInputStep>;
}

export interface ProviderOrchestratorReplayVariant {
  readonly driver: ProviderDriverKind;
  readonly transcriptFile: URL;
  readonly recordedScenario?: string;
  readonly transcriptEntriesThroughLabel?: string;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicyOverride?: RuntimePolicyV2Override;
  readonly runContinuationWorker?: boolean;
  readonly expectedAbsentWorkspacePaths?: ReadonlyArray<string>;
  readonly assertOutput: (
    result: OrchestratorV2ScenarioResult,
    transcript: ProviderReplayTranscript,
  ) => void;
}

export interface OrchestratorReplayFixture {
  readonly name: string;
  readonly buildInput: () => OrchestratorFixtureInput;
  readonly providers: ReadonlyArray<ProviderOrchestratorReplayVariant>;
}

export interface MaterializedOrchestratorFixtureInput {
  readonly commands: ReadonlyArray<OrchestrationV2Command>;
  readonly steps: ReadonlyArray<OrchestratorV2ScenarioStep>;
  readonly projectionThreadIds: ReadonlyArray<ThreadId>;
}

export interface FixtureIds {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}

export const CODEX_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6-luna",
} satisfies ModelSelection;

export const CLAUDE_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} satisfies ModelSelection;

export const GROK_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("grok"),
  model: "grok-build",
} satisfies ModelSelection;
