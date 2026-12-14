import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@t3tools/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import type { GitExec } from "@t3tools/client-runtime/paddock-git";
import {
  type PaddockIssueLink,
  paddockIssueLinkedThreads,
  sessionMetadataPatch,
} from "@t3tools/client-runtime/paddock-sessions";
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
} from "@t3tools/client-runtime/paddock-issues";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  type AtomCommandConcurrency,
  selectEnvironmentQueryData,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type IssueCandidatesInput,
  type IssueLinkedThreadsResult,
  type IssueListInput,
  type IssueListResult,
  type IssueOperationError,
  type IssueRef,
  type IssueScopeRef,
  type IssueState,
  ProjectId,
  type ThreadId,
  type ThreadIssueKey,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
import { useIssuesSupported } from "./environments";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom, agentShellSnapshotAtom } from "./paddockSessions";
import { agentGitExec } from "./vcs";
import { sandboxActivity } from "./sandboxActivity";

export type { IssueListTarget };

interface IssueTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

type Query<A, E> = Atom.Atom<AsyncResult.AsyncResult<A, E>>;
type QueryValue<T> = T extends Query<infer A, infer _E> ? A : never;
type QueryError<T> = T extends Query<infer _A, infer E> ? E : never;
type TrackerKey = "detail" | "list" | "templates" | "candidates" | "linkedThreads";

type TrackerQuery<K extends TrackerKey> = ReturnType<(typeof trackerIssues)[K]>;
type Routed<K extends TrackerKey> = Query<
  QueryValue<TrackerQuery<K>>,
  QueryError<TrackerQuery<K>> | IssueOperationError
>;

const trackerIssues = createIssueEnvironmentAtoms(connectionAtomRuntime);

const DETAIL_IDLE_TTL_MS = 30_000;
const LIST_IDLE_TTL_MS = 30_000;
const CANDIDATES_IDLE_TTL_MS = 60_000;
const TEMPLATES_IDLE_TTL_MS = 5 * 60_000;
const REPOSITORIES_IDLE_TTL_MS = 10 * 60_000;
const PUBLIC_HOST = "github.com";

const isGitHub = (ref: { readonly tracker: string }) => ref.tracker === GITHUB_TRACKER;

const agentIssueEnvironmentsAtom = Atom.make((get) =>
  AsyncResult.getOrElse(get(agentEnvironmentsAtom), () => []).map(({ environmentId, agent }) => {
    const name = agent.metadata["name"];
    return {
      environmentId,
      label: typeof name === "string" && name.trim().length > 0 ? name.trim() : agent.id,
    };
  }),
).pipe(Atom.withLabel("paddock-issues:agent-environments"));

export const agentEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> | null =>
  AsyncResult.isInitial(get(agentEnvironmentsAtom))
    ? null
    : new Set(get(agentIssueEnvironmentsAtom).map((environment) => environment.environmentId)),
).pipe(Atom.withLabel("paddock-issues:agent-environment-ids"));

const agentEnvironmentIds = (
  registry: AtomRegistry.AtomRegistry,
): Effect.Effect<ReadonlySet<EnvironmentId>> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(registry, agentEnvironmentsAtom);
      const agents = yield* AtomRegistry.getResult(registry, agentEnvironmentsAtom, {});
      return new Set<EnvironmentId>(agents.map((agent) => agent.environmentId));
    }),
  ).pipe(Effect.orElseSucceed(() => new Set<EnvironmentId>()));

function issueEffect<A>(
  operation: string,
  environmentId: EnvironmentId,
  evaluate: (exec: GitExec) => Promise<A>,
): Effect.Effect<A, IssueOperationError> {
  return Effect.tryPromise({
    try: () => evaluate(agentGitExec(environmentId)),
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
    sandboxActivity,
    get,
    environmentId,
    key,
    issueEffect(operation, environmentId, evaluate),
  );
}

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

const issueRevisionAtom = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.setIdleTTL(DETAIL_IDLE_TTL_MS)),
);
const listRevisionAtom = Atom.make(0).pipe(Atom.keepAlive);

const issueRevision = (ref: Pick<IssueRef, "host" | "scope" | "key">) =>
  issueRevisionAtom(
    JSON.stringify([(ref.host ?? PUBLIC_HOST).toLowerCase(), ref.scope.toLowerCase(), ref.key]),
  );

const bumpIssue = (registry: AtomRegistry.AtomRegistry, target: IssueTarget<IssueRef>) =>
  registry.update(issueRevision(target.input), (value) => value + 1);

