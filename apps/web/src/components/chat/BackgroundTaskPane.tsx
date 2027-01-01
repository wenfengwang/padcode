import { useAtomValue } from "@effect/atom-react";
import type { Session, Thread } from "@paddockai/client";
import { useTask, useThread, useThreads } from "@paddockai/react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BackgroundRow,
  type BackgroundTaskRow,
  type BackgroundWorkflowRow,
  paddockTaskRow,
  paddockWorkflowRow,
} from "@t3tools/client-runtime/paddock-background";
import {
  paddockWorkflowMembers,
  paddockWorkflowSubagent,
} from "@t3tools/client-runtime/paddock-child-threads";
import {
  type PaddockWorkflowRoster,
  paddockWorkflowRosterNote,
  usePaddockWorkflowRoster,
} from "@t3tools/client-runtime/paddock-workflow-roster";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { isOrchestrationV2WorkActive, NodeId, type ScopedThreadRef } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useMessages } from "gt-react";
import { SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { cn } from "~/lib/utils";
import { type BackgroundTaskSurface } from "../../rightPanelStore";
import { agentAccessAtom } from "../../state/agents";
import { useQuietThreadProjection } from "../../state/entities";
import { usePaddockChildTasks } from "../../state/paddockChildThreads";
import { usePaddockThread } from "../../state/paddockThread";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import {
  CommandOutputPanel,
  CommandOutputText,
  useCommandOutputStreaming,
} from "./CommandOutputPanel";
import { ShellCommandBlock } from "./ShellCommandBlock";
import { backgroundRowTitle, useOpenBackgroundRow } from "./ThreadDetailsBackground";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  canStopSubagent,
  deriveThreadBackground,
  stopsNativeSubagent,
  workflowAgents,
  workflowPhases,
} from "./threadDetailsBackground.logic";

/** A background shell's or monitor's state and command, or a workflow's agents, with Stop. */
export function BackgroundTaskPane(props: {
  /** The thread whose panel shows the tab. */
  readonly panelRef: ScopedThreadRef;
  readonly surface: BackgroundTaskSurface;
}) {
  const paddockThread = usePaddockThread();
  const childTasks = usePaddockChildTasks(
    scopeThreadRef(props.panelRef.environmentId, props.surface.threadId),
  );
  const childTask =
    !props.surface.workflow && childTasks?.some((task) => task.id === props.surface.itemId);
  return paddockThread?.session.id === props.surface.threadId || childTask ? (
    <PaddockBackgroundTaskPane {...props} />
  ) : (
    <ProjectedBackgroundTaskPane {...props} />
  );
}

/** A task of the open Paddock session, by its id, read when the session's view does not hold it. */
function PaddockBackgroundTaskPane(props: {
  readonly panelRef: ScopedThreadRef;
  readonly surface: BackgroundTaskSurface;
}) {
  const threadRef = scopeThreadRef(props.panelRef.environmentId, props.surface.threadId);
  const { workflow, itemId } = props.surface;
  const paddockThread = usePaddockThread();
  const canOperate = useAtomValue(agentAccessAtom(props.panelRef.environmentId)).canOperateThreads;
  const stop =
    paddockThread === null || !canOperate
      ? null
      : () =>
          paddockThread.stop(workflow ? { threadId: itemId } : { taskId: itemId }).then(
            () => true,
            () => false,
          );
  return (
    <div data-testid="background-task-pane" className="h-full min-h-0 overflow-y-auto p-4">
      {workflow ? (
        <PaddockWorkflowDetail
          key={itemId}
          panelRef={props.panelRef}
          threadRef={threadRef}
          itemId={itemId}
          stop={stop}
        />
      ) : (
        <PaddockCommandDetail threadRef={threadRef} itemId={itemId} stop={stop} />
      )}
    </div>
  );
}

type PaddockDetailProps = {
  readonly threadRef: ScopedThreadRef;
  readonly itemId: string;
  readonly stop: (() => Promise<boolean>) | null;
};

function UnavailableTask() {
  return (
    <p className="text-xs text-muted-foreground">
      <T>This background task is no longer available.</T>
    </p>
  );
}

function PaddockCommandDetail(props: PaddockDetailProps) {
  const { task } = useTask(props.itemId);
  return task === undefined ? (
    <UnavailableTask />
  ) : (
    <CommandDetail threadRef={props.threadRef} row={paddockTaskRow(task)} stop={props.stop} />
  );
}

