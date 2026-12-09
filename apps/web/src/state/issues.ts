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
  commentOnGitHubIssue,
  createGitHubIssue,
  GITHUB_TRACKER,
  listGitHubIssues,
  reactToGitHubIssue,
  readGitHubIssue,
  readGitHubIssueCandidates,
  readGitHubIssueComments,
  readGitHubIssueTemplates,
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
  type IssueOperationError,
  type IssueRef,
  type IssueScopeRef,
  type IssueState,
  ProjectId,
  type ThreadIssueKey,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentEnvironmentsAtom } from "./agents";
import { useIssuesSupported } from "./environments";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { agentGitExec } from "./vcs";

export type { IssueListTarget };

interface IssueTarget<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

type QueryValue<T> = T extends Atom.Atom<AsyncResult.AsyncResult<infer A, infer _E>> ? A : never;
type QueryError<T> = T extends Atom.Atom<AsyncResult.AsyncResult<infer _A, infer E>> ? E : never;
type TrackerQuery<K extends "detail" | "list"> = ReturnType<(typeof trackerIssues)[K]>;

const trackerIssues = createIssueEnvironmentAtoms(connectionAtomRuntime);

const DETAIL_IDLE_TTL_MS = 30_000;
const LIST_IDLE_TTL_MS = 30_000;
const CANDIDATES_IDLE_TTL_MS = 60_000;
const TEMPLATES_IDLE_TTL_MS = 5 * 60_000;

const isGitHub = (ref: { readonly tracker: string }) => ref.tracker === GITHUB_TRACKER;

const agentIssueEnvironmentsAtom = Atom.make((get) =>
  AsyncResult.getOrElse(get(agentEnvironmentsAtom), () => []).map(({ environmentId, agent }) => ({
    environmentId,
    label: agent.id,
  })),
).pipe(Atom.withLabel("paddock-issues:agent-environments"));

function isAgentEnvironment(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  return registry
    .get(agentIssueEnvironmentsAtom)
    .some((environment) => environment.environmentId === environmentId);
}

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

const issueRevisionKey = (environmentId: EnvironmentId, ref: IssueRef) =>
  JSON.stringify([
    environmentId,
    (ref.host ?? "github.com").toLowerCase(),
    ref.scope.toLowerCase(),
    ref.key,
  ]);

const issueRevisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
const listRevisionAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

function bumpIssue(
  registry: AtomRegistry.AtomRegistry,
  { environmentId, input }: IssueTarget<IssueRef>,
) {
  registry.update(issueRevisionAtom(issueRevisionKey(environmentId, input)), (value) => value + 1);
}

function bumpList(registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  registry.update(listRevisionAtom(environmentId), (value) => value + 1);
}

const githubDetailFamily = Atom.family((key: string) => {
  const [environmentId, ref] = JSON.parse(key) as [EnvironmentId, IssueRef];
  return Atom.make((get) => {
    get(issueRevisionAtom(issueRevisionKey(environmentId, ref)));
    return issueEffect("getIssue", environmentId, (exec) =>
      readGitHubIssue(exec, AGENT_WORKSPACE_PATH, ref),
    );
  }).pipe(Atom.setIdleTTL(DETAIL_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:detail:${key}`));
});

const githubListFamily = Atom.family((key: string) => {
  const [environmentId, listing] = JSON.parse(key) as [EnvironmentId, IssueListInput];
  return Atom.make((get) => {
    get(listRevisionAtom(environmentId));
    return issueEffect("listIssues", environmentId, (exec) =>
      listGitHubIssues(exec, {
        cwd: AGENT_WORKSPACE_PATH,
        projectId: ProjectId.make(environmentId),
        listing,
      }),
    );
  }).pipe(Atom.setIdleTTL(LIST_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:list:${key}`));
});

const githubCandidatesFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, IssueCandidatesInput];
  return Atom.make(
    issueEffect("listCandidates", environmentId, (exec) =>
      readGitHubIssueCandidates(exec, AGENT_WORKSPACE_PATH, input),
    ),
  ).pipe(
    Atom.setIdleTTL(CANDIDATES_IDLE_TTL_MS),
    Atom.withLabel(`paddock-issues:candidates:${key}`),
  );
});

const githubTemplatesFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, IssueScopeRef];
  return Atom.make(
    issueEffect("listTemplates", environmentId, (exec) =>
      readGitHubIssueTemplates(exec, AGENT_WORKSPACE_PATH, input),
    ),
  ).pipe(Atom.setIdleTTL(TEMPLATES_IDLE_TTL_MS), Atom.withLabel(`paddock-issues:templates:${key}`));
});

const NO_LINKED_THREADS = Atom.make(
  AsyncResult.success<IssueLinkedThreadsResult>({ threads: [] }),
).pipe(Atom.withLabel("paddock-issues:linked-threads:none"));

const sortedLabels = (input: IssueListInput): IssueListInput =>
  input.labels === undefined ? input : { ...input, labels: [...input.labels].sort() };

function detail(
  target: IssueTarget<IssueRef>,
  mountScope?: string,
): Atom.Atom<
  AsyncResult.AsyncResult<
    QueryValue<TrackerQuery<"detail">>,
    QueryError<TrackerQuery<"detail">> | IssueOperationError
  >
> {
  return isGitHub(target.input)
    ? githubDetailFamily(JSON.stringify([target.environmentId, issueRef(target.input)]))
    : trackerIssues.detail(target, mountScope);
}

function list(
  target: IssueListTarget,
): Atom.Atom<
  AsyncResult.AsyncResult<
    QueryValue<TrackerQuery<"list">>,
    QueryError<TrackerQuery<"list">> | IssueOperationError
  >
> {
  return isAgentEnvironment(appAtomRegistry, target.environmentId)
    ? githubListFamily(JSON.stringify([target.environmentId, sortedLabels(target.input)]))
    : trackerIssues.list(target);
}

const scheduler = createAtomCommandScheduler();

function githubCommand<I, A, E>(
  tracker: AtomCommand<IssueTarget<I>, A, E>,
  options: {
    readonly operation: string;
    readonly isGitHub: (registry: AtomRegistry.AtomRegistry, target: IssueTarget<I>) => boolean;
    readonly concurrency: AtomCommandConcurrency<IssueTarget<I>>;
    readonly execute: (exec: GitExec, input: I, environmentId: EnvironmentId) => Promise<A>;
    readonly onSuccess?: (registry: AtomRegistry.AtomRegistry, target: IssueTarget<I>) => void;
  },
): AtomCommand<IssueTarget<I>, A, E | IssueOperationError> {
  return {
    label: tracker.label,
    run: (registry, target) =>
      options.isGitHub(registry, target)
        ? scheduler.schedule(
            registry,
            options.concurrency,
            target,
            issueEffect(options.operation, target.environmentId, (exec) =>
              options.execute(exec, target.input, target.environmentId),
            ).pipe(Effect.tap(() => Effect.sync(() => options.onSuccess?.(registry, target)))),
          )
        : tracker.run(registry, target),
  };
}

const githubRef = (
  _registry: AtomRegistry.AtomRegistry,
  target: IssueTarget<{ tracker: string }>,
) => isGitHub(target.input);

const serialPerEnvironment = {
  mode: "serial",
  key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
} as const;

const commentPermissionFamily = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make(
    (get) =>
      (environmentId !== null &&
        get(agentIssueEnvironmentsAtom).some(
          (environment) => environment.environmentId === environmentId,
        )) ||
      get(trackerIssues.comment.permissionAtom(environmentId)),
  ),
);

/**
 * Issue reads and writes for every surface. GitHub issues run `gh` through `agt.exec` in the
 * agent's sandbox, each confirmed write rereading what it touched; issues of any other tracker
 * keep going through the environment's tracker connection.
 */
