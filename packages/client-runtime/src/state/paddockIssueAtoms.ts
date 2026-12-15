import type { Agent } from "@paddockai/client";
import {
  type EnvironmentId,
  type IssueCandidatesInput,
  type IssueDetail,
  type IssueLinkedThreadsResult,
  type IssueListInput,
  type IssueListResult,
  type IssueOperationError,
  type IssueRef,
  type IssueScopeRef,
  ProjectId,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH } from "../agentFiles.ts";
import type { EnvironmentServerConfig } from "../connection/presentation.ts";
import { type FreshIssue, type FreshIssues, freshIssueKey, freshIssueOf } from "../issueList.ts";
import type { GitExec } from "../paddockGit.ts";
import {
  commentOnGitHubIssue,
  createGitHubIssue,
  GITHUB_TRACKER,
  listGitHubIssues,
  reactToGitHubIssue,
  readGitHubIssue,
  readGitHubIssueCandidates,
  readGitHubIssueComments,
  readGitHubIssueTemplates,
  readWorkspaceRepositories,
  repositoriesOfCursors,
  setGitHubIssueState,
  toIssueError,
  updateGitHubIssue,
} from "../paddockIssues.ts";
import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueListTarget,
  type MergedIssueList,
} from "./issues.ts";
import { backgroundRead, type PaddockSandboxActivity, whenSandboxAwake } from "./paddockSandbox.ts";
import {
  type AtomCommand,
  type AtomCommandConcurrency,
  createAtomCommandScheduler,
} from "./runtime.ts";

/** The T3 tracker atoms, read for every environment that is not an agent and every tracker but GitHub. */
export type IssueTrackerAtoms = ReturnType<typeof createIssueEnvironmentAtoms<never, Error>>;

interface AgentIssueEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface PaddockIssueOptions {
  readonly tracker: IssueTrackerAtoms;
  /** The user's agents; an agent's environment id is its agent id. */
  readonly agentsAtom: Atom.Atom<
    AsyncResult.AsyncResult<
      ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly agent: Agent }>,
      Error
    >
  >;
  /** Runs `gh` in the agent's sandbox. */
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  /** Reads run only while the sandbox is awake; commands and a manual refresh are user actions. */
  readonly sandbox: PaddockSandboxActivity;
  /** Whether this device may change the agent's issues. */
  readonly canWrite: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** The T3 servers' configs; a server serves issues when its capabilities say so. */
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentServerConfig>>;
  readonly formatError: (cause: Cause.Cause<unknown>) => string;
}

interface IssueTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

type Query<A, E> = Atom.Atom<AsyncResult.AsyncResult<A, E>>;
type QueryKey = "detail" | "list" | "templates" | "candidates" | "linkedThreads";
type TrackerQuery<K extends QueryKey> = ReturnType<IssueTrackerAtoms[K]>;
type Answer<K extends QueryKey> = TrackerQuery<K> extends Query<infer A, infer _E> ? A : never;
type Routed<K extends QueryKey> = Query<
  Answer<K>,
  (TrackerQuery<K> extends Query<infer _A, infer E> ? E : never) | IssueOperationError
>;

const DETAIL_IDLE_TTL_MS = 30_000;
const LIST_IDLE_TTL_MS = 30_000;
const CANDIDATES_IDLE_TTL_MS = 60_000;
const TEMPLATES_IDLE_TTL_MS = 5 * 60_000;
const REPOSITORIES_IDLE_TTL_MS = 10 * 60_000;
const PUBLIC_HOST = "github.com";

const isGitHub = (ref: { readonly tracker: string }) => ref.tracker === GITHUB_TRACKER;

const issueRef = ({ projectId, tracker, host, scope, key }: IssueRef): IssueRef => ({
  projectId,
  tracker,
  ...(host === undefined ? {} : { host }),
  scope,
  key,
});

const scopeRef = ({ projectId, tracker, host, scope }: IssueScopeRef): IssueScopeRef => ({
  projectId,
  tracker,
  ...(host === undefined ? {} : { host }),
  scope,
});

const sortedLabels = (input: IssueListInput): IssueListInput =>
  input.labels === undefined ? input : { ...input, labels: [...input.labels].sort() };

const scopeKey = (host: string, scope: string) => `${host.toLowerCase()} ${scope.toLowerCase()}`;

