import { useAtomValue } from "@effect/atom-react";
import type { Thread } from "@paddockai/client";
import { SessionScope, usePaddock } from "@paddockai/react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  paddockPendingBackgroundWork,
  usePaddockBackgroundStops,
  type BackgroundStopAction,
} from "@t3tools/client-runtime/paddock-background";
import {
  paddockLineage,
  paddockSessionIdOf,
  parsePaddockChildThreadId,
} from "@t3tools/client-runtime/paddock-child-threads";
import {
  type PaddockWorkflowRoster,
  usePaddockWorkflowRoster,
} from "@t3tools/client-runtime/paddock-workflow-roster";
import { stopPaddockSession } from "@t3tools/client-runtime/paddock-sessions";
import {
  deriveWorkflowGroups,
  projectedSubagentsToRuntime,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  presentPendingBackgroundWork,
  type PendingBackgroundWorkItem,
} from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import {
  isOrchestrationV2WorkActive,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type ThreadId,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SheetHeader } from "../../components/ui/SheetHeader";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useAgentAccess } from "../../state/agentFiles";
import { paddockThreadFacts, threadAgentsAtom } from "../../state/threads";
import { SubagentRow } from "./SubagentRow";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { SubagentStopButton } from "./SubagentStopButton";
import { ThreadWorkflowGroup } from "./ThreadWorkflowGroup";
import { ScreenContent } from "../../components/ui/ScreenContent";
import {
  orderAgentsSheetRows,
  subagentThreadTarget,
  type SubagentThreadTarget,
} from "./threadAgentsPresentation";

import { useOpenSubagentThread } from "./useOpenSubagentThread";

type AgentsTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export type ThreadAgentsTab = "agents" | "commands";

type CommandItem = PendingBackgroundWorkItem & {
  readonly kind: Exclude<PendingBackgroundWorkItem["kind"], "subagent">;
};

const KIND_LABELS = {
  command: msg({ context: "noun, a running shell command" })`Command`,
  monitor: msg({ context: "noun, a background watcher task" })`Monitor`,
  background_task: msg("Background task"),
} as const;

const NO_AGENTS = Atom.make(null);

export function useThreadTurnSubagents(target: AgentsTarget | null): ThreadTurnSubagents | null {
  const agents = useAtomValue(target === null ? NO_AGENTS : threadAgentsAtom(threadKey(target)));
  return agents?.turn ?? null;
}

