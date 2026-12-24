import type { NavigationState } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Linking from "expo-linking";
import { AppState, Dimensions, Platform } from "react-native";

import { deriveLayout } from "../../../lib/layout";
import {
  NATIVE_METRICS_TIMEOUT_MS,
  nativeWorkspaceColumnsSupportedFor,
} from "../../../native/NativeWorkspaceColumns";
import {
  currentNativeLayoutMetrics,
  firstNativeLayoutMetrics,
} from "../../../native/native-layout-metrics";
import { loadPreferences, savePreferencesPatch } from "../../../persistence/imperative";
import { rootStackState, type RootStackNavigation } from "../../../lib/root-stack-reset";
import { rootNavigationRef, whenRootNavigationReady } from "../../../lib/rootNavigation";
import { selectWorkspaceDetail } from "./workspace-detail-selection";
import { workspaceRoutesOf } from "../workspace-overlay-routes";
import type { WorkspaceSelections } from "../../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../../state/atom-registry";
import { agentDirectoryAtom, agentListAtom, agentUnavailableAtom } from "../../../state/agents";
import { padcodeUserIdAtom } from "../../../state/padcodeAuthState";
import { environmentPresentations } from "../../../state/presentation";
import { agentSessionsReadAtom } from "../../../state/paddockSessions";
import { environmentThreadShells, startOpeningEnvironmentThread } from "../../../state/threads";
import {
  rememberedSettingsPage,
  workspaceSelectionsIn,
  type WorkspaceSelectionCheck,
} from "./workspace-tab-navigation";

// Only iOS columns reopen a remembered page; Android always opens a tab on its list.
const REMEMBERS = Platform.OS === "ios";

// Read synchronously when a tab opens, so it lives in memory and is saved when the app leaves
// the foreground rather than on every chat switch.
let selections: WorkspaceSelections = {};
let saved = selections;
let hydration: Promise<void> | null = null;

function save() {
  const writing = selections;
  if (saved === writing) return;
  // Marked saved only once written, so a failed write is retried on the next background.
  void savePreferencesPatch({ workspaceSelections: writing })
    .then(() => {
      saved = writing;
    })
    .catch(() => undefined);
}

// Route keys only name routes of the session that wrote them; a saved one would make a tab rebuild
// its page under a stale key, which UIKit animates as a pop and a push.
function withoutRouteKeys(saved: WorkspaceSelections | undefined): WorkspaceSelections {
  const omitKey = <Selection extends { readonly key?: string }>({ key: _, ...rest }: Selection) =>
    rest;
  const {
    threads,
    pullRequests,
    issues,
    settingsKey: _,
    threadsDraft: _draft,
    ...rest
  } = saved ?? {};
  return {
    ...rest,
    ...(threads ? { threads: omitKey(threads) } : {}),
    ...(pullRequests ? { pullRequests: omitKey(pullRequests) } : {}),
    ...(issues ? { issues: omitKey(issues) } : {}),
  };
}

/** Loads the saved selections once; pages visited before it resolves win over saved ones. */
export function hydrateWorkspaceSelections() {
  if (!REMEMBERS) return Promise.resolve();
  hydration ??= loadPreferences()
    .then((preferences) => {
      selections = { ...withoutRouteKeys(preferences.workspaceSelections), ...selections };
      saved = selections;
      AppState.addEventListener("change", (status) => {
        if (status !== "active") save();
      });
    })
    .catch(() => undefined);
  return hydration;
}

export function currentWorkspaceSelections(): WorkspaceSelections {
  return selections.userId === appAtomRegistry.get(padcodeUserIdAtom) ? selections : {};
}

/**
 * The navigation container's `onReady` and `onStateChange`: remembers the page each tab is
 * showing. The initial state, such as a cold start's reopened chat, reaches only `onReady`.
 */
export function recordWorkspaceSelections(state: NavigationState | undefined) {
  if (!REMEMBERS || !state) return;
  const userId = appAtomRegistry.get(padcodeUserIdAtom);
  if (userId === null) return;
  const previous = currentWorkspaceSelections();
  const next = workspaceSelectionsIn(state.routes.slice(0, state.index + 1), previous);
  if (previous !== next) selections = { ...next, userId };
}

function environmentRemoved(environmentId: string) {
  return (
    appAtomRegistry.get(agentListAtom).isReady &&
    !appAtomRegistry.get(agentUnavailableAtom(environmentId as EnvironmentId)) &&
    !appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .has(environmentId as EnvironmentId)
  );
}

/**
 * A remembered chat is gone once its environment was removed, or once that environment's
 * sessions are read in full without it. Before then there is nothing to contradict it.
 */
