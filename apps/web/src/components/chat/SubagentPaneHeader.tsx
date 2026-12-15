import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  paddockSubagentHeader,
  paddockThreadStoppable,
} from "@t3tools/client-runtime/paddock-child-threads";
import { promptTitle, type RuntimeSubagent } from "@t3tools/client-runtime/state/subagentRuntime";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import {
  AuthOrchestrationOperateScope,
  NodeId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";
import { SquareIcon } from "lucide-react";
import { useState } from "react";

import { agentAccessAtom } from "../../state/agents";
import { useQuietThreadProjection } from "../../state/entities";
import { usePaddockThread } from "../../state/paddockThread";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { canStopSubagent, stopsNativeSubagent } from "./threadDetailsBackground.logic";

/**
 * A subagent tab's header, from the subagent record its parent holds: what it is, its state,
 * model and token use, and Stop while it runs. Nothing until the parent's record is loaded.
 */
export function SubagentPaneHeader(props: {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
}) {
  const gt = useGT();
  const parentRef =
    props.parentThreadId === null
      ? null
      : scopeThreadRef(props.environmentId, props.parentThreadId);
  const parent = useQuietThreadProjection(parentRef)?.projection;
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(props.environmentId),
  );
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflow = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const [stopping, setStopping] = useState(false);
  const subagent = parent
    ? selectLatestSubagentsByChildThread(parent.subagents).get(props.threadId)
    : undefined;
  if (subagent === undefined) return null;

  const description = subagent.title?.trim() || promptTitle(subagent.prompt);
  const title = subagent.workflow
    ? subagent.workflow.name || subagent.agentType || description
    : subagent.agentType
      ? `${subagent.agentType} › ${description}`
      : description;
  const timing = {
    status: subagent.status,
    startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
    completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
  };
  // A workflow stops as a whole; its agents have no Stop of their own.
  const canStop = subagent.workflow
    ? canOperateWorkflow &&
      subagent.origin === "provider_native" &&
      stopsNativeSubagent(subagent.driver) &&
      canStopSubagent(subagent)
    : canOperate && canStopSubagent(subagent);

  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    const result = subagent.workflow
      ? await stopWorkflow({
          environmentId: props.environmentId,
          input: { threadId: subagent.threadId, subagentId: NodeId.make(subagent.id) },
        })
      : await interruptTurn({
          environmentId: props.environmentId,
          input: { threadId: subagent.threadId, subagentId: subagent.id },
        });
    setStopping(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: subagent.workflow ? gt`Could not stop workflow` : gt`Could not stop subagent`,
      });
    }
  };

  return (
    <SubagentPaneHeaderBar
      title={title}
      timing={timing}
      model={subagent.executedModel ?? subagent.model}
      totalTokens={subagent.totalTokens ?? null}
      stop={canStop ? { stopping, onStop: () => void stop() } : null}
    />
  );
}

/** A Paddock child thread's tab header, from the thread its session reports. */
export function PaddockSubagentPaneHeader() {
  const gt = useGT();
  const paddockThread = usePaddockThread();
  const canOperate = useAtomValue(
    agentAccessAtom(paddockThread?.shell.environmentId ?? null),
  ).canOperateThreads;
  const [stopping, setStopping] = useState(false);
  if (paddockThread?.child == null) return null;
  const header = paddockSubagentHeader(paddockThread.child.thread, paddockThread.child.status);
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    await paddockThread.stop().catch(() => {
      toastManager.add({ type: "error", title: gt`Could not stop subagent` });
    });
    setStopping(false);
  };
  return (
    <SubagentPaneHeaderBar
      title={header.title}
      timing={header.status}
      model={header.model}
      totalTokens={header.totalTokens}
      stop={
        canOperate && paddockThreadStoppable(paddockThread.child.thread)
          ? { stopping, onStop: () => void stop() }
          : null
      }
    />
  );
}

function SubagentPaneHeaderBar(props: {
  readonly title: string;
  readonly timing: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt">;
  readonly model: string | null;
  readonly totalTokens: number | null;
  readonly stop: { readonly stopping: boolean; readonly onStop: () => void } | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { timing, stop } = props;
  return (
    <div
      data-testid="subagent-pane-header"
      className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pr-1 pl-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="truncate text-xs font-medium">{props.title}</h2>
        <p className="truncate text-2xs text-muted-foreground">
          {[
            threadRelationshipStatusLabel(timing.status, m),
            props.model,
            props.totalTokens === null
              ? null
              : gt`${{ tokens: formatTokens(props.totalTokens) }} tokens`,
          ]
            .filter(Boolean)
            .join(" · ")}
          {timing.startedAt === null ? null : (
            <>
              {" · "}
              <AgentElapsed agent={timing} compact />
            </>
          )}
        </p>
      </div>
      {stop ? (
        <Button variant="ghost" size="xs" disabled={stop.stopping} onClick={stop.onStop}>
          <SquareIcon aria-hidden className="size-3 fill-current" />
          <T>Stop</T>
        </Button>
      ) : null}
    </div>
  );
}
