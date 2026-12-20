import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { userHiddenRoutineNoticesAtom } from "../../state/userSettings";
import {
  SessionScope,
  useLive,
  usePaddock,
  useSession,
  useThread,
  useTurn,
} from "@paddockai/react";
import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  paddockThreadShell,
  type PaddockPullRequestStatus,
  stopPaddockSession,
} from "@t3tools/client-runtime/paddock-sessions";
import { paddockPendingBackgroundWork } from "@t3tools/client-runtime/paddock-background";
import {
  type PaddockChildThreadRef,
  paddockChildThreadInputs,
  paddockChildThreadShell,
  paddockSubagentStatus,
  paddockThreadStop,
  parsePaddockChildThreadId,
} from "@t3tools/client-runtime/paddock-child-threads";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { ProviderSubagentStatus } from "@t3tools/client-runtime/state/thread-execution";
import type { Harness, Session, Thread } from "@paddockai/client";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { useRememberThreadProject } from "./useRememberThreadProject";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { AppBar } from "../../components/ui/AppBar";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { createContext, use, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { useGT, useLocale, useMessages } from "gt-react-native";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ProjectScript,
} from "@t3tools/contracts";
import {
  projectScriptCwd,
  projectScriptRuntimeEnv,
  projectScriptTerminalInput,
  resolveProjectScripts,
} from "@t3tools/shared/projectScripts";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { dismissGitActionResult, useGitActionProgress } from "../../state/use-vcs-action-state";
import { vcsEnvironment, vcsStatusRevalidation } from "../../state/vcs";
import { LoadingScreen } from "../../components/LoadingScreen";
import { AppState, Platform, Pressable, View } from "react-native";
import { HeaderHeightContext } from "@react-navigation/elements";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { connectionTone } from "../connection/connectionTone";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { useKnownTerminalSessions } from "../../state/use-terminal-session";
import { uuidv4 } from "../../lib/uuid";
import { readAgentAccess, useAgentAccess } from "../../state/agentFiles";
import { appAtomRegistry } from "../../state/atom-registry";
import { agentSessionTargetAtom } from "../../state/paddockSessions";
import { agentEntryAtom, refreshAgents, useAgentSessionServerConfig } from "../../state/agents";
import { pullRequestStatusesAtom } from "../../state/github";
import { usePaddockAskingThreads } from "@t3tools/client-runtime/paddock-timeline-sources";
import { usePaddockThreadTimeline, usePublishPaddockThreadFacts } from "../../state/paddockThread";
import { useThreadSelection } from "../../state/use-thread-selection";
import { GitActionProgressOverlay } from "./GitActionProgressOverlay";
import {
  buildTerminalMenuSessions,
  nextOpenTerminalId,
  resolveProjectScriptTerminalId,
} from "../terminal/terminalMenu";
import {
  resolvePreferredThreadWorktreePath,
  stagePendingTerminalLaunch,
} from "../terminal/terminalLaunchContext";
import {
  ThreadScreenBinding,
  ThreadScreenFallback,
  ThreadScreenHost,
  useThreadSubmission,
} from "./ThreadScreenHost";
import { draftRouteIdentity } from "./thread-route-state";
import { NewTaskDraftRouteScreen, type NewTaskDraftRouteParams } from "./NewTaskDraftRouteScreen";
import { GitOverviewSheet } from "./git/GitOverviewSheet";
import { useSelectedThreadGitActions } from "../../state/use-selected-thread-git-actions";
import { useSelectedThreadGitState } from "../../state/use-selected-thread-git-state";
import { useSelectedThreadRequests } from "../../state/use-selected-thread-requests";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useThreadComposerState } from "../../state/use-thread-composer-state";
import {
  paddockConnectionPhase,
  paddockSessionDeleted,
  paddockThreadNotFound,
  projectThreadContentPresentation,
} from "./threadContentPresentation";
import {
  Inspector,
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import { ThreadFileNavigatorPane } from "../files/thread-file-navigator-pane";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import type { InspectorContent } from "../layout/inspector-panes";
import type { ThreadUnavailableReason } from "./thread-route-hydration";
import { ThreadHeader } from "./ThreadHeader";
import {
  useAndroidWorkspaceBack,
  useWorkspaceBackNavigation,
} from "../layout/workspace/useAndroidWorkspaceNavigation";
import { ThreadInspectorHeader, type ThreadInspectorPresentation } from "./thread-inspector-header";
import { InspectorContentScope, ThreadInspectorPreview } from "./thread-inspector-preview";
import { useThreadStatusAnnouncements } from "./useThreadStatusAnnouncements";
import type { ThreadInspectorMode, ThreadInspectorTarget } from "./thread-inspector-navigation";
import { ThreadVisitWatermark } from "./ThreadVisitWatermark";
import {
  buildThreadFeed,
  createThreadFeedCache,
  type LocalThreadMessage,
} from "../../lib/threadActivity";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../../lib/followUpBehavior";

const NO_PULL_REQUEST_STATUSES: ReadonlyArray<never> = [];

function firstRouteParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim().length === 0 ? null : first;
}

// The inspector pane's bar belongs to ThreadInspectorHeader; the fallback must not draw its own.
const InspectorHeaderShownContext = createContext(false);

