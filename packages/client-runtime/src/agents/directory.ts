import type { Agent } from "@paddockai/client";
import type { ListedAgentGrants } from "@t3tools/padcode-api/contract/agents";
import { EnvironmentId } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import * as Schedule from "effect/Schedule";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentListState } from "../state/connections.ts";
import type { AgentSandboxStatus, PaddockSandboxActivity } from "../state/paddockSandbox.ts";
import { agentConnectionPhase } from "./sandboxStatus.ts";

/** An agent as `GET /paddock/agents` lists it: the Paddock agent with its token's grants. */
export type ListedAgent = Agent & ListedAgentGrants;

/**
 * A Paddock agent in the slot of a T3 environment: `environmentId` is the agent id. Its sandbox
 * state is not here: `agentSandboxStatusAtom` is the one status.
 */
export interface AgentEntry {
  readonly environmentId: EnvironmentId;
  readonly agent: Omit<ListedAgent, "sandbox">;
  /** metadata.name, else the id. */
  readonly displayName: string;
  /** metadata.machineName, else the display name. */
  readonly machineLabel: string;
}

const RETRY = Duration.seconds(5);
/** A failing read backs off to the tracker's pace: every agent is read at most once a minute. */
const RETRY_MAX = Duration.minutes(1);

const retryDelay = (failures: number) =>
  Duration.min(Duration.times(RETRY, 2 ** Math.min(failures, 4)), RETRY_MAX);

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function agentDisplayName(agent: Pick<Agent, "id" | "metadata">): string {
  return trimmedText(agent.metadata.name) || agent.id;
}

export function agentMachineLabel(agent: Pick<Agent, "id" | "metadata">): string {
  return trimmedText(agent.metadata.machineName) || agentDisplayName(agent);
}

const withoutSandbox = (agents: ReadonlyArray<ListedAgent>) =>
  agents.map(({ sandbox: _sandbox, ...agent }) => agent);

function sameEntry(left: AgentEntry, right: AgentEntry): boolean {
  return (
    left.agent === right.agent &&
    left.displayName === right.displayName &&
    left.machineLabel === right.machineLabel
  );
}

/**
 * The one directory of the signed-in user's agents (`GET /paddock/agents`), read per user. A first
 * read that fails is a failure, not an empty list, and is read again after a pause; once read, the
 * list stays while a refresh retries until it answers. `refresh` reads it again at once. A list the
 * sandbox tracker reads on its own replaces it when more than sandbox states differ.
 */