function withoutScopes(answer: IssueListResult, dropped: ReadonlySet<string>): IssueListResult {
  if (dropped.size === 0) return answer;
  const scopes = answer.scopes?.filter(
    (scope) => !(isGitHub(scope) && dropped.has(scopeKey(scope.host ?? PUBLIC_HOST, scope.scope))),
  );
  const kept = (scopes ?? []).filter(isGitHub).length;
  return {
    ...answer,
    entries: answer.entries.filter(
      (entry) => !(isGitHub(entry) && dropped.has(scopeKey(entry.host, entry.scope))),
    ),
    errors: answer.errors.filter(
      (error) => !dropped.has(scopeKey(PUBLIC_HOST, error.projectTitle)),
    ),
    nextCursors: Object.fromEntries(
      Object.entries(answer.nextCursors).filter(([key]) => !dropped.has(key.toLowerCase())),
    ),
    ...(scopes === undefined ? {} : { scopes }),
    trackers: answer.trackers.flatMap((tracker) =>
      !isGitHub(tracker) ? [tracker] : kept === 0 ? [] : [{ ...tracker, projectCount: kept }],
    ),
  };
}

/** A GitHub repository two agents share is listed under the first agent only. */
export function dedupeAgentGitHubScopes(
  view: MergedIssueList,
  agents: ReadonlySet<EnvironmentId> | null,
): MergedIssueList {
  if (agents === null) return view;
  const owners = new Map<string, EnvironmentId>();
  for (const [environmentId, answer] of view.answers) {
    if (!agents.has(environmentId)) continue;
    for (const scope of answer.scopes ?? []) {
      if (!isGitHub(scope)) continue;
      const key = scopeKey(scope.host ?? PUBLIC_HOST, scope.scope);
      if (!owners.has(key)) owners.set(key, environmentId);
    }
  }
  let changed = false;
  const answers = view.answers.map(([environmentId, answer]) => {
    if (!agents.has(environmentId)) return [environmentId, answer] as const;
    const dropped = new Set(
      [...owners].flatMap(([key, owner]) =>
        owner !== environmentId &&
        (answer.scopes ?? []).some(
          (scope) => isGitHub(scope) && scopeKey(scope.host ?? PUBLIC_HOST, scope.scope) === key,
        )
          ? [key]
          : [],
      ),
    );
    if (dropped.size > 0) changed = true;
    return [environmentId, withoutScopes(answer, dropped)] as const;
  });
  return changed ? { ...view, answers } : view;
}

/**
 * Issues in the shape of the T3 tracker atoms: an agent's GitHub issues are read and changed with
 * `gh` in its sandbox, everything else goes to the tracker.
 */