function ThreadRouteFallbackLayout(props: {
  readonly children: ReactNode;
  readonly subtitle?: string;
}) {
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const inspectorHeaderShown = use(InspectorHeaderShownContext);
  return (
    <ThreadScreenFallback
      header={
        inspectorHeaderShown ? undefined : (
          <AppBar
            title={gt`Session`}
            {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
            onBackToList={goBack}
            hideBottomBorder
          />
        )
      }
    >
      {props.children}
    </ThreadScreenFallback>
  );
}

function OpeningThreadLoadingScreen() {
  const gt = useGT();
  return (
    <ThreadRouteFallbackLayout>
      <LoadingScreen message={gt`Opening session…`} messagePlacement="above-spinner" embedded />
    </ThreadRouteFallbackLayout>
  );
}

type ThreadRouteScreenRouteProps = StaticScreenProps<{
  readonly environmentId?: string;
  readonly threadId?: string;
  readonly draft?: NewTaskDraftRouteParams;
  readonly inspector?: ThreadInspectorTarget;
  readonly prompt?: string | string[];
}>;

interface ThreadRouteScreenProps extends ThreadRouteScreenRouteProps {
  readonly inspectorPresentation?: ThreadInspectorPresentation;
  readonly onReturnToThread?: () => void;
  readonly renderInspector?: () => ReactNode;
}

/** A centered message column for the thread route, the same width on every screen. */
function ThreadRouteMessage(props: {
  readonly title: string;
  readonly detail: string;
  readonly subtitle?: string;
  readonly children: ReactNode;
}) {
  // iOS draws the header over this view. Even padding keeps the block centered on the whole screen
  // while text too large to fit still starts below the header and scrolls.
  const headerInset = use(HeaderHeightContext) ?? 0;
  const inset = Platform.OS === "ios" ? headerInset : 0;
  return (
    <ThreadRouteFallbackLayout
      {...(props.subtitle === undefined ? {} : { subtitle: props.subtitle })}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="flex-grow items-center justify-center px-8"
        contentContainerStyle={{ paddingTop: inset, paddingBottom: inset }}
      >
        {/* One fixed width for every message, so the buttons are the same size on each screen. The
        bottom margin lifts the block a little above center, where it reads as centered. */}
        <View className="mb-24 w-[256px] max-w-full items-center">
          <Text textRole="title" className="text-center font-t3-bold text-foreground">
            {props.title}
          </Text>
          <Text
            textRole="body"
            className="mt-1.5 text-center font-sans leading-normal text-foreground-muted"
          >
            {props.detail}
          </Text>
          <View className="mt-6 flex-row justify-center gap-2 self-stretch">{props.children}</View>
        </View>
      </ScreenScrollView>
    </ThreadRouteFallbackLayout>
  );
}

/** One of the thread route's pill buttons; they split the message column's width evenly. */
function ThreadRouteButton(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly tone: "primary" | "secondary";
  readonly busy?: boolean;
}) {
  const busy = props.busy === true;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy, busy }}
      disabled={busy}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-1 flex-row items-center justify-center gap-2 rounded-full px-3 active:opacity-70 android:min-h-[48px]",
        props.tone === "primary" ? "bg-primary" : "border border-foreground/15",
        busy && "opacity-55",
      )}
    >
      {busy ? <AppActivityIndicator size={14} colorClassName="accent-primary-foreground" /> : null}
      {/* Large text sizes shrink the label rather than clip it, so both buttons keep their width. */}
      <Text
        textRole="footnote"
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.7}
        className={cn(
          "shrink font-t3-bold",
          props.tone === "primary" ? "text-primary-foreground" : "text-foreground",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ThreadUnavailableScreen(props: {
  readonly reason: ThreadUnavailableReason | "missing-child";
  readonly environment: string;
  readonly onReconnect: () => void;
  readonly onOpenConnections: () => void;
  readonly onAddEnvironment: () => void;
}) {
  const gt = useGT();
  const { environment } = props;
  if (props.reason === "unknown-environment") {
    return (
      <ThreadRouteMessage title={gt`Server not added`} detail={gt`Add it to open this session.`}>
        <ThreadRouteButton tone="primary" label={gt`Add server`} onPress={props.onAddEnvironment} />
      </ThreadRouteMessage>
    );
  }
  if (props.reason === "unsupported") {
    // The supervisor pauses an incompatible environment, so Reconnect could not help here.
    return (
      <ThreadRouteMessage
        title={gt`Client not supported`}
        detail={gt`Use compatible versions of the app and server to connect.`}
        subtitle={environment}
      >
        <ThreadRouteButton
          tone="primary"
          label={gt`Connections`}
          onPress={props.onOpenConnections}
        />
      </ThreadRouteMessage>
    );
  }
  const switchedOff = props.reason === "switched-off";
  return (
    <ThreadRouteMessage
      title={
        switchedOff
          ? gt`${{ environment }} is switched off`
          : props.reason === "missing-child"
            ? gt`Thread not found`
            : gt`Session not found`
      }
      detail={
        switchedOff
          ? gt`Turn it on to open this session.`
          : gt`It may be deleted or not on ${{ environment }}.`
      }
      subtitle={environment}
    >
      <ThreadRouteButton
        tone="primary"
        label={switchedOff ? gt({ context: "switch an environment on" })`Turn on` : gt`Reconnect`}
        onPress={props.onReconnect}
      />
      <ThreadRouteButton
        tone="secondary"
        label={gt`Connections`}
        onPress={props.onOpenConnections}
      />
    </ThreadRouteMessage>
  );
}

function ThreadConnectionWaitScreen(props: {
  readonly environment: string;
  readonly connecting: boolean;
  readonly onRetry: () => void;
  readonly onOpenConnections: () => void;
}) {
  const gt = useGT();
  return (
    <ThreadRouteMessage
      title={
        props.connecting
          ? gt`Connecting to ${{ environment: props.environment }}`
          : gt`Can't reach ${{ environment: props.environment }}`
      }
      detail={gt`The session opens once it connects.`}
      subtitle={props.environment}
    >
      <ThreadRouteButton
        tone="primary"
        label={props.connecting ? gt`Retrying…` : gt`Retry`}
        busy={props.connecting}
        onPress={props.onRetry}
      />
      <ThreadRouteButton
        tone="secondary"
        label={gt`Connections`}
        onPress={props.onOpenConnections}
      />
    </ThreadRouteMessage>
  );
}

/** A thread that can't load opens a new task in its environment instead of a dead end. */
function UnavailableThreadDraftRedirect(props: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const openDraft = useEffectEvent(() => {
    // A retained copy of this route in another tab can see focus in the same commit.
    if (!navigation.isFocused()) return;
    navigation.dispatch(
      StackActions.replace("Thread", {
        draft: { requestId: uuidv4(), environmentId: String(props.environmentId) },
      }),
    );
  });
  // A route under another screen waits until it is shown again: replace acts on the focused route.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces this route with a new draft thread route once it is focused
  useEffect(() => {
    if (isFocused) openDraft();
  }, [isFocused]);
  return <OpeningThreadLoadingScreen />;
}

export function ThreadRouteScreen(props: ThreadRouteScreenProps) {
  return (
    <ThreadScreenHost>
      {props.route.params?.draft ? (
        <NewTaskDraftRouteScreen
          key={draftRouteIdentity(props.route.params.draft)}
          route={{ ...props.route, params: props.route.params.draft }}
        />
      ) : (
        <LiveThreadRouteController {...props} />
      )}
    </ThreadScreenHost>
  );
}

function LiveThreadRouteController(props: ThreadRouteScreenProps) {
  const gt = useGT();
  useAndroidWorkspaceBack();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const threadIdRaw = firstRouteParam(params.threadId);
  if (environmentIdRaw === null || threadIdRaw === null) {
    return props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader title={gt`Session`} {...props.inspectorPresentation} />
        <OpeningThreadLoadingScreen />
      </InspectorHeaderShownContext>
    ) : (
      <OpeningThreadLoadingScreen />
    );
  }
  return (
    <AgentThreadRoute
      {...props}
      environmentId={EnvironmentId.make(environmentIdRaw)}
      threadId={threadIdRaw}
    />
  );
}

function AgentThreadRoute(
  props: ThreadRouteScreenProps & {
    readonly environmentId: EnvironmentId;
    readonly threadId: string;
  },
) {
  const navigation = useNavigation();
  const { environmentId, threadId } = props;
  const targetAtom = agentSessionTargetAtom(environmentId, threadId);
  const target = useAtomValue(targetAtom);
  if (target === "pending") return <OpeningThreadLoadingScreen />;
  if (target === "unavailable" || target === "failed")
    return (
      <ThreadConnectionWaitScreen
        environment={environmentId}
        connecting={false}
        onRetry={() =>
          target === "failed" ? appAtomRegistry.refresh(targetAtom) : refreshAgents()
        }
        onOpenConnections={() => {
          void navigation.navigate("Connections");
        }}
      />
    );
  const child = parsePaddockChildThreadId(threadId);
  if (target === "missing")
    return (
      <ThreadUnavailableScreen
        reason={child === null ? "missing" : "missing-child"}
        environment={environmentId}
        onReconnect={() => {
          refreshAgents();
          appAtomRegistry.refresh(targetAtom);
        }}
        onOpenConnections={() => {
          void navigation.navigate("Connections");
        }}
        onAddEnvironment={() => {
          void navigation.navigate("ConnectionsNew");
        }}
      />
    );
  return (
    <SessionScope key={`${environmentId}:${threadId}`} sessionId={child?.sessionId ?? threadId}>
      {child === null ? (
        <PaddockThreadRoute {...props} />
      ) : (
        <PaddockChildThreadRoute {...props} child={child} />
      )}
    </SessionScope>
  );
}

/**
 * One of a session's child threads as a thread of its own: a provider's own subagent, read only,
 * with its state on the subagent bar. It never turns into a new task when it is gone.
 */
function PaddockChildThreadRoute(
  props: ThreadRouteScreenProps & {
    readonly environmentId: EnvironmentId;
    readonly child: PaddockChildThreadRef;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const client = usePaddock();
  const { session, connection, error, reconnect } = useSession();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back from the background, the session watch resumes from its cursor at once instead of after its backoff
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previous === "background") reconnect();
      previous = state;
    });
    return () => subscription.remove();
  }, [reconnect]);
  const { thread, entries, error: threadError } = useThread(props.child.threadId);
  const latestTurn = useTurn(entries.findLast((entry) => entry.kind === "turn")?.id ?? "").turn;
  const canOperateThreads = useAgentAccess(props.environmentId).canOperateThreads;
  const environmentLabel =
    useAtomValue(agentEntryAtom(props.environmentId))?.displayName ?? props.environmentId;
  const withInspectorHeader = (content: ReactNode) =>
    props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader title={gt`Subagent`} {...props.inspectorPresentation} />
        {content}
      </InspectorHeaderShownContext>
    ) : (
      content
    );
  if (
    (session !== null &&
      (session.id !== props.child.sessionId || session.agentId !== props.environmentId)) ||
    paddockSessionDeleted({
      connection,
      session,
      error,
      threadNotFound: paddockThreadNotFound(thread, threadError),
    })
  ) {
    return withInspectorHeader(
      <ThreadUnavailableScreen
        reason="missing-child"
        environment={environmentLabel}
        onReconnect={reconnect}
        onOpenConnections={() => {
          void navigation.navigate("Connections");
        }}
        onAddEnvironment={() => {
          void navigation.navigate("ConnectionsNew");
        }}
      />,
    );
  }
  if (session === null || thread === undefined) {
    return withInspectorHeader(
      connection === "error" ? (
        <ThreadConnectionWaitScreen
          environment={environmentLabel}
          connecting={false}
          onRetry={reconnect}
          onOpenConnections={() => {
            void navigation.navigate("Connections");
          }}
        />
      ) : (
        <OpeningThreadLoadingScreen />
      ),
    );
  }
  const stopFailed = (cause: unknown) => {
    Dialog.alert(gt`Could not stop the agent`, errorDisplayMessage(cause, m) ?? gt`Try again.`);
  };
  return (
    <InspectorHeaderShownContext value={props.inspectorPresentation !== undefined}>
      <ChildThreadRouteContent
        {...props}
        environmentId={EnvironmentId.make(session.agentId)}
        shell={paddockChildThreadShell(session, thread, m)}
        childThread={thread}
        status={paddockSubagentStatus(thread, latestTurn)}
        harness={session.harness}
        sessionModel={session.config.model}
        canStop={canOperateThreads && paddockThreadStop(props.child.sessionId, thread) !== null}
        onStop={() =>
          void stopPaddockSession(client, props.child.sessionId, {
            threadId: props.child.threadId,
          }).catch(stopFailed)
        }
        connectionPhase={paddockConnectionPhase(connection)}
        environmentLabel={environmentLabel}
      />
    </InspectorHeaderShownContext>
  );
}

