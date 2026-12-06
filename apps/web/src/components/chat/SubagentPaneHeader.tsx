import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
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

import { useQuietThreadProjection } from "../../state/entities";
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
  const m = useMessages();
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
    <div
      data-testid="subagent-pane-header"
      className="flex shrink-0 items-center gap-2 border-b border-border py-1.5 pr-1 pl-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="truncate text-xs font-medium">{title}</h2>
        <p className="truncate text-2xs text-muted-foreground">
          {[
            threadRelationshipStatusLabel(subagent.status, m),
            subagent.executedModel ?? subagent.model,
            subagent.totalTokens === undefined
              ? null
              : gt`${{ tokens: formatTokens(subagent.totalTokens) }} tokens`,
          ]
            .filter(Boolean)
            .join(" · ")}
          {subagent.startedAt === null ? null : (
            <>
              {" · "}
              <AgentElapsed agent={timing} compact />
            </>
          )}
        </p>
      </div>
      {canStop ? (
        <Button variant="ghost" size="xs" disabled={stopping} onClick={() => void stop()}>
          <SquareIcon aria-hidden className="size-3 fill-current" />
          <T>Stop</T>
        </Button>
      ) : null}
    </div>
  );
}
