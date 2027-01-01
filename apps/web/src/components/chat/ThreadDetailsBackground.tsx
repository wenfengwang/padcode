import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type BackgroundRow,
  type BackgroundWorkflowRow,
  derivePaddockThreadBackground,
  hasThreadBackground,
  paddockBackgroundTotals,
  type ThreadBackground,
  type ThreadBackgroundTotals,
} from "@t3tools/client-runtime/paddock-background";
import {
  paddockWorkflowRosterNote,
  usePaddockWorkflowRoster,
} from "@t3tools/client-runtime/paddock-workflow-roster";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useSession, useTaskList, useTasks } from "@paddockai/react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  ChevronDownIcon,
  TerminalSquareIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState, useTransition, type ComponentType, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection } from "../../state/entities";
import { usePaddockChildTasks, usePaddockChildThreads } from "../../state/paddockChildThreads";
import { usePaddockThread } from "../../state/paddockThread";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { deriveThreadBackground } from "./threadDetailsBackground.logic";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

type CategoryId = "agents" | "shells" | "monitors" | "workflows" | "completed";

const ROW_ICON = {
  agent: BotIcon,
  shell: TerminalSquareIcon,
  other: TerminalSquareIcon,
  monitor: ActivityIcon,
  workflow: WorkflowIcon,
} satisfies Record<BackgroundRow["kind"], unknown>;

export function backgroundRowTitle(row: BackgroundRow): string {
  switch (row.kind) {
    case "agent":
      return row.agentType ? `${row.agentType} › ${row.description}` : row.description;
    case "workflow":
      return row.name;
    case "shell":
    case "monitor":
    case "other":
      return row.description || row.command || row.taskId;
  }
}

/** Opens a row's detail: an agent's own thread, or the background task surface for the rest. */
export function useOpenBackgroundRow(panelRef: ScopedThreadRef) {
  const navigate = useNavigate();
  return (row: BackgroundRow, intent: Parameters<typeof openSideThread>[0]["intent"]) => {
    if (row.kind === "agent") {
      if (row.childThreadId === null) return;
      openSideThread({
        threadRef: scopeThreadRef(panelRef.environmentId, row.childThreadId),
        panelRef,
        intent,
        navigate: (threadRef) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }),
      });
      return;
    }
    useRightPanelStore.getState().openBackgroundTask(panelRef, {
      threadId: panelRef.threadId,
      itemId: row.id,
      title: backgroundRowTitle(row),
      ...(row.kind === "workflow" ? { workflow: true } : {}),
    });
  };
}

/** The thread's background agents, shells, monitors and workflows. Hidden while it has none. */
export function ThreadDetailsBackground(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const paddockThread = usePaddockThread();
  return paddockThread?.session.id === props.threadId ? (
    <PaddockThreadBackground key={scopedThreadKey(ref)} threadRef={ref} />
  ) : (
    <ProjectedThreadBackground key={scopedThreadKey(ref)} threadRef={ref} />
  );
}