const ignoreDraftChange = () => {};
const ignoreDraftAsync = async () => {};
const ignorePaste = async () => false;
const ignoreSend = async () => null;
const NO_CHILD_THREAD_INPUTS: ReadonlyArray<EnvironmentThreadShell> = [];

/** A child thread's screen: its timeline and the subagent bar in place of a composer. */
function ChildThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly environmentId: EnvironmentId;
    readonly child: PaddockChildThreadRef;
    readonly shell: OrchestrationV2ThreadShell;
    readonly childThread: Thread;
    readonly status: ProviderSubagentStatus;
    readonly harness: Harness;
    readonly sessionModel: string | null;
    readonly canStop: boolean;
    readonly onStop: () => void;
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly environmentLabel: string;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { connection, reconnect } = useSession();
  const navigation = useNavigation();
  const timeline = usePaddockThreadTimeline(props.child.threadId);
  usePublishPaddockThreadFacts(timeline, { thread: props.childThread });
  const selectedThread = {
    ...presentThreadShell(props.environmentId, props.shell),
    pendingBackgroundTasks: paddockPendingBackgroundWork(
      props.shell.id,
      timeline.threads.values(),
      timeline.tasks,
    ),
  };
  const requests = useSelectedThreadRequests(props.child.threadId);
  const serverConfig = useAgentSessionServerConfig({
    environmentId: selectedThread.environmentId,
    harness: props.harness,
    sessionId: props.child.sessionId,
    sessionModel: props.sessionModel,
  });
  const [feedCache] = useState(createThreadFeedCache);
  const hiddenRoutineNotices = useAtomValue(userHiddenRoutineNoticesAtom);
  const selectedThreadFeed = buildThreadFeed(timeline.visibleTurnItems, {
    anchoredMessages: [],
    cache: feedCache,
    resolve: m,
    locale,
    hiddenRoutineNotices,
  });
  const runtime = selectedThread.runtime ?? null;
  const contentPresentation = projectThreadContentPresentation({
    hasDetail: !timeline.loading,
    detailError: timeline.error,
    detailDeleted: connection === "deleted",
    connectionState: props.connectionPhase,
    resolve: m,
  });
  const threadStatusLabel = useDelayedStatus(
    scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    connection === "reconnecting" || connection === "connecting"
      ? gt`Reconnecting…`
      : connection === "error"
        ? gt`Connection lost`
        : timeline.loading
          ? gt`Loading messages…`
          : null,
  );
  const historyControls =
    !timeline.hasMore && timeline.error === null
      ? undefined
      : {
          hasMoreHistory: timeline.hasMore,
          loading: timeline.loadingMore,
          error: timeline.error,
          gaps: [],
          onLoadGap: async () => {},
          onLoadEarlier: () => {
            void timeline.loadMore();
          },
          onLoadThrough: () => {
            void timeline.loadMore();
          },
        };
  const goBack = useWorkspaceBackNavigation();
  return (
    <>
      {timeline.sources}
      {props.inspectorPresentation ? (
        <ThreadInspectorHeader
          title={selectedThread.title}
          subtitle={threadStatusLabel ?? undefined}
          {...props.inspectorPresentation}
        />
      ) : null}
      <ThreadScreenBinding
        header={
          props.inspectorPresentation ? null : (
            <AppBar
              title={selectedThread.title}
              subtitle={threadStatusLabel ?? props.environmentLabel}
              onBackToList={goBack}
              hideBottomBorder
            />
          )
        }
        canOperateThread={connection !== "deleted"}
        selectedThread={selectedThread}
        childThreadInputs={NO_CHILD_THREAD_INPUTS}
        selectedThreadDetailRef={{
          environmentId: selectedThread.environmentId,
          threadId: selectedThread.id,
        }}
        contentPresentation={contentPresentation}
        screenTone={connectionTone(props.connectionPhase, false, m)}
        connectionError={connection === "error" ? gt`Connection lost` : null}
        environmentLabel={props.environmentLabel}
        feedbackSubmissions={[]}
        onDismissFeedback={() => {}}
        selectedThreadFeed={selectedThreadFeed}
        activityRun={selectedThread.latestRun ?? null}
        activeWorkStartedAt={resolveThreadWorkingStartedAt({ runtime })}
        isCompacting={false}
        providerSubagentStatus={props.status}
        creationState={null}
        worktreeSetup={null}
        activePendingApproval={requests.activePendingApproval}
        activePendingApprovals={requests.activePendingApprovals}
        respondingApprovalId={requests.respondingApprovalId}
        activePendingUserInput={requests.activePendingUserInput}
        activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
        activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        connectionStateLabel={props.connectionPhase}
        historyControls={historyControls}
        activeThreadBusy={threadRuntimeIsActive(runtime)}
        canStopThread={props.canStop}
        queuedRunEdit={null}
        composerDraftKey={null}
        followUpBehavior={DEFAULT_FOLLOW_UP_BEHAVIOR}
        canSteerActiveTurn={false}
        isSavingQueuedEdit={false}
        onCancelQueuedRunEdit={() => {}}
        onRemoveQueuedEditAttachment={() => {}}
        environmentId={selectedThread.environmentId}
        projectWorkspaceRoot={null}
        threadCwd={null}
        selectedThreadQueueCount={0}
        queuedMessages={[]}
        dispatchingMessageId={null}
        layoutVariant={layout.variant}
        usesAutomaticContentInsets={NATIVE_LIQUID_GLASS_SUPPORTED}
        onOpenConnectionEditor={() => {
          void navigation.navigate("Connections");
        }}
        onChangeDraftMessage={ignoreDraftChange}
        onPickDraftMedia={ignoreDraftAsync}
        onPickDraftFiles={ignoreDraftAsync}
        onNativePasteImages={ignorePaste}
        onNativePasteText={ignoreDraftAsync}
        onRemoveDraftImage={ignoreDraftChange}
        serverConfig={serverConfig}
        onStopThread={props.onStop}
        onResumeQueue={null}
        onSendMessage={ignoreSend}
        offersSideChat={false}
        onSendCommand={ignoreSend}
        onReconnectEnvironment={reconnect}
        canSwitchThreadProvider={false}
        onSelectUserInputOption={requests.onSelectUserInputOption}
        onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmitUserInput={requests.onSubmitUserInput}
        onDismissUserInput={requests.onDismissUserInput}
      />
    </>
  );
}

