import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  NodeId,
  type OrchestrationV2WorkflowAgent,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { type BackgroundTaskSurface } from "../../rightPanelStore";
import { useQuietThreadProjection } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { backgroundRowTitle, useOpenBackgroundRow } from "./ThreadDetailsBackground";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  type BackgroundRow,
  type BackgroundTaskRow,
  type BackgroundWorkflowRow,
  canStopSubagent,
  deriveThreadBackground,
  stopsNativeSubagent,
} from "./threadDetailsBackground.logic";

/** A background shell's or monitor's state and command, or a workflow's agents, with Stop. */
export function BackgroundTaskPane(props: {
  /** The thread whose panel shows the tab. */
  readonly panelRef: ScopedThreadRef;
  readonly surface: BackgroundTaskSurface;
}) {
  const threadRef = scopeThreadRef(props.panelRef.environmentId, props.surface.threadId);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  if (!projection) return null;
  const background = deriveThreadBackground(projection);
  const row = [
    ...background.shells,
    ...background.monitors,
    ...background.workflows,
    ...background.completed,
  ].find((candidate) => candidate.kind !== "agent" && candidate.id === props.surface.itemId);
  return (
    <div data-testid="background-task-pane" className="h-full min-h-0 overflow-y-auto p-4">
      {row === undefined || row.kind === "agent" ? (
        <p className="text-xs text-muted-foreground">
          <T>This background task is no longer available.</T>
        </p>
      ) : row.kind === "workflow" ? (
        <WorkflowDetail
          threadRef={threadRef}
          panelRef={props.panelRef}
          row={row}
          subagent={projection.subagents.find((subagent) => subagent.id === row.id)}
        />
      ) : (
        <CommandDetail threadRef={threadRef} row={row} />
      )}
    </div>
  );
}

function DetailHeader(props: { readonly row: BackgroundRow; readonly stop: ReactNode }) {
  return (
    <div className="mb-4 flex items-start gap-2">
      <h2 className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
        {backgroundRowTitle(props.row)}
      </h2>
      {props.stop}
    </div>
  );
}

function Field(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-2 text-xs">
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="m-0 min-w-0 text-foreground/85">{props.children}</dd>
    </div>
  );
}

function StopButton(props: { readonly label: ReactNode; readonly onStop: () => Promise<boolean> }) {
  const [stopping, setStopping] = useState(false);
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={stopping}
      onClick={() => {
        setStopping(true);
        void props.onStop().then(() => setStopping(false));
      }}
    >
      <SquareIcon aria-hidden className="size-3 fill-current" />
      {props.label}
    </Button>
  );
}

function CommandDetail(props: {
  readonly threadRef: ScopedThreadRef;
  readonly row: BackgroundTaskRow;
}) {
  const { row, threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const canStop = useAtomValue(
    orchestrationEnvironment.stopBackgroundTask.permissionAtom(threadRef.environmentId),
  );
  const stopTask = useAtomCommand(orchestrationEnvironment.stopBackgroundTask);
  const running = row.status === "running" || row.status === "pending" || row.status === "waiting";
  const status = threadRelationshipStatusLabel(row.status, m);
  return (
    <>
      <DetailHeader
        row={row}
        stop={
          running && canStop ? (
            <StopButton
              label={<T>Stop</T>}
              onStop={async () => {
                const result = await stopTask({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId, taskId: row.taskId },
                });
                if (result._tag === "Failure") {
                  toastManager.add({ type: "error", title: gt`Could not stop the task` });
                }
                return result._tag === "Success";
              }}
            />
          ) : null
        }
      />
      <dl className="m-0 flex flex-col gap-2">
        <Field label={gt({ context: "state of a background task" })`Status`}>
          {row.exitCode === null
            ? status
            : gt({ context: "background task state and its exit code" })`${{
                status,
              }} (exit code ${{ exitCode: row.exitCode }})`}
        </Field>
        {row.startedAt === null ? null : (
          <Field label={gt({ context: "how long a background task has run" })`Runtime`}>
            <AgentElapsed agent={row} />
          </Field>
        )}
        {row.command ? (
          <Field label={gt({ context: "a background task's shell command" })`Command`}>
            <div className="rounded-md border border-border bg-muted/20 p-2 font-mono text-xs whitespace-pre-wrap break-words">
              <ShellCommandBlock command={row.command} />
            </div>
          </Field>
        ) : null}
      </dl>
    </>
  );
}