function PaddockWorkflowDetail(props: PaddockDetailProps & { readonly panelRef: ScopedThreadRef }) {
  const { thread, canStop } = useThread(props.itemId);
  const session = usePaddockThread()?.session;
  return thread?.kind === "workflow" && session ? (
    <PaddockWorkflowMembers
      panelRef={props.panelRef}
      threadRef={props.threadRef}
      session={session}
      thread={thread}
      stop={canStop ? props.stop : null}
    />
  ) : (
    <UnavailableTask />
  );
}

function PaddockWorkflowMembers(props: {
  readonly panelRef: ScopedThreadRef;
  readonly threadRef: ScopedThreadRef;
  readonly session: Pick<Session, "id" | "harness">;
  readonly thread: Thread;
  readonly stop: (() => Promise<boolean>) | null;
}) {
  const { session, thread } = props;
  const members = paddockWorkflowMembers(useThreads()).get(thread.id) ?? [];
  const roster = usePaddockWorkflowRoster();
  return (
    <WorkflowDetail
      panelRef={props.panelRef}
      threadRef={props.threadRef}
      row={paddockWorkflowRow(thread, members)}
      subagent={paddockWorkflowSubagent(session.id, session.harness, thread, members)}
      roster={roster}
      stop={props.stop}
    />
  );
}