/** The route's session from Paddock: its thread view once read, a message when it is gone. */
function PaddockThreadRoute(
  props: ThreadRouteScreenProps & { readonly environmentId: EnvironmentId },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const routeName = useRoute().name;
  const client = usePaddock();
  const { session: watched, connection, error, reconnect } = useSession();
  const timeline = usePaddockThreadTimeline();
  const [receipt, setReceipt] = useState(useThreadSubmission().read);
  const submitted =
    receipt !== null &&
    receipt.paddock === client &&
    receipt.session.agentId === props.environmentId &&
    receipt.session.id === props.route.params?.threadId &&
    timeline.session === null &&
    connection !== "error" &&
    connection !== "deleted" &&
    error === null
      ? receipt
      : null;
  if (submitted !== receipt) setReceipt(submitted);
  const session = watched ?? submitted?.session ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back from the background, the session watch resumes from its cursor at once instead of after its backoff
  useEffect(() => {
    let previous = AppState.currentState;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" && previous === "background") reconnect();
      previous = state;
    });
    return () => subscription.remove();
  }, [reconnect]);
  const { selectedThread: listedThread, selectedEnvironmentConnection } = useThreadSelection();
  const environmentLabel =
    useAtomValue(agentEntryAtom(props.environmentId))?.displayName ?? props.environmentId;
  const pullRequestStatuses = useAtomValue(pullRequestStatusesAtom, (statuses) =>
    session === null
      ? NO_PULL_REQUEST_STATUSES
      : (statuses.get(session.id) ?? NO_PULL_REQUEST_STATUSES),
  );
  const [shownSessionId, setShownSessionId] = useState<string | null>(null);
  if (session !== null && shownSessionId !== session.id) setShownSessionId(session.id);
  const withInspectorHeader = (content: ReactNode) =>
    props.inspectorPresentation ? (
      <InspectorHeaderShownContext value>
        <ThreadInspectorHeader
          title={listedThread?.title ?? gt`Session`}
          {...props.inspectorPresentation}
        />
        {content}
      </InspectorHeaderShownContext>
    ) : (
      content
    );
  const mismatch =
    watched !== null &&
    (watched.id !== firstRouteParam(props.route.params?.threadId) ||
      watched.agentId !== props.environmentId);
  if (mismatch || paddockSessionDeleted({ connection, session, error, threadNotFound: false })) {
    if (
      !mismatch &&
      routeName === "Thread" &&
      !props.inspectorPresentation &&
      shownSessionId === null
    ) {
      return <UnavailableThreadDraftRedirect environmentId={props.environmentId} />;
    }
    return withInspectorHeader(
      <ThreadUnavailableScreen
        reason="missing"
        environment={environmentLabel}
        onReconnect={reconnect}
        onOpenConnections={() => {
          void navigation.navigate("Connections");
        }}
        onAddEnvironment={() => {
          void navigation.navigate("ConnectionsNew");
        }}
      />,
    );
  }
  if (session === null) {
    return withInspectorHeader(
      connection === "error" ? (
        <ThreadConnectionWaitScreen
          environment={environmentLabel}
          connecting={false}
          onRetry={reconnect}
          onOpenConnections={() => {
            void navigation.navigate("Connections");
          }}
        />
      ) : (
        <OpeningThreadLoadingScreen />
      ),
    );
  }
  const shell = presentThreadShell(
    EnvironmentId.make(session.agentId),
    paddockThreadShell(session, undefined, null, undefined, pullRequestStatuses),
  );
  const thread: EnvironmentThreadShell =
    listedThread?.id === session.id
      ? { ...shell, lastVisitedAt: listedThread.lastVisitedAt }
      : shell;
  return (
    <InspectorHeaderShownContext value={props.inspectorPresentation !== undefined}>
      <ThreadRouteContent
        {...props}
        thread={thread}
        session={session}
        firstMessage={submitted?.message}
        timeline={timeline}
        pullRequestStatuses={pullRequestStatuses}
        connectionPhase={paddockConnectionPhase(connection)}
        environmentLabel={selectedEnvironmentConnection?.environmentLabel ?? environmentLabel}
      />
    </InspectorHeaderShownContext>
  );
}