const bumpLists = (registry: AtomRegistry.AtomRegistry) =>
  registry.update(listRevisionAtom, (value) => value + 1);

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
    );
  }).pipe(Atom.setIdleTTL(DETAIL_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:detail:${key}`));
});

const githubListFamily = Atom.family((key: string) => {
  const [environmentId, listing] = JSON.parse(key) as [EnvironmentId, IssueListInput];
  return Atom.make((get) => {
    get(listRevisionAtom);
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
  ).pipe(Atom.setIdleTTL(TEMPLATES_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:templates:${key}`));
});

const githubLinkedThreadsFamily = Atom.family((key: string) => {
  const [environmentId, issue] = JSON.parse(key) as [EnvironmentId, ThreadIssueKey];
  return Atom.make(
    (get): AsyncResult.AsyncResult<IssueLinkedThreadsResult, IssueOperationError> => {
      const snapshot = get(agentShellSnapshotAtom(environmentId));
      return snapshot === null
        ? AsyncResult.initial(true)
        : AsyncResult.success({
            threads: paddockIssueLinkedThreads(
              [...snapshot.threads, ...snapshot.archivedThreads],
              issue,
            ),
          });
    },
  ).pipe(Atom.withLabel(`paddock-issues:linked-threads:${key}`));
});

const trackerAtomOf = new WeakMap<Atom.Atom<unknown>, Atom.Atom<unknown>>();

function routedQuery<K extends TrackerKey, I>(
  label: string,
  options: {
    readonly isGitHub: (input: I) => boolean;
    readonly github: (
      target: IssueTarget<I>,
    ) => Query<QueryValue<TrackerQuery<K>>, IssueOperationError>;
    readonly tracker: (target: IssueTarget<I>, mountScope?: string) => Routed<K>;
  },
): (target: IssueTarget<I>, mountScope?: string) => Routed<K> {
  type A = QueryValue<TrackerQuery<K>>;
  type E = QueryError<TrackerQuery<K>> | IssueOperationError;
  const family = Atom.family((key: string) => {
    const [target, mountScope] = JSON.parse(key) as [IssueTarget<I>, string | null];
    let inner: Query<A, E> | undefined;
    const routed: Query<A, E> = Atom.readable(
      (get) => {
        const agents = get(agentEnvironmentIdsAtom);
        if (agents === null) return AsyncResult.initial<A, E>(true);
        if (options.isGitHub(target.input) && agents.has(target.environmentId)) {
          inner = options.github(target);
          trackerAtomOf.delete(routed);
        } else {
          inner = options.tracker(target, mountScope ?? undefined);
          trackerAtomOf.set(routed, inner);
        }
        return get(inner);
      },
      (refresh) => {
        if (inner !== undefined) refresh(inner);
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

const detail = routedQuery<"detail", IssueRef>("detail", {
  isGitHub,
  github: ({ environmentId, input }) =>
    githubDetailFamily(JSON.stringify([environmentId, issueRef(input)])),
  tracker: (target, mountScope) => trackerIssues.detail(target, mountScope),
});

const sortedLabels = (input: IssueListInput): IssueListInput =>
  input.labels === undefined ? input : { ...input, labels: [...input.labels].sort() };

const list = routedQuery<"list", IssueListInput>("list", {
  isGitHub: () => true,
  github: ({ environmentId, input }) =>
    githubListFamily(JSON.stringify([environmentId, sortedLabels(input)])),
  tracker: (target) => trackerIssues.list(target),
});

const templates = routedQuery<"templates", IssueScopeRef>("templates", {
  isGitHub,
  github: ({ environmentId, input }) =>
    githubTemplatesFamily(JSON.stringify([environmentId, scopeRef(input)])),
  tracker: (target) => trackerIssues.templates(target),
});

const candidates = routedQuery<"candidates", IssueCandidatesInput>("candidates", {
  isGitHub,
  github: ({ environmentId, input }) =>
    githubCandidatesFamily(
      JSON.stringify([
        environmentId,
        { ...scopeRef(input), ...(input.query === undefined ? {} : { query: input.query }) },
      ]),
    ),
  tracker: (target) => trackerIssues.candidates(target),
});

const linkedThreads = routedQuery<"linkedThreads", ThreadIssueKey>("linked-threads", {
  isGitHub,
  github: ({ environmentId, input }) =>
    githubLinkedThreadsFamily(
      JSON.stringify([
        environmentId,
        { tracker: input.tracker, host: input.host, scope: input.scope, key: input.key },
      ]),
    ),
  tracker: (target) => trackerIssues.linkedThreads(target),
});

const scheduler = createAtomCommandScheduler();

function routedCommand<I, A, E>(
  tracker: AtomCommand<IssueTarget<I>, A, E>,
  options: {
    readonly operation: string;
    readonly isGitHub: (input: I) => boolean;
    readonly concurrency: AtomCommandConcurrency<IssueTarget<I>>;
    readonly execute: (
      exec: GitExec,
      input: I,
      environmentId: EnvironmentId,
      registry: AtomRegistry.AtomRegistry,
    ) => Promise<A>;
    readonly onSettled?: (registry: AtomRegistry.AtomRegistry, target: IssueTarget<I>) => void;
  },
): AtomCommand<IssueTarget<I>, A, E | IssueOperationError> {
  return {
    label: tracker.label,
    run: (registry, target) =>
      agentEnvironmentIds(registry).pipe(
        Effect.flatMap((agents): Effect.Effect<A, E | IssueOperationError> =>
          options.isGitHub(target.input) && agents.has(target.environmentId)
            ? Effect.sync(() => sandboxActivity.userAction(target.environmentId)).pipe(
                Effect.andThen(
                  scheduler.schedule(
                    registry,
                    options.concurrency,
                    target,
                    issueEffect(options.operation, target.environmentId, (exec) =>
                      options.execute(exec, target.input, target.environmentId, registry),
                    ).pipe(
                      Effect.ensuring(Effect.sync(() => options.onSettled?.(registry, target))),
                    ),
                  ),
                ),
              )
            : tracker.run(registry, target),
        ),
      ),
  };
}

const serialPerEnvironment = {
  mode: "serial",
  key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
} as const;

const commentPermissionFamily = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      (environmentId !== null && get(agentEnvironmentIdsAtom)?.has(environmentId) === true) ||
      get(trackerIssues.comment.permissionAtom(environmentId)),
  ),
);

function agentRepositories(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const atom = repositoriesFamily(environmentId);
        yield* AtomRegistry.mount(registry, atom);
        return yield* AtomRegistry.getResult(registry, atom, {});
      }),
    ),
  );
}