export function createAgentDirectory<E>(input: {
  readonly toError: (cause: unknown) => E;
  readonly sandbox: Pick<
    PaddockSandboxActivity<ListedAgent>,
    "listing" | "onListing" | "status" | "watchStatus" | "subscribe"
  >;
  /** The signed-in user: undefined while sign-in is unknown, null when signed out. Absent: signed in. */
  readonly userIdAtom?: Atom.Atom<string | null | undefined>;
  readonly label: string;
}) {
  const agentsAtom = Atom.family((userId: string) => {
    let failures = 0;
    return Atom.make((get) => {
      get.addFinalizer(
        input.sandbox.onListing((agents) => {
          const listed = Option.flatMap(
            get.self<AsyncResult.AsyncResult<ReadonlyArray<ListedAgent>, E>>(),
            AsyncResult.value,
          );
          if (
            Option.isNone(listed) ||
            !Equal.equals(withoutSandbox(listed.value), withoutSandbox(agents))
          ) {
            get.setSelf(AsyncResult.success(agents));
          }
        }),
      );
      // The tracker makes the request, so it counts as its read of every agent's state.
      const read = Effect.tryPromise({
        try: () => input.sandbox.listing(),
        catch: input.toError,
      }).pipe(
        Effect.tap(() => Effect.sync(() => (failures = 0))),
        Effect.tapError(() => Effect.sync(() => (failures += 1))),
      );
      if (
        Option.exists(
          get.self<AsyncResult.AsyncResult<ReadonlyArray<ListedAgent>, E>>(),
          AsyncResult.isSuccess,
        )
      ) {
        return read.pipe(
          Effect.retry(
            Schedule.spaced(RETRY).pipe(
              Schedule.modifyDelay(() => Effect.succeed(retryDelay(failures - 1))),
            ),
          ),
        );
      }
      return read.pipe(
        Effect.tapError(() =>
          Effect.sleep(retryDelay(failures - 1)).pipe(
            Effect.andThen(Effect.sync(() => get.refreshSelf())),
            Effect.forkScoped,
          ),
        ),
      );
    }).pipe(Atom.withLabel(`${input.label}:agents:${userId}`));
  });
  const unknownUser = AsyncResult.initial<ReadonlyArray<ListedAgent>, E>();
  const signedOut = AsyncResult.success<ReadonlyArray<ListedAgent>, E>([]);

  const agentDirectoryAtom = Atom.make(
    (get): AsyncResult.AsyncResult<ReadonlyArray<AgentEntry>, E> => {
      const userId = input.userIdAtom === undefined ? "" : get(input.userIdAtom);
      const agents =
        userId === undefined ? unknownUser : userId === null ? signedOut : get(agentsAtom(userId));
      const previous = Option.getOrNull(
        get.self<AsyncResult.AsyncResult<ReadonlyArray<AgentEntry>, E>>(),
      );
      const known = new Map(
        Option.getOrElse(
          previous === null ? Option.none() : AsyncResult.value(previous),
          () => [],
        ).map((entry) => [entry.environmentId, entry] as const),
      );
      const next = AsyncResult.map(agents, (agents) => {
        const entries = agents.map(({ sandbox: _sandbox, ...agent }): AgentEntry => {
          const environmentId = EnvironmentId.make(agent.id);
          const entry: AgentEntry = {
            environmentId,
            agent,
            displayName: agentDisplayName(agent),
            machineLabel: agentMachineLabel(agent),
          };
          const prior = known.get(environmentId);
          return prior !== undefined && sameEntry(prior, entry) ? prior : entry;
        });
        const priorEntries =
          previous === null ? null : Option.getOrNull(AsyncResult.value(previous));
        return priorEntries !== null &&
          priorEntries.length === entries.length &&
          entries.every((entry, index) => entry === priorEntries[index])
          ? priorEntries
          : entries;
      });
      return previous !== null &&
        previous._tag === next._tag &&
        previous.waiting === next.waiting &&
        AsyncResult.isSuccess(previous) &&
        AsyncResult.isSuccess(next) &&
        previous.value === next.value
        ? previous
        : next;
    },
  ).pipe(Atom.withLabel(`${input.label}:directory`));

  const agentEntryAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AgentEntry | null => {
      const directory = get(agentDirectoryAtom);
      if (!AsyncResult.isSuccess(directory)) return null;
      return directory.value.find((entry) => entry.environmentId === environmentId) ?? null;
    }).pipe(Atom.withLabel(`${input.label}:entry:${environmentId}`)),
  );

  /** The agents as an environment list: ready once the list has been read. */
  const agentListAtom = Atom.make((get): EnvironmentListState => {
    const directory = get(agentDirectoryAtom);
    const ids = AsyncResult.isSuccess(directory)
      ? directory.value.map((entry) => entry.environmentId)
      : [];
    const previous = Option.getOrNull(get.self<EnvironmentListState>());
    const isReady = AsyncResult.isSuccess(directory);
    if (
      previous !== null &&
      previous.isReady === isReady &&
      previous.entries.size === ids.length &&
      ids.every((id) => previous.entries.has(id))
    ) {
      return previous;
    }
    return { isReady, entries: new Map(ids.map((id) => [id, { enabled: true }])) };
  }).pipe(Atom.withLabel(`${input.label}:list`));

  const agentEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const entries = get(agentListAtom).entries;
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null &&
      previous.size === entries.size &&
      [...entries.keys()].every((id) => previous.has(id))
      ? previous
      : new Set(entries.keys());
  }).pipe(Atom.withLabel(`${input.label}:ids`));

  /** Whether the environment is a listed agent; false for null and until the list has been read. */
  const isAgentAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make(
      (get) => environmentId !== null && get(agentListAtom).entries.has(environmentId),
    ).pipe(Atom.withLabel(`${input.label}:is-agent:${environmentId}`)),
  );

  const sandboxChangesAtom = Atom.make((get) => {
    let changes = 0;
    get.addFinalizer(input.sandbox.subscribe(() => get.setSelf((changes += 1))));
    return changes;
  }).pipe(Atom.withLabel(`${input.label}:sandbox-changes`));

  const sandboxWatchAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): void => {
      get.addFinalizer(input.sandbox.watchStatus(environmentId));
    }).pipe(Atom.withLabel(`${input.label}:sandbox-watch:${environmentId}`)),
  );

  const sandboxStatusAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentSandboxStatus | null => {
      if (environmentId === null || !get(agentListAtom).entries.has(environmentId)) return null;
      get(sandboxChangesAtom);
      return input.sandbox.status(environmentId);
    }).pipe(Atom.withLabel(`${input.label}:sandbox-status:${environmentId}`)),
  );

  /**
   * A listed agent's sandbox status for a view that shows it, which keeps every state fresh while
   * it is mounted; null for anything else.
   */
  const agentSandboxStatusAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentSandboxStatus | null => {
      if (environmentId !== null) get(sandboxWatchAtom(environmentId));
      return get(sandboxStatusAtom(environmentId));
    }).pipe(Atom.withLabel(`${input.label}:shown-sandbox-status:${environmentId}`)),
  );

  /** The T3 phase of a listed agent: it reads the status without keeping it fresh. */
  const agentConnectionPhaseAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): EnvironmentConnectionPhase | undefined => {
      const status = get(sandboxStatusAtom(environmentId));
      return status === null ? undefined : agentConnectionPhase(status);
    }).pipe(Atom.withLabel(`${input.label}:connection:${environmentId}`)),
  );

  const refreshAgentDirectory = (registry: AtomRegistry.AtomRegistry): void => {
    const userId = input.userIdAtom === undefined ? "" : registry.get(input.userIdAtom);
    if (typeof userId === "string") registry.refresh(agentsAtom(userId));
  };

  return {
    agentDirectoryAtom,
    agentEntryAtom,
    agentListAtom,
    agentEnvironmentIdsAtom,
    isAgentAtom,
    agentSandboxStatusAtom,
    agentConnectionPhaseAtom,
    refreshAgentDirectory,
  };
}

export type AgentDirectory<E = unknown> = ReturnType<typeof createAgentDirectory<E>>;