function ThreadRouteContent(
  props: ThreadRouteScreenProps & {
    readonly thread: EnvironmentThreadShell;
    readonly session: Session;
    readonly firstMessage: LocalThreadMessage | undefined;
    readonly timeline: ReturnType<typeof usePaddockThreadTimeline>;
    readonly pullRequestStatuses: ReadonlyArray<PaddockPullRequestStatus>;
    readonly connectionPhase: EnvironmentConnectionPhase;
    readonly environmentLabel: string;
  },
) {
  const gt = useGT();
  const m = useMessages();
  const { layout, showInspector, toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { selectedThreadProject } = useThreadSelection();
  useRememberThreadProject(selectedThreadProject);
  const selectedThread = props.thread;
  const client = usePaddock();
  const { connection, reconnect } = useSession();
  const { session, timeline } = props;
  const { canStop } = useThread("main");
  const canOperateThread = connection !== "deleted";
  const agentAccess = useAgentAccess(selectedThread.environmentId);
  const canReadTerminal = agentAccess.canUseTerminal;
  const canOperateTerminal = agentAccess.canUseTerminal;
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const missingWorkspace = useMissingWorkspace(selectedThread);
  const live = useLive(selectedThread.id)?.facts ?? null;
  usePublishPaddockThreadFacts(timeline, {
    liveModel: live?.model ?? null,
    liveEffort: live?.effort ?? null,
    pullRequestStatuses: props.pullRequestStatuses,
  });
  const serverConfig = useAgentSessionServerConfig({
    environmentId: selectedThread.environmentId,
    harness: session.harness,
    sessionId: selectedThread.id,
    sessionModel: session.config.model ?? null,
  });
  const composer = useThreadComposerState({
    thread: selectedThread,
    timeline,
    serverConfig,
    session,
    live,
    firstMessage: props.firstMessage,
  });
  const backgroundTasks = paddockPendingBackgroundWork(
    selectedThread.id,
    timeline.threads.values(),
    timeline.tasks,
  );
  const threadWithPaddockState: EnvironmentThreadShell = {
    ...selectedThread,
    pendingBackgroundTasks: backgroundTasks,
    modelSelection: composer.modelSelection,
    runtimeMode: composer.runtimeMode,
    interactionMode: composer.interactionMode,
  };
  const gitState = useSelectedThreadGitState();
  const gitActions = useSelectedThreadGitActions();
  const requests = useSelectedThreadRequests("main");
  const asking = usePaddockAskingThreads();
  const childThreadInputs = paddockChildThreadInputs(session, asking.threads, m).map((shell) =>
    presentThreadShell(selectedThread.environmentId, shell),
  );
  useThreadStatusAnnouncements({
    threadKey: scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject:
      props.inspectorPresentation !== undefined && "onMaximize" in props.inspectorPresentation
        ? selectedThread.title
        : null,
    approvalRequestId: null,
    userInputRequestId: requests.activePendingUserInput?.requestId ?? null,
    shellRequestId: selectedThread.source.pendingRuntimeRequest?.id ?? null,
    shellPendingUserInput: selectedThread.hasPendingUserInput === true,
    working: composer.activeWorkStartedAt !== null || composer.isCompacting,
    followUps: composer.followUps,
    run: composer.selectedThreadAnnouncedRun,
    detailBehind: composer.selectedThreadDetailBehindShell,
  });
  const historyControls =
    !timeline.hasMore && timeline.error === null
      ? undefined
      : {
          hasMoreHistory: timeline.hasMore,
          loading: timeline.loadingMore,
          error: timeline.error,
          gaps: [],
          onLoadGap: async () => {},
          onLoadEarlier: () => {
            void timeline.loadMore();
          },
          onLoadThrough: () => {
            void timeline.loadMore();
          },
        };
  const navigation = useNavigation();
  const params = props.route.params ?? {};
  const environmentIdRaw = firstRouteParam(params.environmentId);
  const environmentId = environmentIdRaw ? EnvironmentId.make(environmentIdRaw) : null;
  const threadId = firstRouteParam(params.threadId);
  const routeThreadIdentity =
    environmentIdRaw !== null && threadId !== null ? `${environmentIdRaw}:${threadId}` : null;
  // The chosen mode survives thread switches; "route" only applies while the route
  // supplies an inspector, which is also the default whenever it does.
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const previewTarget = props.inspectorPresentation ? undefined : params.inspector;
  const inspectorMode = (() => {
    if (previewTarget) return "preview";
    const mode =
      props.renderInspector === undefined
        ? chosenInspectorMode === "route"
          ? null
          : chosenInspectorMode
        : chosenInspectorMode === null || chosenInspectorMode === "route"
          ? "route"
          : chosenInspectorMode;
    return mode === "files" && selectedThreadCwd === null ? null : mode;
  })();
  const revealPreview = useEffectEvent(() => showInspector());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the workspace navigator's inspector pane when route params bring a preview target
  useEffect(() => {
    if (previewTarget) revealPreview();
  }, [previewTarget]);
  const routeEnvironmentRuntime = useRemoteEnvironmentRuntime(environmentId);

  const usesNativeHeaderGlass = NATIVE_LIQUID_GLASS_SUPPORTED;
  const headerSubtitle = [selectedThreadProject?.title ?? null, props.environmentLabel]
    .filter(Boolean)
    .join(" · ");
  const gitStatus = useEnvironmentQuery(
    selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  useAtomMount(
    vcsStatusRevalidation(
      selectedThread !== null && selectedThreadCwd !== null
        ? { environmentId: selectedThread.environmentId, cwd: selectedThreadCwd }
        : null,
    ),
  );
  const { sessions: knownTerminalSessions } = useKnownTerminalSessions({
    environmentId: selectedThread.environmentId,
    threadId: selectedThread.id,
  });
  const terminalMenuSessions = buildTerminalMenuSessions(
    {
      knownSessions: knownTerminalSessions ?? [],
      workspaceRoot: selectedThreadProject?.workspaceRoot ?? null,
    },
    m,
  );

  const gitActionProgressTarget = {
    environmentId: selectedThread.environmentId,
    cwd: selectedThreadCwd,
  };
  const gitActionThreadRef = {
    environmentId: selectedThread.environmentId,
    threadId: selectedThread.id,
  };
  const gitActionProgress = useGitActionProgress(gitActionProgressTarget, gitActionThreadRef);
  const openPullRequest = useOpenPullRequest();

  const handleOpenGitInspector = () => {
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode("git");
    showInspector();
  };
  const handleOpenFilesInspector = () => {
    if (selectedThreadCwd === null) {
      return;
    }
    navigation.setParams({ inspector: undefined });
    setChosenInspectorMode(props.renderInspector === undefined ? "files" : "route");
    showInspector();
  };
  const handleSelectInspectorFile = (path: string) => {
    const params = {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      path: path.split("/").filter((segment) => segment.length > 0),
    };
    navigation.navigate("ThreadFile", params);
  };
  const renderGitInspector = () => (
    <GitOverviewSheet
      presentation="inspector"
      route={{ params: { environmentId: environmentId!, threadId: threadId! } }}
    />
  );
  const renderFilesInspector = () =>
    selectedThreadCwd !== null ? (
      <InspectorSheetContext.Consumer>
        {(closeInspectorSheet) => (
          <ThreadFileNavigatorPane
            cwd={selectedThreadCwd}
            environmentId={selectedThread.environmentId}
            projectName={selectedThreadProject?.title ?? gt`Files`}
            selectedPath={null}
            onSelectFile={(path) =>
              closeInspectorSheet
                ? closeInspectorSheet(() => handleSelectInspectorFile(path))
                : handleSelectInspectorFile(path)
            }
          />
        )}
      </InspectorSheetContext.Consumer>
    ) : null;
  const renderPreviewInspector = () =>
    previewTarget ? (
      <ThreadInspectorPreviewWhileVisible
        target={previewTarget}
        renderThread={(screen) => <ThreadRouteScreen {...screen} />}
        onClose={toggleAuxiliaryPane}
        onOpen={(inspector) => {
          if (
            inspector.type === "thread" &&
            inspector.environmentId === environmentId &&
            inspector.threadId === threadId
          ) {
            toggleAuxiliaryPane();
            return;
          }
          navigation.setParams({ inspector });
        }}
      />
    ) : null;
  const inspectorContent: InspectorContent | null =
    inspectorMode === null
      ? null
      : {
          active: inspectorMode,
          resetKeys: [routeThreadIdentity, selectedThreadCwd],
          panes: [
            ...(inspectorMode === "preview"
              ? [
                  {
                    key: "preview",
                    render: renderPreviewInspector,
                  },
                ]
              : []),
            { key: "files", render: renderFilesInspector, prewarm: true },
            { key: "git", render: renderGitInspector, prewarm: true },
            ...(props.renderInspector ? [{ key: "route", render: props.renderInspector }] : []),
          ],
        };

  const handleOpenConnectionEditor = () => {
    void navigation.navigate("Connections");
  };
  const stopFailed = (error: unknown) => {
    Dialog.alert(gt`Could not stop the agent`, errorDisplayMessage(error, m) ?? gt`Try again.`);
  };
  const handleRequestStopThread = () => {
    if (!canStop) return;
    Dialog.confirm({
      title: gt`Stop agent?`,
      message: gt`Stop ${{ label: selectedThread.title }}?`,
      confirmText: gt({ context: "verb, confirm button" })`Stop`,
      destructive: true,
      onConfirm: () => void stopPaddockSession(client, selectedThread.id).catch(stopFailed),
    });
  };

  const handleOpenTerminal = (nextTerminalId?: string | null) => {
    if (
      !selectedThreadProject?.workspaceRoot ||
      !readAgentAccess(selectedThread.environmentId).canUseTerminal
    ) {
      return;
    }

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      ...(nextTerminalId ? { terminalId: nextTerminalId } : {}),
    });
  };

  const handleOpenNewTerminal = () => {
    if (
      !selectedThreadProject?.workspaceRoot ||
      !readAgentAccess(selectedThread.environmentId).canUseTerminal
    ) {
      return;
    }

    const nextId = nextOpenTerminalId({
      listedTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readAgentAccess(selectedThread.environmentId).canUseTerminal
        ? { uniqueSuffix: uuidv4() }
        : {}),
    });
    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: nextId,
    });
  };

  const handleRunProjectScript = async (script: ProjectScript) => {
    if (
      !selectedThreadProject?.workspaceRoot ||
      !readAgentAccess(selectedThread.environmentId).canUseTerminal
    ) {
      return;
    }

    const targetTerminalId = resolveProjectScriptTerminalId({
      existingTerminalIds: terminalMenuSessions.map((session) => session.terminalId),
      ...(knownTerminalSessions === null ||
      !readAgentAccess(selectedThread.environmentId).canUseTerminal
        ? { uniqueSuffix: uuidv4() }
        : {}),
      hasRunningTerminal: terminalMenuSessions.some(
        (session) => session.status === "running" || session.status === "starting",
      ),
    });
    const preferredWorktreePath = resolvePreferredThreadWorktreePath({
      threadShellWorktreePath: selectedThread.worktreePath ?? null,
      threadDetailWorktreePath: null,
    });
    const cwd = projectScriptCwd({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    const env = projectScriptRuntimeEnv({
      project: { cwd: selectedThreadProject.workspaceRoot },
      worktreePath: preferredWorktreePath,
    });
    stagePendingTerminalLaunch({
      target: {
        environmentId: selectedThread.environmentId,
        threadId: selectedThread.id,
        terminalId: targetTerminalId,
      },
      launch: {
        cwd,
        worktreePath: preferredWorktreePath,
        env,
        initialInput: projectScriptTerminalInput(script.command),
        stopOnSettle: script.stopOnSettle ?? false,
      },
    });

    void navigation.navigate("ThreadTerminal", {
      environmentId: String(selectedThread.environmentId),
      threadId: String(selectedThread.id),
      terminalId: targetTerminalId,
    });
  };
  const threadGitControlProps = {
    environmentId: environmentIdRaw ?? "",
    threadId: threadId ?? "",
    onOpenFilesInspector: selectedThreadCwd !== null ? handleOpenFilesInspector : undefined,
    onOpenGitInspector: handleOpenGitInspector,
    onMergeBack: undefined,
    currentBranch: selectedThread.branch ?? null,
    tracksRepositories: (selectedThreadProject?.trackedFolders?.length ?? 0) > 0,
    gitStatus: gitStatus.data,
    gitOperationLabel: gitState.gitOperationLabel,
    canOpenTerminal:
      Boolean(selectedThreadProject?.workspaceRoot) && (canReadTerminal || canOperateTerminal),
    canOperateTerminal,
    canOpenFiles: Boolean(selectedThreadProject?.workspaceRoot) && agentAccess.canReadFiles,
    projectScripts: selectedThreadProject
      ? resolveProjectScripts(
          routeEnvironmentRuntime?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
          selectedThreadProject,
        )
      : [],
    terminalSessions: terminalMenuSessions,
    onOpenTerminal: handleOpenTerminal,
    onOpenNewTerminal: handleOpenNewTerminal,
    onRunProjectScript: handleRunProjectScript,
    onPull: gitActions.onPullSelectedThreadBranch,
    onRunAction: gitActions.onRunSelectedThreadGitAction,
  };
  const contentPresentation = projectThreadContentPresentation({
    hasDetail: !timeline.loading,
    detailError: timeline.error,
    detailDeleted: connection === "deleted",
    connectionState: props.connectionPhase,
    resolve: m,
  });
  const connectionStatusLabel =
    connection === "reconnecting" || connection === "connecting"
      ? gt`Reconnecting…`
      : connection === "error"
        ? gt`Connection lost`
        : null;
  // Transient states go in the header subtitle so the composer's status slot doesn't jump.
  const threadStatusLabel = useDelayedStatus(
    scopedThreadKey(selectedThread.environmentId, selectedThread.id),
    connectionStatusLabel ?? (timeline.loading ? gt`Loading messages…` : null),
  );
  const inspectorHeader = props.inspectorPresentation ? (
    <ThreadInspectorHeader
      title={selectedThread.title || gt`Session`}
      subtitle={threadStatusLabel ?? undefined}
      {...props.inspectorPresentation}
    />
  ) : null;

  return (
    <>
      {timeline.sources}
      {asking.sources}
      {contentPresentation.kind === "ready" ? (
        <ThreadVisitWatermark thread={selectedThread} />
      ) : null}
      {inspectorHeader}
      {!props.inspectorPresentation && inspectorContent ? (
        <Inspector
          // A route's own inspector (files) opens once per thread; going back keeps the user's choice.
          revealKey={
            props.renderInspector !== undefined && selectedThreadCwd !== null
              ? (routeThreadIdentity ?? undefined)
              : undefined
          }
          content={inspectorContent}
        />
      ) : null}
      <GitActionProgressOverlay
        progress={gitActionProgress}
        onDismiss={() => dismissGitActionResult(gitActionThreadRef)}
        onOpenPullRequest={openPullRequest}
      />
      <ThreadScreenBinding
        header={
          props.inspectorPresentation ? null : (
            <ThreadHeader
              title={selectedThread.title}
              subtitle={threadStatusLabel ?? headerSubtitle}
              gitControls={threadGitControlProps}
              hasThreadCwd={selectedThreadCwd !== null}
              inspectorMode={inspectorMode}
              onOpenFilesInspector={handleOpenFilesInspector}
              onReturnToThread={props.onReturnToThread}
            />
          )
        }
        canOperateThread={canOperateThread}
        selectedThread={threadWithPaddockState}
        modelStatus={composer.modelStatus}
        childThreadInputs={childThreadInputs}
        selectedThreadDetailRef={{
          environmentId: selectedThread.environmentId,
          threadId: selectedThread.id,
        }}
        contentPresentation={contentPresentation}
        screenTone={connectionTone(props.connectionPhase, false, m)}
        connectionError={connection === "error" ? gt`Connection lost` : null}
        environmentLabel={props.environmentLabel}
        feedbackSubmissions={[]}
        onDismissFeedback={() => {}}
        selectedThreadFeed={composer.selectedThreadFeed}
        attachmentProblem={composer.attachmentProblem}
        pendingHandoff={composer.pendingHandoff}
        activityRun={composer.selectedThreadActivityRun}
        activeWorkStartedAt={composer.activeWorkStartedAt}
        isCompacting={composer.isCompacting}
        compactBeforeSend={composer.compactBeforeSend}
        runlessWorkActive={composer.runlessWorkActive}
        extensionStatuses={composer.extensionStatuses}
        providerSubagentStatus={composer.providerSubagentStatus}
        creationState={null}
        worktreeSetup={null}
        activePendingApproval={requests.activePendingApproval}
        activePendingApprovals={requests.activePendingApprovals}
        respondingApprovalId={requests.respondingApprovalId}
        activePendingUserInput={requests.activePendingUserInput}
        activePendingUserInputDrafts={requests.activePendingUserInputDrafts}
        activePendingUserInputAnswers={requests.activePendingUserInputAnswers}
        respondingUserInputId={requests.respondingUserInputId}
        connectionStateLabel={props.connectionPhase}
        historyControls={historyControls}
        activeThreadBusy={composer.activeThreadBusy}
        canStopThread={canStop}
        queuedRunEdit={composer.queuedRunEdit}
        composerDraftKey={composer.composerDraftKey}
        followUpBehavior={composer.followUpBehavior}
        canSteerActiveTurn={composer.canSteerActiveTurn}
        isSavingQueuedEdit={composer.isSavingQueuedEdit}
        onCancelQueuedRunEdit={composer.cancelQueuedRunEdit}
        onRemoveQueuedEditAttachment={composer.onRemoveQueuedEditAttachment}
        environmentId={selectedThread.environmentId}
        projectWorkspaceRoot={selectedThreadProject?.workspaceRoot ?? null}
        threadCwd={selectedThreadCwd}
        selectedThreadQueueCount={composer.selectedThreadQueueCount}
        queuedMessages={composer.selectedThreadQueuedMessages}
        dispatchingMessageId={composer.dispatchingQueuedMessageId}
        layoutVariant={layout.variant}
        usesAutomaticContentInsets={usesNativeHeaderGlass}
        onOpenConnectionEditor={handleOpenConnectionEditor}
        onChangeDraftMessage={composer.onChangeDraftMessage}
        onPickDraftMedia={composer.onPickDraftMedia}
        onPickDraftFiles={composer.onPickDraftFiles}
        onNativePasteImages={composer.onNativePasteImages}
        onNativePasteText={composer.onNativePasteText}
        onRemoveDraftImage={composer.onRemoveDraftImage}
        serverConfig={serverConfig}
        onStopThread={handleRequestStopThread}
        missingWorkspace={missingWorkspace}
        onResumeQueue={composer.onResumeQueue}
        onSendMessage={composer.onSendMessage}
        offersSideChat={composer.sideChatUnavailableReason === null}
        onSendCommand={composer.onSendCommand}
        onReconnectEnvironment={reconnect}
        canSwitchThreadProvider={composer.canSwitchThreadProvider}
        onSelectUserInputOption={requests.onSelectUserInputOption}
        onChangeUserInputCustomAnswer={requests.onChangeUserInputCustomAnswer}
        onSubmitUserInput={requests.onSubmitUserInput}
        onDismissUserInput={requests.onDismissUserInput}
      />
    </>
  );
}

export function FullscreenThreadRouteScreen(
  props: StaticScreenProps<{
    readonly environmentId: string;
    readonly threadId: string;
  }>,
) {
  const navigation = useNavigation();
  return (
    <InspectorContentScope>
      <ThreadRouteScreen
        route={props.route}
        inspectorPresentation={{ onClose: () => navigation.goBack() }}
      />
    </InspectorContentScope>
  );
}

/** Reads the pane state itself, so a sidebar toggle doesn't re-render the whole thread screen. */
function ThreadInspectorPreviewWhileVisible(props: Parameters<typeof ThreadInspectorPreview>[0]) {
  const { panes } = useWorkspacePaneState();
  return panes.auxiliaryPaneVisible ? <ThreadInspectorPreview {...props} /> : null;
}