export const issueEnvironment = {
  linkedThreads,
  list,
  refreshList(
    registry: AtomRegistry.AtomRegistry,
    target: IssueListTarget,
    mode: "manual" | "background",
  ) {
    if (registry.get(agentEnvironmentIdsAtom)?.has(target.environmentId) !== true) {
      trackerIssues.refreshList(registry, target, mode);
    } else if (mode === "manual") {
      sandboxActivity.userAction(target.environmentId);
      registry.refresh(repositoriesFamily(target.environmentId));
    }
  },
  listPage: routedCommand(trackerIssues.listPage, {
    operation: "listIssues",
    isGitHub: () => true,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
    },
    execute: async (exec, listing, environmentId, registry) =>
      listGitHub(
        exec,
        environmentId,
        listing.cursors === undefined
          ? await agentRepositories(registry, environmentId)
          : repositoriesOfCursors(listing.cursors),
        listing,
      ),
  }),
  detail,
  oweDetailRefresh: (registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<unknown>) => {
    const tracker = trackerAtomOf.get(atom);
    if (tracker !== undefined) trackerIssues.oweDetailRefresh(registry, tracker);
  },
  comments: routedCommand(trackerIssues.comments, {
    operation: "getComments",
    isGitHub,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.projectId, input.scope, input.key, input.cursor]),
    },
    execute: (exec, input) => readGitHubIssueComments(exec, AGENT_WORKSPACE_PATH, input),
  }),
  templates,
  candidates,
  create: routedCommand(trackerIssues.create, {
    operation: "create",
    isGitHub,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => createGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSettled: bumpLists,
  }),
  comment: {
    ...routedCommand(trackerIssues.comment, {
      operation: "comment",
      isGitHub,
      concurrency: serialPerEnvironment,
      execute: (exec, input) => commentOnGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSettled: bumpIssue,
    }),
    permissionAtom: commentPermissionFamily,
  },
  update: routedCommand(trackerIssues.update, {
    operation: "update",
    isGitHub,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => updateGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSettled: bumpIssue,
  }),
  setState: routedCommand(trackerIssues.setState, {
    operation: "setState",
    isGitHub,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => setGitHubIssueState(exec, AGENT_WORKSPACE_PATH, input),
    onSettled: bumpIssue,
  }),
  react: routedCommand(trackerIssues.react, {
    operation: "setReaction",
    isGitHub,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => reactToGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSettled: bumpIssue,
  }),
};

/**
 * Links a GitHub issue to an agent's thread (`link`), or unlinks it (null), in the session's
 * `metadata.issues`.
 */
export async function setAgentThreadIssueLink(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  key: ThreadIssueKey,
  link: Omit<PaddockIssueLink, keyof ThreadIssueKey> | null,
): Promise<void> {
  const session = appAtomRegistry
    .get(agentSessionsAtom(environmentId))
    ?.find((candidate) => candidate.id === threadId);
  if (session === undefined) throw new Error("The thread is not loaded.");
  await readPaddockClient()
    .session(threadId)
    .update({
      metadata:
        link === null
          ? sessionMetadataPatch.unlinkIssue(session, key)
          : sessionMetadataPatch.linkIssue(session, { ...key, ...link }),
    });
}