export const issueEnvironment = {
  linkedThreads: (target: IssueTarget<ThreadIssueKey>) =>
    isGitHub(target.input) ? NO_LINKED_THREADS : trackerIssues.linkedThreads(target),
  list,
  refreshList(
    registry: AtomRegistry.AtomRegistry,
    target: IssueListTarget,
    mode: "manual" | "background",
  ) {
    if (isAgentEnvironment(registry, target.environmentId)) {
      bumpList(registry, target.environmentId);
    } else {
      trackerIssues.refreshList(registry, target, mode);
    }
  },
  listPage: githubCommand(trackerIssues.listPage, {
    operation: "listIssues",
    isGitHub: (registry, target) => isAgentEnvironment(registry, target.environmentId),
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
    },
    execute: (exec, listing, environmentId) =>
      listGitHubIssues(exec, {
        cwd: AGENT_WORKSPACE_PATH,
        projectId: ProjectId.make(environmentId),
        listing,
      }),
  }),
  detail,
  oweDetailRefresh: trackerIssues.oweDetailRefresh,
  comments: githubCommand(trackerIssues.comments, {
    operation: "getComments",
    isGitHub: githubRef,
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([environmentId, input.projectId, input.scope, input.key, input.cursor]),
    },
    execute: (exec, input) => readGitHubIssueComments(exec, AGENT_WORKSPACE_PATH, input),
  }),
  templates: (target: IssueTarget<IssueScopeRef>) =>
    isGitHub(target.input)
      ? githubTemplatesFamily(JSON.stringify([target.environmentId, scopeRef(target.input)]))
      : trackerIssues.templates(target),
  candidates: (target: IssueTarget<IssueCandidatesInput>) =>
    isGitHub(target.input)
      ? githubCandidatesFamily(
          JSON.stringify([
            target.environmentId,
            {
              ...scopeRef(target.input),
              ...(target.input.query === undefined ? {} : { query: target.input.query }),
            },
          ]),
        )
      : trackerIssues.candidates(target),
  create: githubCommand(trackerIssues.create, {
    operation: "create",
    isGitHub: githubRef,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => createGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSuccess: (registry, target) => bumpList(registry, target.environmentId),
  }),
  comment: {
    ...githubCommand(trackerIssues.comment, {
      operation: "comment",
      isGitHub: githubRef,
      concurrency: serialPerEnvironment,
      execute: (exec, input) => commentOnGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
      onSuccess: bumpIssue,
    }),
    permissionAtom: commentPermissionFamily,
  },
  update: githubCommand(trackerIssues.update, {
    operation: "update",
    isGitHub: githubRef,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => updateGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSuccess: bumpIssue,
  }),
  setState: githubCommand(trackerIssues.setState, {
    operation: "setState",
    isGitHub: githubRef,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => setGitHubIssueState(exec, AGENT_WORKSPACE_PATH, input),
    onSuccess: bumpIssue,
  }),
  react: githubCommand(trackerIssues.react, {
    operation: "setReaction",
    isGitHub: githubRef,
    concurrency: serialPerEnvironment,
    execute: (exec, input) => reactToGitHubIssue(exec, AGENT_WORKSPACE_PATH, input),
    onSuccess: bumpIssue,
  }),
};

export function useAgentIssueEnvironments() {
  return useAtomValue(agentIssueEnvironmentsAtom);
}

/** Issues can be browsed: through an environment's tracker connection, or an agent's `gh`. */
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

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      link !== undefined &&
      (isGitHub(link) || configs.get(environmentId)?.environment.capabilities.issues === true),
  );
  return useEnvironmentQuery(
    link && issuesSupported
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const emptySidebarIssueState = Atom.make<IssueState | null>(null);

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const issuesSupported = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) =>
      Boolean(links?.length) &&
      (links?.every(isGitHub) === true ||
        configs.get(environmentId)?.environment.capabilities.issues === true),
  );
  const aggregate =
    links?.length && issuesSupported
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

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = mergedIssueLists.atom(targets);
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