export function ThreadAgentsSheet({
  route,
}: StaticScreenProps<AgentsTarget & { readonly tab?: ThreadAgentsTab }>) {
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const messages = useMessages();
  const key = threadKey(target);
  const agents = useAtomValue(threadAgentsAtom(key));
  const subagents = agents?.subagents ?? [];
  const hasLiveAgent = (agents?.turn?.liveCount ?? 0) > 0;
  const workflowGroups = useMemo(
    () =>
      new Map(
        deriveWorkflowGroups(projectedSubagentsToRuntime(subagents), messages).map((group) => [
          group.workflow.id,
          group,
        ]),
      ),
    [messages, subagents],
  );
  const facts = useAtomValue(paddockThreadFacts.factsAtom(key));
  const background =
    facts === null
      ? []
      : paddockPendingBackgroundWork(target.threadId, facts.threads.values(), facts.tasks);
  const commands = (presentPendingBackgroundWork(background, messages)?.items ?? []).filter(
    (item): item is CommandItem => item.kind !== "subagent",
  );
  const [tab, setTab] = useState<ThreadAgentsTab>(
    () => target.tab ?? (!hasLiveAgent && commands.length > 0 ? "commands" : "agents"),
  );
  const client = usePaddock();
  const canOperate = useAgentAccess(target.environmentId).canOperateThreads;
  const sessionId = paddockSessionIdOf(target.threadId);
  const stops = usePaddockBackgroundStops(
    facts === null ? null : key,
    background,
    canOperate ? (stopTarget) => stopPaddockSession(client, sessionId, stopTarget) : null,
    messages,
  );
  const stopAll = async () => {
    const failure = await stops.submit();
    if (failure !== null) {
      Dialog.alert(
        failure.partial ?? gt`Could not stop background work`,
        errorDisplayMessage(failure.cause, messages) ?? gt`Try again.`,
      );
    }
  };

  const openChildThread = useOpenSubagentThread(target);

  const parentThreadId = parsePaddockChildThreadId(target.threadId)?.threadId;
  const lineage = facts === null ? null : paddockLineage(facts.threads.values(), parentThreadId);
  const showsPaddockWorkflow =
    lineage !== null &&
    [...lineage.running, ...lineage.previous].some((thread) => thread.kind === "workflow");
  const agentRows = (roster: PaddockWorkflowRoster | null) =>
    subagents.length === 0 ? (
      <Text className="pt-6 text-center text-sm text-foreground-muted">
        <T>No agents in this turn.</T>
      </Text>
    ) : (
      orderAgentsSheetRows(subagents).map((subagent) => {
        const group = workflowGroups.get(subagent.id);
        const backgroundStop =
          subagent.threadId === sessionId
            ? stops.one({ kind: "subagent", taskId: subagent.id })
            : null;
        return group === undefined ? (
          <View key={subagent.id} className="border-b border-border">
            <AgentRow
              subagent={subagent}
              environmentId={target.environmentId}
              tickSeconds={hasLiveAgent}
              backgroundStop={backgroundStop}
              onOpen={openChildThread}
            />
          </View>
        ) : (
          <ThreadWorkflowGroup
            key={subagent.id}
            environmentId={target.environmentId}
            subagent={subagent}
            group={group}
            roster={roster}
            backgroundStop={backgroundStop}
            onOpen={(threadId) =>
              openChildThread({ environmentId: target.environmentId, threadId })
            }
          />
        );
      })
    );

  const agentsContent = () =>
    facts !== null && showsPaddockWorkflow ? (
      <SessionScope key={sessionId} sessionId={sessionId}>
        <PaddockWorkflowRosterScope threads={facts.threads}>{agentRows}</PaddockWorkflowRosterScope>
      </SessionScope>
    ) : (
      agentRows(null)
    );

  const commandsContent =
    commands.length === 0 ? (
      <Text className="pt-6 text-center text-sm text-foreground-muted">
        <T>Nothing running in the background.</T>
      </Text>
    ) : (
      commands.map((item) => <CommandRow key={item.taskId} item={item} stop={stops.one(item)} />)
    );

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <View className="flex-row items-center gap-3 py-2">
        <SegmentedControl
          className="flex-1"
          size="compact"
          role="tab"
          options={[
            {
              value: "agents",
              label: gt({ context: "tab of subagents" })`Agents · ${{ count: subagents.length }}`,
            },
            {
              value: "commands",
              label: gt({
                context: "tab of background commands and monitors",
              })`Commands · ${{ count: commands.length }}`,
            },
          ]}
          selected={tab}
          onSelect={setTab}
        />
        {!canOperate || background.length === 0 ? null : (
          <Button
            size="compact"
            tone="text"
            label={stops.stoppingAll ? gt`Stopping...` : stops.retry ? gt`Retry` : gt`Stop all`}
            accessibilityLabel={stops.retry ? gt`Retry` : gt`Stop background work`}
            disabled={stops.stoppingAll}
            onPress={() =>
              Dialog.confirm({
                title: stops.retry
                  ? gt`Stop ${{ label: stops.retry }}?`
                  : gt`Stop all background work?`,
                confirmText: stops.retry ? gt`Retry` : gt`Stop all`,
                destructive: true,
                onConfirm: () => void stopAll(),
              })
            }
          />
        )}
      </View>
      {tab === "agents" ? agentsContent() : commandsContent}
    </ScrollView>
  );

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Agents and commands`} onClose={() => navigation.goBack()} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function PaddockWorkflowRosterScope(props: {
  readonly threads: ReadonlyMap<string, Thread>;
  readonly children: (roster: PaddockWorkflowRoster) => ReactNode;
}) {
  return props.children(usePaddockWorkflowRoster(props.threads));
}

function CommandRow(props: {
  readonly item: CommandItem;
  readonly stop: BackgroundStopAction | null;
}) {
  const { item, stop } = props;
  const label = item.label;
  const gt = useGT();
  const m = useMessages();
  return (
    <View className="flex-row items-center gap-3 border-b border-border py-3.5">
      <View accessible className="min-w-0 flex-1 flex-row items-center gap-3">
        <SymbolView
          name={item.kind === "monitor" ? "clock" : "terminal"}
          size={15}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
        <View className="min-w-0 flex-1">
          <Text className="font-t3-medium text-sm text-foreground">{label}</Text>
          <Text className="text-xs text-foreground-muted">{m(KIND_LABELS[item.kind])}</Text>
        </View>
      </View>
      {stop === null ? null : (
        <IconButton
          icon="stop.fill"
          variant="danger"
          accessibilityLabel={stop.stopping ? gt`Stopping ${{ label }}` : gt`Stop ${{ label }}`}
          disabled={stop.stopping}
          onPress={() =>
            Dialog.confirm({
              title: gt`Stop ${{ label }}?`,
              confirmText: gt({ context: "verb, confirm button" })`Stop`,
              destructive: true,
              onConfirm: () => {
                void stop.submit().then((failure) => {
                  if (failure === null) return;
                  Dialog.alert(
                    gt`Could not stop ${{ label }}`,
                    errorDisplayMessage(failure.cause, m) ?? gt`Try again.`,
                  );
                });
              },
            })
          }
        />
      )}
    </View>
  );
}

function AgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
  readonly backgroundStop: BackgroundStopAction | null;
  readonly onOpen: (child: SubagentThreadTarget) => void;
}) {
  const { subagent } = props;
  const gt = useGT();
  const target = subagentThreadTarget(subagent, props.environmentId);

  const row = (
    <View className="py-3.5">
      <SubagentRow
        environmentId={props.environmentId}
        subagent={subagent}
        elapsed={<AgentElapsed subagent={subagent} tickSeconds={props.tickSeconds} />}
      />
    </View>
  );

  const content =
    target === null ? (
      <View
        accessible
        className="min-w-0 flex-1"
        accessibilityHint={gt`Provider-managed agent. Its work appears in the transcript.`}
      >
        {row}
      </View>
    ) : (
      <Pressable
        accessibilityRole="link"
        accessibilityHint={gt`Opens this agent's thread`}
        onPress={() => props.onOpen(target)}
        className="min-w-0 flex-1 active:opacity-70"
      >
        {row}
      </Pressable>
    );

  return (
    <View className="flex-row items-center">
      {content}
      <SubagentStopButton
        environmentId={props.environmentId}
        subagent={subagent}
        backgroundStop={props.backgroundStop}
      />
    </View>
  );
}

function AgentElapsed(props: {
  readonly subagent: OrchestrationV2Subagent;
  readonly tickSeconds: boolean;
}) {
  const elapsed = useSubagentElapsed(props.subagent, props.tickSeconds);
  return elapsed === null ? null : (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{elapsed}</Text>
  );
}

function useSubagentElapsed(
  subagent: Pick<OrchestrationV2Subagent, "status" | "startedAt" | "completedAt">,
  tickSeconds: boolean,
): string | null {
  const running = isOrchestrationV2WorkActive(subagent.status);
  const nowMs = useVisibleSecondClock(tickSeconds && running);
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(
    {
      status: subagent.status,
      startedAt: subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt),
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
    },
    nowMs,
  );
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}
