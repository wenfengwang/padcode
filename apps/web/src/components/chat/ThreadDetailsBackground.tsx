import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useTasks } from "@paddockai/react";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ActivityIcon,
  BotIcon,
  ChevronDownIcon,
  TerminalSquareIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread } from "../../lib/sideChatPane";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useQuietThreadProjection } from "../../state/entities";
import { useOpenPaddockChildThread, usePaddockChildThreads } from "../../state/paddockChildThreads";
import { usePaddockThread } from "../../state/paddockThread";
import { buildThreadRouteParams } from "../../threadRoutes";
import { AgentElapsed } from "./AgentElapsed";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  type BackgroundRow,
  derivePaddockThreadBackground,
  deriveThreadBackground,
  hasThreadBackground,
  type ThreadBackground,
} from "./threadDetailsBackground.logic";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";

type CategoryId = "agents" | "shells" | "monitors" | "workflows" | "completed";

const ROW_ICON = {
  agent: BotIcon,
  shell: TerminalSquareIcon,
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
      return row.label;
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
  const open = useOpenBackgroundRow(threadRef);
  if (!projection) return null;
  return <ThreadBackgroundList background={deriveThreadBackground(projection)} onOpen={open} />;
}

/** Inside the open Paddock session's scope: its child threads and all its threads' tasks. */
function PaddockThreadBackground({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const threads = usePaddockChildThreads();
  const tasks = useTasks({ allThreads: true });
  const openChildThread = useOpenPaddockChildThread();
  const openRow = useOpenBackgroundRow(threadRef);
  const open: ReturnType<typeof useOpenBackgroundRow> = (row, intent) => {
    if (row.kind !== "agent") return openRow(row, intent);
    if (row.childThreadId !== null) openChildThread?.(row.childThreadId);
  };
  return (
    <ThreadBackgroundList
      background={derivePaddockThreadBackground(threads, tasks)}
      onOpen={open}
    />
  );
}

function ThreadBackgroundList(props: {
  readonly background: ThreadBackground;
  readonly onOpen: ReturnType<typeof useOpenBackgroundRow>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<ReadonlySet<CategoryId>>(() => new Set());
  const { background, onOpen: open } = props;
  if (!hasThreadBackground(background)) return null;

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
          .filter((category) => category.rows.length > 0)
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
                    {category.rows.length}
                  </span>
                </ThreadDetailsControl>
                {isExpanded ? (
                  <ul
                    data-thread-details-background-list
                    className="m-0 max-h-48 list-none overflow-y-auto p-0"
                  >
                    {category.rows.map((row) => (
                      <BackgroundRowItem key={`${row.kind}:${row.id}`} row={row} onOpen={open} />
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
      </ul>
    </ThreadDetailsSection>
  );
}

function BackgroundRowItem(props: {
  readonly row: BackgroundRow;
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
            <BackgroundRowMeta row={row} />
          </span>
        </span>
      </ThreadDetailsControl>
    </li>
  );
}

/** State or agent progress, then elapsed time. */
function BackgroundRowMeta({ row }: { readonly row: BackgroundRow }) {
  const gt = useGT();
  const m = useMessages();
  const lead: ReactNode =
    row.kind === "workflow"
      ? gt({ context: "workflow agents that finished, of all its agents" })`${{
          settled: row.settled,
        }}/${{ total: row.total }} agents`
      : threadRelationshipStatusLabel(row.status, m);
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