export const workspaceSelectionCheck: WorkspaceSelectionCheck = {
  thread: (selection) => {
    if (environmentRemoved(selection.environmentId)) return false;
    const environmentId = selection.environmentId as EnvironmentId;
    if (appAtomRegistry.get(agentSessionsReadAtom(environmentId)) === "unread") return true;
    return appAtomRegistry
      .get(environmentThreadShells.environmentThreadIndexAtom(environmentId))
      .has(selection.threadId as ThreadId);
  },
  pullRequest: (selection) => !environmentRemoved(selection.environmentId),
  issue: (selection) => !environmentRemoved(selection.environmentId),
};

/** Whether the window lays the workspace out in columns, by the rule the layout itself uses. */
export function workspaceHasColumns() {
  const metrics = currentNativeLayoutMetrics();
  const { width, height } = metrics ?? Dimensions.get("window");
  return deriveLayout({
    width,
    height,
    nativeMetrics: metrics,
    nativeWorkspace: nativeWorkspaceColumnsSupportedFor(metrics),
  }).usesSplitView;
}

/** The Settings page a bare `settings` link opens beside the list when there are columns. */
export function settingsLinkPage() {
  return REMEMBERS && workspaceHasColumns()
    ? rememberedSettingsPage(currentWorkspaceSelections())
    : undefined;
}

type RememberedThread = NonNullable<WorkspaceSelections["threads"]>;

function directorySettled() {
  const directory = appAtomRegistry.get(agentDirectoryAtom);
  return AsyncResult.isSuccess(directory) && !directory.waiting;
}

function canRestoreThread(thread: RememberedThread) {
  if (currentWorkspaceSelections().threads !== thread) return false;
  if (workspaceSelectionCheck.thread(thread)) return true;
  if (!environmentRemoved(thread.environmentId)) return false;
  const { threads: _, ...remaining } = selections;
  selections = remaining;
  save();
  return false;
}

// The directory is a network read. Never hold initial navigation for it or replace a later choice.
function restoreFromHome(thread: RememberedThread) {
  const navigation = rootNavigationRef.current;
  const home = navigation?.getRootState();
  if (!navigation || home?.routes[home.index]?.name !== "Home") return;
  const restore = () => {
    if (!directorySettled()) return;
    stop();
    if (
      !canRestoreThread(thread) ||
      rootNavigationRef.current !== navigation ||
      navigation.getRootState() !== home ||
      !workspaceHasColumns()
    )
      return;
    const { environmentId, threadId } = thread;
    startOpeningEnvironmentThread(environmentId as EnvironmentId, threadId as ThreadId);
    navigation.dispatch(
      selectWorkspaceDetail({ name: "Thread", params: { environmentId, threadId } }),
    );
  };
  const stopDirectory = appAtomRegistry.subscribe(agentDirectoryAtom, restore);
  const stopAccount = appAtomRegistry.subscribe(padcodeUserIdAtom, stop);
  const stopNavigation = navigation.addListener("state", () => {
    if (navigation.getRootState() !== home) stop();
  });
  function stop() {
    stopDirectory();
    stopAccount();
    stopNavigation();
  }
  restore();
}

/**
 * Where a cold start without a link opens. A window that starts with columns reopens the last
 * chat beside the list instead of an empty detail column; a compact window opens on the list.
 * It waits for the first layout metrics as long as the workspace itself does.
 */
export async function launchWorkspaceURL(sessionRestored: Promise<void>): Promise<string | null> {
  if (!REMEMBERS) return null;
  const metrics = firstNativeLayoutMetrics(NATIVE_METRICS_TIMEOUT_MS);
  await hydrateWorkspaceSelections();
  await metrics;
  if (!workspaceHasColumns()) return null;
  await sessionRestored;
  const thread = currentWorkspaceSelections().threads;
  if (!thread) return null;
  if (!directorySettled()) {
    whenRootNavigationReady(() => restoreFromHome(thread));
    return null;
  }
  if (!canRestoreThread(thread)) return null;
  startOpeningEnvironmentThread(thread.environmentId as EnvironmentId, thread.threadId as ThreadId);
  // createURL runs encodeURI over its path, which would encode each segment a second time.
  return `${Linking.createURL("/")}threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.threadId)}`;
}

/** Whether the workspace shows its first detail page, directly above its list. */
export function firstWorkspaceDetailOpen(navigation: RootStackNavigation) {
  const state = rootStackState(navigation);
  if (!state) return false;
  const { workspace, overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const list = (name: string | undefined) => name === "Home" || name === "Settings";
  return overlays.length === 0 && !list(workspace.at(-1)?.name) && list(workspace.at(-2)?.name);
}