const WORKFLOW_AGENT_STATUS = {
  queued: "pending",
  running: "running",
  completed: "completed",
  failed: "failed",
} as const satisfies Record<OrchestrationV2WorkflowAgent["state"], string>;

function WorkflowDetail(props: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef;
  readonly row: BackgroundWorkflowRow;
  readonly subagent: ThreadStructure["subagents"][number] | undefined;
}) {
  const { row, threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const open = useOpenBackgroundRow(props.panelRef);
  const canOperate = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(threadRef.environmentId),
  );
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const subagent = props.subagent;
  const canStop =
    canOperate &&
    subagent !== undefined &&
    subagent.origin === "provider_native" &&
    stopsNativeSubagent(subagent.driver) &&
    canStopSubagent(subagent);
  const agents = subagent?.workflow?.agents ?? [];
  return (
    <>
      <DetailHeader
        row={row}
        stop={
          canStop ? (
            <StopButton
              label={<T>Stop workflow</T>}
              onStop={async () => {
                const result = await stopWorkflow({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId, subagentId: NodeId.make(row.id) },
                });
                if (result._tag === "Failure") {
                  toastManager.add({ type: "error", title: gt`Could not stop workflow` });
                }
                return result._tag === "Success";
              }}
            />
          ) : null
        }
      />
      <dl className="m-0 mb-4 flex flex-col gap-2">
        <Field label={gt({ context: "state of a background task" })`Status`}>
          {threadRelationshipStatusLabel(row.status, m)}
        </Field>
        {row.startedAt === null ? null : (
          <Field label={gt({ context: "how long a background task has run" })`Runtime`}>
            <AgentElapsed agent={row} />
          </Field>
        )}
      </dl>
      <h3 className="mb-1 text-2xs font-medium text-muted-foreground">
        {gt({ context: "workflow agents that finished, of all its agents" })`${{
          settled: row.settled,
        }}/${{ total: row.total }} agents`}
      </h3>
      {/* A workflow stops as a whole; its agents have no Stop of their own. */}
      <ul className="m-0 list-none p-0">
        {agents.map((agent) => {
          const timing = {
            status: WORKFLOW_AGENT_STATUS[agent.state],
            startedAt:
              agent.startedAt === undefined ? null : new Date(agent.startedAt).toISOString(),
            completedAt:
              agent.completedAt === undefined ? null : new Date(agent.completedAt).toISOString(),
          };
          const childThreadId = agent.childThreadId ?? null;
          return (
            <li key={agent.index}>
              <ThreadDetailsControl
                size="sm"
                variant="ghost"
                part="row"
                multiline
                disabled={childThreadId === null}
                {...(childThreadId === null
                  ? {}
                  : trigger((intent) =>
                      open(
                        {
                          kind: "agent",
                          id: `${row.id}:${agent.index}`,
                          agentType: null,
                          description: agent.label,
                          childThreadId,
                          ...timing,
                        },
                        intent,
                      ),
                    ))}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-sm font-medium leading-4 text-foreground/85">
                    {agent.label}
                  </span>
                  <span className="truncate text-2xs font-normal leading-4 text-muted-foreground">
                    {threadRelationshipStatusLabel(timing.status, m)}
                    {timing.startedAt === null ? null : (
                      <>
                        {" · "}
                        <AgentElapsed agent={timing} compact />
                      </>
                    )}
                  </span>
                </span>
              </ThreadDetailsControl>
            </li>
          );
        })}
      </ul>
    </>
  );
}