function ProjectedThreadBackground({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const childTasks = usePaddockChildTasks(threadRef);
  const open = useOpenBackgroundRow(threadRef);
  if (!projection) return null;
  return (
    <ThreadBackgroundList
      background={deriveThreadBackground(projection, childTasks)}
      onOpen={open}
    />
  );
}

/**
 * Inside the open Paddock session's scope: its child threads and all its threads' tasks, counted
 * by the session's summary. The ended ones load page by page, newest first.
 */
function PaddockThreadBackground({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const { session } = useSession();
  const { threads, threadList } = usePaddockChildThreads();
  const taskList = useTaskList();
  const tasks = useTasks({ allThreads: true });
  const open = useOpenBackgroundRow(threadRef);
  const background = derivePaddockThreadBackground(threadRef.threadId, threads, tasks);
  const [retrying, startRetry] = useTransition();
  const lists = [threadList, taskList];
  const failed = lists.filter((list) => list.error !== null);
  const older = lists.filter(
    (list) => list.hasMore && list.error === null && !(retrying && list.loadingMore),
  );
  const retry = () =>
    startRetry(async () => {
      await Promise.all(failed.map((list) => list.loadMore()));
    });
  return (
    <ThreadBackgroundList
      background={background}
      totals={session === null ? null : paddockBackgroundTotals(session.summary, background)}
      older={
        older.length === 0
          ? null
          : {
              loading: older.some((list) => list.loadingMore),
              load: () => void Promise.all(older.map((list) => list.loadMore())),
            }
      }
      retry={failed.length > 0 || retrying ? { loading: retrying, load: retry } : null}
      WorkflowProgress={PaddockWorkflowProgress}
      onOpen={open}
    />
  );
}

interface BackgroundListAction {
  readonly loading: boolean;
  readonly load: () => void;
}

function ThreadBackgroundList(props: {
  readonly background: ThreadBackground;
  /** Each category's total, loaded or not; null counts the rows. */
  readonly totals?: ThreadBackgroundTotals | null;
  readonly older?: BackgroundListAction | null;
  readonly retry?: BackgroundListAction | null;
  readonly WorkflowProgress?: ComponentType<WorkflowProgressProps>;
  readonly onOpen: ReturnType<typeof useOpenBackgroundRow>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<ReadonlySet<CategoryId>>(() => new Set());
  const { background, totals = null, older = null, retry = null, onOpen: open } = props;
  const count = (id: CategoryId, rows: ReadonlyArray<BackgroundRow>) => totals?.[id] ?? rows.length;
  if (
    !hasThreadBackground(background) &&
    (totals === null ? retry === null : Object.values(totals).every((total) => total === 0))
  ) {
    return null;
  }

  const categories: ReadonlyArray<{
    id: CategoryId;
    label: string;
    rows: ReadonlyArray<BackgroundRow>;
  }> = [
    {
      id: "agents",
      label: gt({ context: "background work category: subagents" })`Agents`,
      rows: background.agents,
    },
    {
      id: "shells",
      label: gt({ context: "background work category: background shell commands" })`Shells`,
      rows: background.shells,
    },
    {
      id: "monitors",
      label: gt({ context: "background work category: background monitors" })`Monitors`,
      rows: background.monitors,
    },
    {
      id: "workflows",
      label: gt({ context: "background work category: workflows" })`Workflows`,
      rows: background.workflows,
    },
    {
      id: "completed",
      label: gt({ context: "background work category: ended background work" })`Completed`,
      rows: background.completed,
    },
  ];
  const toggle = (id: CategoryId) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <ThreadDetailsSection
      headingId="thread-details-background-heading"
      title={gt({
        context: "thread details section: background agents, shells and workflows",
      })`Background`}
    >
      <ul className="m-0 list-none p-0">
        {categories
          .filter((category) => count(category.id, category.rows) > 0)
          .map((category) => {
            const isExpanded = expanded.has(category.id);
            return (
              <li key={category.id}>
                <ThreadDetailsControl
                  size="sm"
                  variant="ghost"
                  part="row"
                  aria-expanded={isExpanded}
                  data-background-category={category.id}
                  onClick={() => toggle(category.id)}
                >
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      THREAD_DETAILS_PANEL_ICON_CLASS,
                      "transition-transform",
                      !isExpanded && "-rotate-90",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{category.label}</span>
                  <span className="shrink-0 text-2xs font-normal text-muted-foreground tabular-nums">
                    {count(category.id, category.rows)}
                  </span>
                </ThreadDetailsControl>
                {isExpanded ? (
                  <ul
                    data-thread-details-background-list
                    className="m-0 max-h-48 list-none overflow-y-auto p-0"
                  >
                    {category.rows.map((row) => (
                      <BackgroundRowItem
                        key={`${row.kind}:${row.id}`}
                        row={row}
                        WorkflowProgress={props.WorkflowProgress ?? WorkflowProgress}
                        onOpen={open}
                      />
                    ))}
                    {category.id === "completed" && older !== null ? (
                      <li>
                        <ThreadDetailsControl
                          size="sm"
                          variant="ghost"
                          part="row"
                          data-background-load-more
                          disabled={older.loading}
                          onClick={older.load}
                        >
                          <span className="ms-4 min-w-0 flex-1 truncate text-muted-foreground">
                            <T>Load more</T>
                          </span>
                        </ThreadDetailsControl>
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </li>
            );
          })}
      </ul>
      {retry !== null ? (
        <div className="flex items-center gap-2 px-2.5 py-1">
          <span role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
            <T>Could not load all items.</T>
          </span>
          <ThreadDetailsControl
            part="meta"
            tone="primary"
            aria-disabled={retry.loading}
            onClick={retry.loading ? undefined : retry.load}
          >
            <T>Retry</T>
          </ThreadDetailsControl>
        </div>
      ) : null}
    </ThreadDetailsSection>
  );
}

function BackgroundRowItem(props: {
  readonly row: BackgroundRow;
  readonly WorkflowProgress: ComponentType<WorkflowProgressProps>;
  readonly onOpen: ReturnType<typeof useOpenBackgroundRow>;
}) {
  const { row } = props;
  const trigger = useSideThreadTrigger();
  const Icon = ROW_ICON[row.kind];
  const openProps =
    row.kind === "agent"
      ? trigger((intent) => props.onOpen(row, intent))
      : { onClick: () => props.onOpen(row, "panel") };
  return (
    <li data-background-row={row.kind}>
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="row"
        multiline
        disabled={row.kind === "agent" && row.childThreadId === null}
        {...openProps}
      >
        <Icon aria-hidden className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, "ms-4")} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium leading-4 text-foreground/85">
            {backgroundRowTitle(row)}
          </span>
          <span className="truncate text-2xs font-normal leading-4 text-muted-foreground">
            <BackgroundRowMeta row={row} WorkflowProgress={props.WorkflowProgress} />
          </span>
        </span>
      </ThreadDetailsControl>
    </li>
  );
}

interface WorkflowProgressProps {
  readonly row: BackgroundWorkflowRow;
}

function WorkflowProgress({ row }: WorkflowProgressProps) {
  const gt = useGT();
  return gt({ context: "workflow agents that finished, of all its agents" })`${{
    settled: row.settled,
  }}/${{ total: row.total }} agents`;
}

/** Its members load while the row shows. */
function PaddockWorkflowProgress({ row }: WorkflowProgressProps) {
  const m = useMessages();
  const { state } = usePaddockWorkflowRoster();
  return state === "complete" ? (
    <WorkflowProgress row={row} />
  ) : (
    paddockWorkflowRosterNote(state, row.total, m)
  );
}

/** State or agent progress, then elapsed time. A workflow that was cut short says both. */
function BackgroundRowMeta(props: {
  readonly row: BackgroundRow;
  readonly WorkflowProgress: ComponentType<WorkflowProgressProps>;
}) {
  const { row, WorkflowProgress } = props;
  const m = useMessages();
  const lead: ReactNode =
    row.kind === "workflow" ? (
      <>
        {isOrchestrationV2WorkActive(row.status) || row.status === "completed"
          ? null
          : `${threadRelationshipStatusLabel(row.status, m)}: `}
        <WorkflowProgress row={row} />
      </>
    ) : (
      threadRelationshipStatusLabel(row.status, m)
    );
  return (
    <>
      {lead}
      {row.startedAt === null ? null : (
        <>
          {" · "}
          <AgentElapsed agent={row} compact />
        </>
      )}
    </>
  );
}
