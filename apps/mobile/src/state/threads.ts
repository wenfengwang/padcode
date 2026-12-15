import { createPaddockThreadFacts } from "@t3tools/client-runtime/agents/thread-facts";
import type { Thread } from "@paddockai/client";
import { paddockTurnSubagents } from "@t3tools/client-runtime/paddock-child-threads";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ThreadTurnSubagents } from "@t3tools/client-runtime/state/thread-subagents";
import { parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "./pending-thread-creation";
import { agentConnectionPhaseAtom, agentListAtom } from "./agents";
import { agentShellSnapshotAtom } from "./paddockSessions";
import { environmentShell } from "./shell";
import { threadOutboxManager } from "./thread-outbox";
import { userHiddenThreadTagsAtom } from "./userSettings";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.statusAtom,
  environmentShell.commandHistoryAtom,
);
export const paddockThreadFacts = createPaddockThreadFacts({
  directory: { agentListAtom },
  label: "mobile-paddock-thread-facts",
});

export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime, {
  agentThreadStateAtom: paddockThreadFacts.stateAtom,
});
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const threadTurnSubagentsAtom = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: {
    readonly threads: ReadonlyMap<string, Thread>;
    readonly projection: Pick<ThreadStructure, "runs" | "subagents">;
    readonly value: ThreadTurnSubagents | null;
  } | null = null;
  return Atom.make((get) => {
    if (!get(agentListAtom).entries.has(ref.environmentId)) {
      return get(environmentThreadDetails.turnSubagentsAtom(ref));
    }
    const facts = get(paddockThreadFacts.factsAtom(key));
    const projection = get(environmentThreadDetails.quietThreadAtom(ref))?.projection ?? null;
    if (facts === null || projection === null) return null;
    const { threads } = facts;
    if (
      previous?.threads !== threads ||
      previous.projection.runs !== projection.runs ||
      previous.projection.subagents !== projection.subagents
    ) {
      previous = {
        threads,
        projection,
        value: paddockTurnSubagents(
          ref.threadId,
          facts.shell.providerInstanceId,
          threads.values(),
          projection,
        ),
      };
    }
    return previous.value;
  }).pipe(Atom.withLabel(`mobile-thread-turn-subagents:${key}`));
});
export const hiddenThreadTagsAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make((get) => get(userHiddenThreadTagsAtom)),
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: agentListAtom,
  connectionPhaseAtom: agentConnectionPhaseAtom,
  snapshotAtom: agentShellSnapshotAtom,
  hiddenThreadTagsAtom,
});
/** The threads that lists arrange. */
export const steadyNavigationThreadShellsAtom = environmentThreadShells.navigationThreadShellsAtom;
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

// Long enough for the opened screen to subscribe; its subscription keeps the thread after this.
const OPENING_THREAD_HOLD_MS = 3_000;

/**
 * Starts loading a thread being opened before its screen renders and subscribes, which
 * otherwise waits for navigation to commit.
 */
export function startOpeningEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  // A thread whose creation is still queued would load as not found and stay deleted;
  // the opened screen loads it once creation is delivered.
  const { detailRef } = selectThreadCreationDetail({
    threadRef: { environmentId, threadId },
    threadKey: scopedThreadKey(environmentId, threadId),
    queuedMessagesByThreadKey: appAtomRegistry.get(
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
    ),
    outcomes: appAtomRegistry.get(pendingThreadCreationOutcomesAtom),
  });
  if (detailRef === null) return;
  const release = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  setTimeout(release, OPENING_THREAD_HOLD_MS);
}

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("mobile-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(
    result,
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
  return state;
}