export function createPaddockIssueAtoms(options: PaddockIssueOptions) {
  const { tracker, sandbox } = options;

  const agentIssueEnvironmentsAtom = Atom.make((get): ReadonlyArray<AgentIssueEnvironment> => {
    const next = AsyncResult.getOrElse(get(options.agentsAtom), () => []).map(
      ({ environmentId, agent }) => {
        const name = agent.metadata["name"];
        return {
          environmentId,
          label: typeof name === "string" && name.trim().length > 0 ? name.trim() : agent.id,
        };
      },
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<AgentIssueEnvironment>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (environment, index) =>
          environment.environmentId === previous[index]?.environmentId &&
          environment.label === previous[index]?.label,
      )
      ? previous
      : next;
  }).pipe(Atom.withLabel("paddock-issues:agent-environments"));

  const agentEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> | null => {
    if (AsyncResult.isInitial(get(options.agentsAtom))) return null;
    const ids = get(agentIssueEnvironmentsAtom).map((environment) => environment.environmentId);
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId> | null>());
    return previous != null && previous.size === ids.length && ids.every((id) => previous.has(id))
      ? previous
      : new Set(ids);
  }).pipe(Atom.withLabel("paddock-issues:agent-environment-ids"));

  const agentEnvironmentIds = (
    registry: AtomRegistry.AtomRegistry,
  ): Effect.Effect<ReadonlySet<EnvironmentId>> =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* AtomRegistry.mount(registry, options.agentsAtom);
        const agents = yield* AtomRegistry.getResult(registry, options.agentsAtom, {});
        return new Set<EnvironmentId>(agents.map((agent) => agent.environmentId));
      }),
    ).pipe(Effect.orElseSucceed(() => new Set<EnvironmentId>()));

  function issueEffect<A>(
    operation: string,
    environmentId: EnvironmentId,
    evaluate: (exec: GitExec) => Promise<A>,
  ): Effect.Effect<A, IssueOperationError> {
    return Effect.tryPromise({
      try: () => evaluate(options.exec(environmentId)),
      catch: (cause) => toIssueError(operation, cause),
    });
  }

  function issueRead<A>(
    get: Atom.AtomContext,
    operation: string,
    environmentId: EnvironmentId,
    key: string,
    evaluate: (exec: GitExec) => Promise<A>,
  ): Effect.Effect<A, IssueOperationError> {
    return backgroundRead(
      sandbox,
      get,
      environmentId,
      key,
      issueEffect(operation, environmentId, evaluate),
    );
  }

  const issueRevisionAtom = Atom.family((_key: string) =>
    Atom.make(0).pipe(Atom.setIdleTTL(DETAIL_IDLE_TTL_MS)),
  );
  const listRevisionAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.keepAlive),
  );

  const issueRevision = (ref: Pick<IssueRef, "host" | "scope" | "key">) =>
    issueRevisionAtom(
      JSON.stringify([(ref.host ?? PUBLIC_HOST).toLowerCase(), ref.scope.toLowerCase(), ref.key]),
    );

  const bumpLists = (registry: AtomRegistry.AtomRegistry, target: IssueTarget<unknown>) =>
    registry.update(listRevisionAtom(target.environmentId), (value) => value + 1);

  const bumpIssue = (registry: AtomRegistry.AtomRegistry, target: IssueTarget<IssueRef>) =>
    registry.update(issueRevision(target.input), (value) => value + 1);

  const bumpIssueAndLists = (
    registry: AtomRegistry.AtomRegistry,
    target: IssueTarget<IssueRef>,
  ) => {
    bumpIssue(registry, target);
    bumpLists(registry, target);
  };

  const readIssuesAtom = Atom.make<
    ReadonlyMap<string, { readonly environmentId: EnvironmentId; readonly issue: FreshIssue }>
  >(new Map()).pipe(Atom.keepAlive);

  const keepFresh = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    detail: IssueDetail,
  ) => {
    const key = freshIssueKey(detail);
    const read = registry.get(readIssuesAtom);
    const known = read.get(key)?.issue;
    if (known !== undefined && Date.parse(known.updatedAt) >= Date.parse(detail.updatedAt)) return;
    const agents = registry.get(agentEnvironmentIdsAtom);
    registry.set(
      readIssuesAtom,
      new Map([
        ...[...read].filter(([, entry]) => agents?.has(entry.environmentId) === true),
        [key, { environmentId, issue: freshIssueOf(detail) }],
      ]),
    );
  };

  const freshIssuesAtom = Atom.make((get): FreshIssues => {
    const agents = get(agentEnvironmentIdsAtom);
    return new Map(
      [...get(readIssuesAtom)].flatMap(([key, entry]) =>
        agents?.has(entry.environmentId) === true ? [[key, entry.issue] as const] : [],
      ),
    );
  }).pipe(Atom.withLabel("paddock-issues:fresh"));

  const repositoriesFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      issueRead(
        get,
        "listIssues",
        environmentId,
        `paddock-issues:repositories:${environmentId}`,
        (exec) => readWorkspaceRepositories(exec, AGENT_WORKSPACE_PATH),
      ),
    ).pipe(
      Atom.setIdleTTL(REPOSITORIES_IDLE_TTL_MS),
      Atom.withLabel(`paddock-issues:repositories:${environmentId}`),
    ),
  );

  const agentRepositories = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const atom = repositoriesFamily(environmentId);
          yield* AtomRegistry.mount(registry, atom);
          return yield* AtomRegistry.getResult(registry, atom, {});
        }),
      ),
    );

  const listGitHub = (
    exec: GitExec,
    projectTitle: string,
    repositories: ReadonlyArray<string>,
    listing: IssueListInput,
  ) =>
    listGitHubIssues(exec, {
      cwd: AGENT_WORKSPACE_PATH,
      projectId: ProjectId.make(AGENT_WORKSPACE_PATH),
      projectTitle,
      repositories,
      listing,
    });

  const githubDetailFamily = Atom.family((key: string) => {
    const [environmentId, ref] = JSON.parse(key) as [EnvironmentId, IssueRef];
    return Atom.make((get) => {
      get(issueRevision(ref));
      return issueRead(get, "getIssue", environmentId, `paddock-issues:detail:${key}`, (exec) =>
        readGitHubIssue(exec, AGENT_WORKSPACE_PATH, ref),
      ).pipe(
        Effect.tap((detail) => Effect.sync(() => keepFresh(get.registry, environmentId, detail))),
      );
    }).pipe(Atom.setIdleTTL(DETAIL_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:detail:${key}`));
  });

  const githubListFamily = Atom.family((key: string) => {
    const [environmentId, listing] = JSON.parse(key) as [EnvironmentId, IssueListInput];
    return Atom.make((get) => {
      get(listRevisionAtom(environmentId));
      const label =
        get(agentIssueEnvironmentsAtom).find(
          (environment) => environment.environmentId === environmentId,
        )?.label ?? environmentId;
      return get
        .result(repositoriesFamily(environmentId))
        .pipe(
          Effect.flatMap((repositories) =>
            issueRead(get, "listIssues", environmentId, `paddock-issues:list:${key}`, (exec) =>
              listGitHub(exec, label, repositories, listing),
            ),
          ),
        );
    }).pipe(Atom.setIdleTTL(LIST_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:list:${key}`));
  });

  const githubCandidatesFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, IssueCandidatesInput];
    return Atom.make((get) =>
      issueRead(get, "listCandidates", environmentId, `paddock-issues:candidates:${key}`, (exec) =>
        readGitHubIssueCandidates(exec, AGENT_WORKSPACE_PATH, input),
      ),
    ).pipe(
      Atom.setIdleTTL(CANDIDATES_IDLE_TTL_MS),
      Atom.withLabel(`paddock-issues:candidates:${key}`),
    );
  });

  const githubTemplatesFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, IssueScopeRef];
    return Atom.make((get) =>
      issueRead(get, "listTemplates", environmentId, `paddock-issues:templates:${key}`, (exec) =>
        readGitHubIssueTemplates(exec, AGENT_WORKSPACE_PATH, input),
      ),
    ).pipe(
      Atom.setIdleTTL(TEMPLATES_IDLE_TTL_MS),
      Atom.withLabel(`paddock-issues:templates:${key}`),
    );
  });

  const noLinkedThreads = Atom.make(
    AsyncResult.success<IssueLinkedThreadsResult>({ threads: [] }),
  ).pipe(Atom.withLabel("paddock-issues:linked-threads:none"));

  const trackerAtomOf = new WeakMap<Atom.Atom<unknown>, Atom.Atom<unknown>>();

  function routedQuery<K extends QueryKey, I>(
    label: string,
    route: {
      readonly isGitHub: (input: I) => boolean;
      readonly github: (target: IssueTarget<I>) => Query<Answer<K>, IssueOperationError>;
      readonly tracker: (target: IssueTarget<I>, mountScope?: string) => Routed<K>;
    },
  ): (target: IssueTarget<I>, mountScope?: string) => Routed<K> {
    const family = Atom.family((key: string) => {
      const [target, mountScope] = JSON.parse(key) as [IssueTarget<I>, string | null];
      let inner: Routed<K> | undefined;
      let viaGitHub = false;
      const routed: Routed<K> = Atom.readable(
        (get) => {
          const agents = get(agentEnvironmentIdsAtom);
          if (agents === null) return AsyncResult.initial(true);
          viaGitHub = route.isGitHub(target.input) && agents.has(target.environmentId);
          if (viaGitHub) {
            inner = route.github(target);
            trackerAtomOf.delete(routed);
          } else {
            inner = route.tracker(target, mountScope ?? undefined);
            trackerAtomOf.set(routed, inner);
          }
          return get(inner);
        },
        (refresh) => {
          if (inner === undefined) return;
          if (viaGitHub) sandbox.userAction(target.environmentId);
          refresh(inner);
        },
      ).pipe(Atom.withLabel(`paddock-issues:${label}:${key}`));
      return routed;
    });
    return (target, mountScope) =>
      family(
        JSON.stringify([
          { environmentId: target.environmentId, input: target.input },
          mountScope ?? null,
        ]),
      );
  }

  const scheduler = createAtomCommandScheduler();
  const agentCanWrite = Atom.family(options.canWrite);

  function routedCommand<I, A, E>(
    command: AtomCommand<IssueTarget<I>, A, E> & {
      readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
    },
    route: {
      readonly operation: string;
      readonly isGitHub: (input: I) => boolean;
      readonly access: "user" | "background";
      readonly concurrency: AtomCommandConcurrency<IssueTarget<I>>;
      readonly execute: (
        exec: GitExec,
        input: I,
        environmentId: EnvironmentId,
        registry: AtomRegistry.AtomRegistry,
      ) => Promise<A>;
      readonly onSettled?: (registry: AtomRegistry.AtomRegistry, target: IssueTarget<I>) => void;
    },
  ) {
    return {
      label: command.label,
      run: (
        registry: AtomRegistry.AtomRegistry,
        target: IssueTarget<I>,
      ): Effect.Effect<A, E | IssueOperationError> =>
        agentEnvironmentIds(registry).pipe(
          Effect.flatMap((agents): Effect.Effect<A, E | IssueOperationError> =>
            route.isGitHub(target.input) && agents.has(target.environmentId)
              ? (route.access === "user"
                  ? Effect.sync(() => sandbox.userAction(target.environmentId))
                  : whenSandboxAwake(sandbox, target.environmentId)
                ).pipe(
                  Effect.andThen(
                    scheduler.schedule(
                      registry,
                      route.concurrency,
                      target,
                      issueEffect(route.operation, target.environmentId, (exec) =>
                        route.execute(exec, target.input, target.environmentId, registry),
                      ).pipe(
                        Effect.ensuring(Effect.sync(() => route.onSettled?.(registry, target))),
                      ),
                    ),
                  ),
                )
              : command.run(registry, target),
          ),
        ),
      permissionAtom: Atom.family((environmentId: EnvironmentId | null) =>
        Atom.make(
          (get) =>
            (environmentId !== null && get(agentCanWrite(environmentId))) ||
            get(command.permissionAtom(environmentId)),
        ),
      ),
    } satisfies AtomCommand<IssueTarget<I>, A, E | IssueOperationError> & {
      readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
    };
  }

  const listPageRoute = {
    operation: "listIssues",
    isGitHub: () => true,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }: IssueTarget<IssueListInput>) =>
        JSON.stringify([environmentId, input]),
    },
    execute: async (
      exec: GitExec,
      listing: IssueListInput,
      environmentId: EnvironmentId,
      registry: AtomRegistry.AtomRegistry,
    ) =>
      listGitHub(
        exec,
        environmentId,
        listing.cursors === undefined
          ? await agentRepositories(registry, environmentId)
          : repositoriesOfCursors(listing.cursors),
        listing,
      ),
  } as const;

  const serialPerEnvironment = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
  } as const;

  const issueEnvironment = {
    linkedThreads: routedQuery<"linkedThreads", ThreadIssueKey>("linked-threads", {
      isGitHub,
      github: () => noLinkedThreads,
      tracker: (target) => tracker.linkedThreads(target),
    }),
    list: routedQuery<"list", IssueListInput>("list", {
      isGitHub: () => true,
      github: ({ environmentId, input }) =>
        githubListFamily(JSON.stringify([environmentId, sortedLabels(input)])),
      tracker: (target) => tracker.list(target),
    }),
    refreshList(
      registry: AtomRegistry.AtomRegistry,
      target: IssueListTarget,
      mode: "manual" | "background",
    ) {
      if (registry.get(agentEnvironmentIdsAtom)?.has(target.environmentId) !== true) {
        tracker.refreshList(registry, target, mode);
      } else if (mode === "manual") {
        sandbox.userAction(target.environmentId);
        registry.refresh(repositoriesFamily(target.environmentId));
      }
    },
    listPage: routedCommand(tracker.listPage, { ...listPageRoute, access: "user" }),
    rereadPage: routedCommand(tracker.listPage, { ...listPageRoute, access: "background" }),
    detail: routedQuery<"detail", IssueRef>("detail", {
      isGitHub,
      github: ({ environmentId, input }) =>
        githubDetailFamily(JSON.stringify([environmentId, issueRef(input)])),
      tracker: (target, mountScope) => tracker.detail(target, mountScope),
    }),
    oweDetailRefresh: (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) => {
      const trackerAtom = trackerAtomOf.get(atom);
      if (trackerAtom !== undefined) tracker.oweDetailRefresh(registry, trackerAtom);
    },
    comments: routedCommand(tracker.comments, {
      operation: "getComments",
      isGitHub,
      access: "user",
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.projectId, input.scope, input.key, input.cursor]),
      },
      execute: (exec, input) => readGitHubIssueComments(exec, AGENT_WORKSPACE_PATH, input),
    }),
    templates: routedQuery<"templates", IssueScopeRef>("templates", {
      isGitHub,
      github: ({ environmentId, input }) =>
        githubTemplatesFamily(JSON.stringify([environmentId, scopeRef(input)])),
      tracker: (target) => tracker.templates(target),
    }),
    candidates: routedQuery<"candidates", IssueCandidatesInput>("candidates", {
      isGitHub,
      github: ({ environmentId, input }) =>
        githubCandidatesFamily(
          JSON.stringify([
            environmentId,
            { ...scopeRef(input), ...(input.query === undefined ? {} : { query: input.query }) },
          ]),
        ),
      tracker: (target) => tracker.candidates(target),
    }),
    create: routedCommand(tracker.create, {
      operation: "create",
      isGitHub,
      access: "user",
      concurrency: serialPerEnvironment,
      execute: (exec, input) => createGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpLists,
    }),
    comment: routedCommand(tracker.comment, {
      operation: "comment",
      isGitHub,
      access: "user",
      concurrency: serialPerEnvironment,
      execute: (exec, input) => commentOnGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpIssueAndLists,
    }),
    update: routedCommand(tracker.update, {
      operation: "update",
      isGitHub,
      access: "user",
      concurrency: serialPerEnvironment,
      execute: (exec, input) => updateGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpIssueAndLists,
    }),
    setState: routedCommand(tracker.setState, {
      operation: "setState",
      isGitHub,
      access: "user",
      concurrency: serialPerEnvironment,
      execute: (exec, input) => setGitHubIssueState(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpIssueAndLists,
    }),
    react: routedCommand(tracker.react, {
      operation: "setReaction",
      isGitHub,
      access: "user",
      concurrency: serialPerEnvironment,
      execute: (exec, input) => reactToGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpIssue,
    }),
  };

  const servedTrackersAtom = Atom.make((get): ReadonlyMap<EnvironmentId, "every" | "github"> => {
    const next = new Map<EnvironmentId, "every" | "github">();
    for (const environmentId of get(agentEnvironmentIdsAtom) ?? [])
      next.set(environmentId, "github");
    for (const [environmentId, config] of get(options.serverConfigsAtom)) {
      if (config.environment.capabilities.issues === true) next.set(environmentId, "every");
    }
    const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, "every" | "github">>());
    return previous !== null &&
      previous.size === next.size &&
      [...next].every(([environmentId, served]) => previous.get(environmentId) === served)
      ? previous
      : next;
  }).pipe(Atom.withLabel("paddock-issues:served-trackers"));

  const servesIssuesAtom = Atom.map(
    servedTrackersAtom,
    (served) => (environmentId: EnvironmentId, tracker?: string) => {
      const trackers = served.get(environmentId);
      return (
        trackers === "every" ||
        (trackers === "github" && (tracker === undefined || tracker === GITHUB_TRACKER))
      );
    },
  ).pipe(Atom.withLabel("paddock-issues:serves-issues"));

  const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, options.formatError);
  const dedupedIssueLists = Atom.family((merged: Atom.Atom<MergedIssueList>) =>
    Atom.make((get) => dedupeAgentGitHubScopes(get(merged), get(agentEnvironmentIdsAtom))),
  );

  return {
    agentIssueEnvironmentsAtom,
    agentEnvironmentIdsAtom,
    servesIssuesAtom,
    issuesAvailableAtom: Atom.map(servedTrackersAtom, (served) => served.size > 0),
    freshIssuesAtom,
    issueEnvironment,
    issueLists: {
      ...mergedIssueLists,
      atom: (targets: ReadonlyArray<IssueListTarget>) =>
        dedupedIssueLists(mergedIssueLists.atom(targets)),
    },
    issueCandidates: createMergedIssueCandidatesAtoms(
      issueEnvironment.candidates,
      options.formatError,
    ),
  };
}