function ProjectedBackgroundTaskPane(props: {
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
        <UnavailableTask />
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
  readonly stop?: (() => Promise<boolean>) | null;
}) {
  const { row, threadRef } = props;
  const gt = useGT();
  const m = useMessages();
  const canStopOnServer = useAtomValue(
    orchestrationEnvironment.stopBackgroundTask.permissionAtom(
      props.stop === undefined ? threadRef.environmentId : null,
    ),
  );
  const canStop = props.stop === undefined ? canStopOnServer : props.stop !== null;
  const stopTask = useAtomCommand(orchestrationEnvironment.stopBackgroundTask);
  const streamsOutput = useCommandOutputStreaming(threadRef.environmentId);
  const running = row.status === "running" || row.status === "pending" || row.status === "waiting";
  const status = threadRelationshipStatusLabel(row.status, m);
  const output =
    row.itemId !== null && streamsOutput ? (
      <CommandOutputPanel
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        itemId={row.itemId}
      />
    ) : row.output?.text ? (
      <CommandOutputText text={row.output.text} truncated={row.output.truncated} />
    ) : null;
  return (
    <>
      <DetailHeader
        row={row}
        stop={
          running && canStop ? (
            <StopButton
              label={<T>Stop</T>}
              onStop={async () => {
                if (props.stop) {
                  const stopped = await props.stop();
                  if (!stopped)
                    toastManager.add({ type: "error", title: gt`Could not stop the task` });
                  return stopped;
                }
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
      {output === null ? null : (
        <>
          <h3 className="mt-4 mb-1 text-2xs font-medium text-muted-foreground">
            {gt({ context: "what a background task printed" })`Output`}
          </h3>
          <div className="rounded-md border border-border bg-muted/20 p-2 font-mono text-xs whitespace-pre-wrap break-words">
            {output}
          </div>
        </>
      )}
    </>
  );
}

function WorkflowDetail(props: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef;
  readonly row: BackgroundWorkflowRow;
  readonly subagent: ThreadStructure["subagents"][number] | undefined;
  /** Absent when `subagent` always lists every agent. */
  readonly roster?: PaddockWorkflowRoster;
  readonly stop?: (() => Promise<boolean>) | null;
}) {
  const { row, threadRef, roster } = props;
  const partial = roster === undefined || roster.state === "complete" ? null : roster.state;
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const open = useOpenBackgroundRow(props.panelRef);
  const canOperate = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(
      props.stop === undefined ? threadRef.environmentId : null,
    ),
  );
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const subagent = props.subagent;
  const canStop =
    props.stop !== undefined
      ? props.stop !== null
      : canOperate &&
        subagent !== undefined &&
        subagent.origin === "provider_native" &&
        stopsNativeSubagent(subagent.driver) &&
        canStopSubagent(subagent);
  const [picked, setPicked] = useState<number | null>(null);
  const view = subagent === undefined ? undefined : workflowPhases(subagent);
  const phases = view?.phases ?? [];
  const selected =
    phases.find((phase) => phase.index === picked) ??
    phases.find((phase) => phase.index === view?.current) ??
    phases.findLast((phase) => phase.agents.length > 0) ??
    phases[0];
  const shown =
    selected === undefined
      ? subagent === undefined
        ? []
        : workflowAgents(subagent)
      : selected === phases.at(-1)
        ? [...selected.agents, ...(view?.unphased ?? [])]
        : selected.agents;
  const ended = subagent !== undefined && !isOrchestrationV2WorkActive(subagent.status);
  const tokens = subagent?.workflow?.totalTokens ?? subagent?.totalTokens;
  return (
    <>
      <DetailHeader
        row={row}
        stop={
          canStop ? (
            <StopButton
              label={<T>Stop workflow</T>}
              onStop={async () => {
                const stopped = props.stop
                  ? await props.stop()
                  : (
                      await stopWorkflow({
                        environmentId: threadRef.environmentId,
                        input: { threadId: threadRef.threadId, subagentId: NodeId.make(row.id) },
                      })
                    )._tag === "Success";
                if (!stopped) {
                  toastManager.add({ type: "error", title: gt`Could not stop workflow` });
                }
                return stopped;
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
        {tokens === undefined ? null : (
          <Field label={gt({ context: "tokens a workflow's agents used" })`Tokens`}>
            {formatTokens(tokens)}
          </Field>
        )}
        {ended && subagent?.result?.trim() ? (
          <Field
            label={
              subagent.status === "failed"
                ? gt({ context: "why a workflow failed" })`Error`
                : gt({ context: "what a finished workflow returned" })`Result`
            }
          >
            <span className="whitespace-pre-wrap break-words">{subagent.result}</span>
          </Field>
        ) : null}
      </dl>
      {phases.length === 0 ? null : (
        <>
          <h3 className="mb-1 text-2xs font-medium text-muted-foreground">
            {gt({ context: "the steps a workflow runs in order" })`Phases`}
          </h3>
          <ul className="m-0 mb-4 list-none p-0">
            {phases.map((phase, ordinal) => (
              <li key={phase.index}>
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="row"
                  tone={phase.index === selected?.index ? "primary" : "default"}
                  aria-pressed={phase.index === selected?.index}
                  onClick={() => setPicked(phase.index)}
                >
                  <span className="w-5 shrink-0 text-2xs text-muted-foreground tabular-nums">
                    {ordinal + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-left text-sm">{phase.title}</span>
                  {phase.index === view?.current ? (
                    <span className="text-2xs text-primary">
                      {gt({ context: "the workflow phase that runs now" })`Current`}
                    </span>
                  ) : null}
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    {partial === null
                      ? `${phase.settled}/${phase.agents.length}`
                      : `${phase.agents.length}+`}
                  </span>
                </ThreadDetailsControl>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="mb-1 text-2xs font-medium text-muted-foreground">
        {partial !== null
          ? paddockWorkflowRosterNote(partial, row.total, m)
          : selected === undefined
            ? gt({ context: "workflow agents that finished, of all its agents" })`${{
                settled: row.settled,
              }}/${{ total: row.total }} agents`
            : gt({ context: "a workflow phase's agents that finished, of all of them" })`${{
                title: selected.title,
              }}: ${{ settled: selected.settled }}/${{ total: selected.agents.length }} agents`}
      </h3>
      {partial === "failed" ? (
        <ThreadDetailsControl part="meta" tone="primary" onClick={roster?.retry}>
          <T>Retry</T>
        </ThreadDetailsControl>
      ) : null}
      {/* A workflow stops as a whole; its agents have no Stop of their own. */}
      <ul className="m-0 list-none p-0">
        {shown.map((agent) => {
          const { childThreadId } = agent;
          const outcome = agent.error ?? agent.result;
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
                          status: agent.status,
                          startedAt: agent.startedAt,
                          completedAt: agent.completedAt,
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
                    {[
                      threadRelationshipStatusLabel(agent.status, m),
                      agent.model,
                      agent.totalTokens === null
                        ? null
                        : gt`${{ tokens: formatTokens(agent.totalTokens) }} tokens`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    {agent.startedAt === null ? null : (
                      <>
                        {" · "}
                        <AgentElapsed agent={agent} compact />
                      </>
                    )}
                  </span>
                  {outcome === null || isOrchestrationV2WorkActive(agent.status) ? null : (
                    <span
                      className={cn(
                        "line-clamp-2 text-2xs font-normal leading-4 whitespace-normal",
                        agent.error === null ? "text-foreground/70" : "text-destructive",
                      )}
                    >
                      {outcome}
                    </span>
                  )}
                </span>
              </ThreadDetailsControl>
            </li>
          );
        })}
      </ul>
    </>
  );
}