/** Whether an issue's thread links live in the agent's session metadata: GitHub issues of agents. */
export function useAgentIssueLinks(
  environmentId: EnvironmentId,
  issue: { readonly tracker: string },
) {
  return useAtomValue(
    agentEnvironmentIdsAtom,
    (agents) => isGitHub(issue) && agents?.has(environmentId) === true,
  );
}

export function useAgentIssueEnvironments() {
  return useAtomValue(agentIssueEnvironmentsAtom);
}

export function useIssuesAvailable(): boolean {
  const trackerIssuesSupported = useIssuesSupported();
  const agents = useAgentIssueEnvironments();
  return trackerIssuesSupported || agents.length > 0;
}

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

function useLinkReadable(environmentId: EnvironmentId) {
  const agents = useAtomValue(agentEnvironmentIdsAtom);
  const trackerIssuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.issues === true,
  );
  return (link: ThreadIssueLink) =>
    trackerIssuesSupported || (isGitHub(link) && agents?.has(environmentId) === true);
}

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const readable = useLinkReadable(environmentId);
  return useEnvironmentQuery(
    link && readable(link)
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const readable = useLinkReadable(environmentId);
  const aggregate =
    links?.length && links.every(readable)
      ? Atom.make((get): IssueState | null => {
          const states = links.map(
            (link) =>
              selectEnvironmentQueryData(
                get(
                  issueEnvironment.detail(
                    { environmentId, input: linkedIssueRef(link) },
                    "sidebar",
                  ),
                ),
              )?.state,
          );
          const open = states.find((state) => state?.category === "open");
          if (open !== undefined) return open;
          if (states.includes(undefined)) return null;
          return (
            states.find((state) => state?.closeReason && state.closeReason !== "completed") ??
            states[0] ??
            null
          );
        })
      : emptySidebarIssueState;
  return useAtomValue(aggregate);
}

const scopeKey = (host: string, scope: string) => `${host.toLowerCase()} ${scope.toLowerCase()}`;

function withoutScopes(answer: IssueListResult, dropped: ReadonlySet<string>): IssueListResult {
  if (dropped.size === 0) return answer;
  const github = (tracker: string) => tracker === GITHUB_TRACKER;
  const scopes = answer.scopes?.filter(
    (scope) =>
      !(github(scope.tracker) && dropped.has(scopeKey(scope.host ?? PUBLIC_HOST, scope.scope))),
  );
  const kept = (scopes ?? []).filter((scope) => github(scope.tracker)).length;
  return {
    ...answer,
    entries: answer.entries.filter(
      (entry) => !(github(entry.tracker) && dropped.has(scopeKey(entry.host, entry.scope))),
    ),
    errors: answer.errors.filter(
      (error) => !dropped.has(scopeKey(PUBLIC_HOST, error.projectTitle)),
    ),
    nextCursors: Object.fromEntries(
      Object.entries(answer.nextCursors).filter(([key]) => !dropped.has(key.toLowerCase())),
    ),
    ...(scopes === undefined ? {} : { scopes }),
    trackers: answer.trackers.flatMap((tracker) =>
      !github(tracker.tracker) ? [tracker] : kept === 0 ? [] : [{ ...tracker, projectCount: kept }],
    ),
  };
}

export function dedupeAgentGitHubScopes(
  view: MergedIssueList,
  agents: ReadonlySet<EnvironmentId> | null,
): MergedIssueList {
  if (agents === null) return view;
  const owners = new Map<string, EnvironmentId>();
  for (const [environmentId, answer] of view.answers) {
    if (!agents.has(environmentId)) continue;
    for (const scope of answer.scopes ?? []) {
      if (scope.tracker !== GITHUB_TRACKER) continue;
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
          (scope) =>
            scope.tracker === GITHUB_TRACKER &&
            scopeKey(scope.host ?? PUBLIC_HOST, scope.scope) === key,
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

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

const dedupedIssueLists = Atom.family((merged: Atom.Atom<MergedIssueList>) =>
  Atom.make((get) => dedupeAgentGitHubScopes(get(merged), get(agentEnvironmentIdsAtom))),
);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = dedupedIssueLists(mergedIssueLists.atom(targets));
  const view = useAtomValue(list);
  return {
    ...view,
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => mergedIssueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => mergedIssueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issueEnvironment.candidates,
  formatEnvironmentQueryError,
);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(mergedIssueCandidates.atom(targets));
}
