import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react";
import {
  type CheckpointDiffTarget,
  type ComposerPathSearchTarget,
} from "@t3tools/client-runtime/state/threads";
import {
  visibleThreadSearch,
  type EnvironmentThreadSearchMatch,
  type SettledThreadSearch,
  type ThreadSearchScope,
} from "@t3tools/client-runtime/state/thread-search";
import {
  ProjectSearchContentsError,
  PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH,
  THREAD_SEARCH_QUERY_MAX_LENGTH,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import { messageSearchTokens } from "@t3tools/shared/paletteSearch";
import { mergeBranchRefPages, type VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import type {
  EnvironmentId,
  OrchestrationV2GetTurnItemResult,
  ProjectContentMatch,
  ProjectEntry,
  ProjectEntryKind,
  ThreadId,
  TurnItemId,
  VcsListRefsResult,
  VcsRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useState } from "react";

import { m, type MessageResolver } from "../i18n/messages";
import { searchSessions, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "./orchestration";
import { isPaginatedBranchesNextPagePending } from "./paginatedBranches";
import { searchAgentContents, searchAgentEntries, useAgentFilesAccess } from "./agentFiles";
import { useEnvironmentQuery } from "./query";
import { THREAD_SEARCH_LIMIT, threadSearchMatches } from "./threadSearch";
import { vcsEnvironment } from "./vcs";

const PROJECT_PATH_SEARCH_DEBOUNCE_MS = 120;
const COMPOSER_PATH_SEARCH_LIMIT = 80;
const PROJECT_CONTENT_SEARCH_DEBOUNCE_MS = 120;
const PROJECT_CONTENT_SEARCH_LIMIT = 500;
const PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS = 30_000;
const isProjectSearchContentsError = Schema.is(ProjectSearchContentsError);
const THREAD_SEARCH_DEBOUNCE_MS = 120;
const VCS_REF_LIST_LIMIT = 100;
const EMPTY_REFS: ReadonlyArray<VcsRef> = [];
const EMPTY_PROJECT_ENTRIES: ReadonlyArray<ProjectEntry> = [];
const EMPTY_CONTENT_MATCHES: ReadonlyArray<ProjectContentMatch> = [];
const INITIAL_BRANCH_CURSORS = [undefined] as const;
const EMPTY_THREAD_SEARCH_MATCHES: ReadonlyArray<EnvironmentThreadSearchMatch> = Object.freeze([]);

interface ThreadSearchState {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly isLoading: boolean;
  readonly failed: boolean;
}

const EMPTY_THREAD_SEARCH_ATOM = Atom.make<ThreadSearchState>({
  matches: EMPTY_THREAD_SEARCH_MATCHES,
  isLoading: false,
  failed: false,
}).pipe(Atom.withLabel("web:thread-search:empty"));

const sessionSearchAtom = Atom.family((query: string) =>
  Atom.make(
    Effect.tryPromise({
      try: () => searchSessions(query, THREAD_SEARCH_LIMIT),
      catch: toPadcodeApiError,
    }),
  ).pipe(Atom.withLabel(`web:session-search:${query}`)),
);

const threadSearchAtom = Atom.family((key: string) => {
  const [environmentIds, query] = JSON.parse(key) as [ReadonlyArray<EnvironmentId>, string];
  return Atom.make((get): ThreadSearchState => {
    const result = get(sessionSearchAtom(query));
    return {
      matches: AsyncResult.isSuccess(result)
        ? threadSearchMatches(result.value, environmentIds)
        : EMPTY_THREAD_SEARCH_MATCHES,
      isLoading: result.waiting,
      failed: AsyncResult.isFailure(result),
    };
  }).pipe(Atom.withLabel(`web:thread-search:${key}`));
});

export function useDebouncedValue<A>(value: A, delayMs: number): A {
  const [debounced, setDebounced] = useState(value);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounce timer that publishes the value after delayMs
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [delayMs, value]);

  return debounced;
}

/**
 * Message matches for a thread search from the Padcode API's full-text index, one per session of
 * the given environments (Paddock agents). Titles are matched by callers from their own rows, so a
 * titles-only search asks nothing.
 */
export function useThreadSearch(
  environmentIds: ReadonlyArray<EnvironmentId>,
  query: string,
  scope: ThreadSearchScope = {},
): {
  readonly matches: ReadonlyArray<EnvironmentThreadSearchMatch>;
  readonly query: string;
  readonly isPending: boolean;
  /** The search failed, so an empty result is not "no matches". */
  readonly failed: boolean;
} {
  // A pasted wall of text searches by its start rather than failing the request.
  const normalizedQuery = query.trim().slice(0, THREAD_SEARCH_QUERY_MAX_LENGTH).trim();
  const debouncedQuery = useDebouncedValue(normalizedQuery, THREAD_SEARCH_DEBOUNCE_MS);
  // Messages need a word of three or more letters.
  const canSearch =
    environmentIds.length > 0 &&
    scope.titlesOnly !== true &&
    messageSearchTokens(normalizedQuery).long.length > 0;
  const settledQuery = canSearch && normalizedQuery === debouncedQuery ? debouncedQuery : null;
  const result = useAtomValue(
    settledQuery === null
      ? EMPTY_THREAD_SEARCH_ATOM
      : threadSearchAtom(
          JSON.stringify([[...environmentIds].sort((a, b) => a.localeCompare(b)), settledQuery]),
        ),
  );
  const failed = settledQuery !== null && !result.isLoading && result.failed;
  const ready =
    settledQuery !== null && !result.isLoading
      ? { query: settledQuery, matches: result.matches }
      : null;
  // Kept from earlier renders: React's pattern for information from previous renders.
  const [previous, setPrevious] = useState<SettledThreadSearch | null>(null);
  if (ready !== null && previous?.matches !== ready.matches) setPrevious(ready);
  const visible = canSearch
    ? visibleThreadSearch(normalizedQuery, ready, previous)
    : { query: "", matches: EMPTY_THREAD_SEARCH_MATCHES };
  return {
    matches: visible.matches,
    query: visible.query,
    isPending: canSearch && (normalizedQuery !== debouncedQuery || result.isLoading),
    failed,
  };
}

function vcsRefPageAtom(targetKey: string, cursor: number | undefined) {
  const [environmentId, cwd, query] = JSON.parse(targetKey) as [EnvironmentId, string, string];
  return vcsEnvironment.listRefs({
    environmentId,
    input: {
      cwd,
      ...(query.length > 0 ? { query } : {}),
      ...(cursor === undefined ? {} : { cursor }),
      limit: VCS_REF_LIST_LIMIT,
    },
  });
}

const EMPTY_VCS_REF_PAGES_ATOM = Atom.make<
  ReadonlyArray<Atom.Type<ReturnType<typeof vcsRefPageAtom>>>
>([]).pipe(Atom.withLabel("web:vcs-ref-pages:empty"));

const vcsRefPagesAtom = Atom.family((pagesKey: string) => {
  const [targetKey, cursors] = JSON.parse(pagesKey) as [string, Array<number | null>];
  const pageAtoms = cursors.map((cursor) => vcsRefPageAtom(targetKey, cursor ?? undefined));
  return Atom.make((get) => pageAtoms.map((atom) => get(atom))).pipe(
    Atom.withLabel(`web:vcs-ref-pages:${pagesKey}`),
  );
});

export function usePaginatedBranches(target: VcsRefTarget, resolve: MessageResolver = m) {
  // Leave unkeyed; mismatches already reset cursors, and a seeded key would break caching across the hook.
  const [pagination, setPagination] = useState<{
    readonly targetKey: string | null;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({
    targetKey: null,
    cursors: INITIAL_BRANCH_CURSORS,
  });
  const { environmentId, cwd } = target;
  const query = trimAsciiWhitespace(target.query ?? "");
  const targetKey =
    environmentId !== null && cwd !== null ? JSON.stringify([environmentId, cwd, query]) : null;
  const cursors = pagination.targetKey === targetKey ? pagination.cursors : INITIAL_BRANCH_CURSORS;
  const pagesKey = targetKey === null ? null : JSON.stringify([targetKey, cursors]);
  const results = useAtomValue(
    pagesKey === null ? EMPTY_VCS_REF_PAGES_ATOM : vcsRefPagesAtom(pagesKey),
  );
  const values = results.flatMap((result) => {
    const value = AsyncResult.getOrElse(result, () => null);
    return value === null ? [] : [value];
  });
  const first = values[0] ?? null;
  const last = values.at(-1) ?? null;
  const data: VcsListRefsResult | null =
    first === null || last === null
      ? null
      : {
          refs: mergeBranchRefPages(values),
          isRepo: first.isRepo,
          hasPrimaryRemote: first.hasPrimaryRemote,
          nextCursor: last.nextCursor,
          totalCount: Math.max(...values.map((value) => value.totalCount)),
        };
  const failed = results.find((result) => result._tag === "Failure");
  const isPending = results.some((result) => result.waiting);
  const isLoadingFirstPage = data === null && isPending && failed === undefined;
  // A new search keeps showing the last refs from the same checkout until its first page arrives.
  const sourceKey = targetKey === null ? null : JSON.stringify([environmentId, cwd]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly results: typeof results;
    readonly data: VcsListRefsResult;
  } | null>(null);
  if (data !== null && sourceKey !== null && settled?.results !== results) {
    setSettled({ sourceKey, results, data });
  }
  const shownData = isLoadingFirstPage && settled?.sourceKey === sourceKey ? settled.data : data;
  const isFetchingNextPage = isPaginatedBranchesNextPagePending(results);
  const error =
    failed?._tag === "Failure"
      ? (() => {
          const cause = Cause.squash(failed.cause);
          return (
            (cause instanceof Error ? errorDisplayMessage(cause, resolve) : null) ??
            resolve(msg("Failed to load refs."))
          );
        })()
      : null;
  const refresh = () => {
    setPagination({ targetKey, cursors: INITIAL_BRANCH_CURSORS });
    if (targetKey !== null) {
      appAtomRegistry.refresh(vcsRefPageAtom(targetKey, undefined));
    }
  };
  const nextCursor = data?.nextCursor;
  const loadNext = () => {
    if (targetKey === null || nextCursor === null || nextCursor === undefined) {
      return;
    }
    setPagination((current) => {
      const currentCursors =
        current.targetKey === targetKey ? current.cursors : INITIAL_BRANCH_CURSORS;
      return currentCursors.includes(nextCursor)
        ? { targetKey, cursors: currentCursors }
        : { targetKey, cursors: [...currentCursors, nextCursor] };
    });
  };

  return {
    data: shownData,
    refs: shownData?.refs ?? EMPTY_REFS,
    error,
    isPending,
    isLoadingFirstPage,
    isFetchingNextPage,
    refresh,
    loadNext,
  };
}

type ProjectPathSearchTarget = ComposerPathSearchTarget & {
  readonly kind?: ProjectEntryKind | undefined;
  readonly imageOnly?: boolean | undefined;
};

function areProjectPathSearchTargetsEqual(
  left: ProjectPathSearchTarget,
  right: ProjectPathSearchTarget,
): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.cwd === right.cwd &&
    left.query === right.query &&
    left.kind === right.kind &&
    left.imageOnly === right.imageOnly
  );
}

export function useProjectPathSearch(
  target: ProjectPathSearchTarget,
  limit: number,
  options?: { readonly allowEmptyQuery?: boolean },
  resolve: MessageResolver = m,
) {
  const allowEmptyQuery = options?.allowEmptyQuery === true;
  const normalizedTarget = {
    environmentId: target.environmentId,
    cwd: target.cwd,
    query: target.query == null ? null : target.query.trim(),
    kind: target.kind,
    imageOnly: target.imageOnly,
  };
  const debouncedTarget = useDebouncedValue(normalizedTarget, PROJECT_PATH_SEARCH_DEBOUNCE_MS);
  const fileAccess = useAgentFilesAccess(debouncedTarget.environmentId);
  const { canReadFiles } = fileAccess;
  const searchTarget =
    debouncedTarget.environmentId !== null &&
    debouncedTarget.cwd !== null &&
    debouncedTarget.query !== null &&
    (allowEmptyQuery || debouncedTarget.query.length > 0)
      ? {
          environmentId: debouncedTarget.environmentId,
          input: {
            cwd: debouncedTarget.cwd,
            query: debouncedTarget.query.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ""),
            limit,
            ...(debouncedTarget.kind ? { kind: debouncedTarget.kind } : {}),
            ...(debouncedTarget.imageOnly ? { imageOnly: true } : {}),
          },
        }
      : null;
  const result = useEnvironmentQuery(
    canReadFiles && searchTarget !== null ? searchAgentEntries(searchTarget) : null,
    resolve,
  );
  const hasTarget = searchTarget !== null;
  // A new query keeps showing the last entries from the same folder until its answer arrives.
  const sourceKey =
    searchTarget === null
      ? null
      : JSON.stringify([
          searchTarget.environmentId,
          searchTarget.input.cwd,
          debouncedTarget.kind ?? null,
          debouncedTarget.imageOnly === true,
        ]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
    readonly target: typeof debouncedTarget;
  } | null>(null);
  if (result.data !== null && sourceKey !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data, target: debouncedTarget });
  }
  const kept =
    result.data === null && result.isPending && !result.error && settled?.sourceKey === sourceKey
      ? settled
      : null;
  const shownData = kept?.data ?? result.data;
  // Kept entries answer the earlier query, so stale picks stay rejectable by their target.
  const shownTarget = kept?.target ?? debouncedTarget;

  return {
    entries: shownData?.entries ?? EMPTY_PROJECT_ENTRIES,
    error:
      !hasTarget || fileAccess.isPending
        ? null
        : canReadFiles
          ? result.error
          : (fileAccess.error ?? resolve(msg("This connection cannot search host files."))),
    isPending:
      !areProjectPathSearchTargetsEqual(normalizedTarget, debouncedTarget) ||
      (hasTarget && (fileAccess.isPending || result.isPending)),
    searchedTarget: shownTarget,
    searchedQuery: shownTarget.query ?? "",
    truncated: shownData?.truncated ?? false,
    refresh: result.refresh,
  };
}

export function useComposerPathSearch(
  target: ComposerPathSearchTarget,
  resolve: MessageResolver = m,
) {
  return useProjectPathSearch(
    target,
    COMPOSER_PATH_SEARCH_LIMIT,
    { allowEmptyQuery: true },
    resolve,
  );
}

interface ProjectContentSearchTarget {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
}

export function useProjectContentSearch(
  target: ProjectContentSearchTarget,
  resolve: MessageResolver = m,
) {
  const hasTarget = target.environmentId !== null && target.cwd !== null;
  const fileAccess = useAgentFilesAccess(target.environmentId);
  const canReadFiles = hasTarget && fileAccess.canReadFiles;
  const isCheckingAccess = hasTarget && fileAccess.isPending;
  // Preserve query whitespace; trim only to detect blank input.
  const query = target.query;
  const hasQuery = query.trim().length > 0;
  const queryTooLong = query.length > PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH;
  const debouncedQuery = useDebouncedValue(query, PROJECT_CONTENT_SEARCH_DEBOUNCE_MS);
  const result = useEnvironmentQuery(
    canReadFiles &&
      target.environmentId !== null &&
      target.cwd !== null &&
      hasQuery &&
      !queryTooLong &&
      debouncedQuery.trim().length > 0 &&
      debouncedQuery.length <= PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH
      ? searchAgentContents({
          environmentId: target.environmentId,
          input: {
            cwd: target.cwd,
            query: debouncedQuery,
            limit: PROJECT_CONTENT_SEARCH_LIMIT,
            caseSensitive: target.caseSensitive,
            wholeWord: target.wholeWord,
            useRegex: target.useRegex,
          },
        })
      : null,
    resolve,
  );
  // A longer query keeps showing the last matches for the same folder and options until it answers.
  const sourceKey = JSON.stringify([
    target.environmentId,
    target.cwd,
    target.caseSensitive,
    target.wholeWord,
    target.useRegex,
  ]);
  const [settled, setSettled] = useState<{
    readonly sourceKey: string;
    readonly data: NonNullable<typeof result.data>;
  } | null>(null);
  if (result.data !== null && settled?.data !== result.data) {
    setSettled({ sourceKey, data: result.data });
  }
  const shownData =
    result.data ??
    (result.isPending && !result.error && settled?.sourceKey === sourceKey ? settled.data : null);
  // Only once the timeout has come back: a refresh restarts a search still in flight.
  const settledScanTimeout =
    !result.isPending &&
    isProjectSearchContentsError(result.failure) &&
    result.failure.failure === "search_index_scan_timed_out"
      ? result.failure
      : null;
  const { refresh } = result;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retry timer: nothing tells the client when the server's first scan ends
  useEffect(() => {
    if (settledScanTimeout === null) return;
    const timer = window.setTimeout(refresh, PROJECT_CONTENT_SEARCH_SCAN_RETRY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [refresh, settledScanTimeout]);

  return {
    canReadFiles,
    isCheckingAccess,
    matches: shownData?.matches ?? EMPTY_CONTENT_MATCHES,
    error:
      !hasTarget || isCheckingAccess
        ? null
        : !canReadFiles
          ? (fileAccess.error ?? resolve(msg("This connection cannot search host files.")))
          : queryTooLong
            ? resolve(
                msg`Search is limited to ${{ count: PROJECT_SEARCH_CONTENTS_QUERY_MAX_LENGTH }} characters.`,
              )
            : result.error,
    isPending:
      isCheckingAccess ||
      (canReadFiles && hasQuery && !queryTooLong && (query !== debouncedQuery || result.isPending)),
    hasQuery,
    truncated: shownData?.truncated ?? false,
    invalidRegex: target.useRegex && shownData?.regexFallbackError !== undefined,
  };
}

export function useCheckpointDiff(
  target: CheckpointDiffTarget,
  options?: { readonly enabled?: boolean },
) {
  const enabled =
    options?.enabled !== false &&
    target.environmentId !== null &&
    target.threadId !== null &&
    target.fromTurnCount !== null &&
    target.toTurnCount !== null;
  const fullThreadTarget =
    enabled && target.fromTurnCount === 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const turnTarget =
    enabled && target.fromTurnCount !== 0
      ? {
          environmentId: target.environmentId!,
          input: {
            threadId: target.threadId!,
            fromTurnCount: target.fromTurnCount!,
            toTurnCount: target.toTurnCount!,
            ignoreWhitespace: target.ignoreWhitespace,
          },
        }
      : null;
  const fullThread = useEnvironmentQuery(
    fullThreadTarget === null ? null : orchestrationEnvironment.fullThreadDiff(fullThreadTarget),
  );
  const turn = useEnvironmentQuery(
    turnTarget === null ? null : orchestrationEnvironment.turnDiff(turnTarget),
  );
  return fullThreadTarget === null ? turn : fullThread;
}

/** Reads one item's detail from somewhere other than the environment, as the guest page does. */
export type TurnItemDetailSource = (input: {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly revision: string;
}) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>>;

export function useTurnItemDetail(
  target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
    readonly revision: string;
  } | null,
  source?: TurnItemDetailSource,
) {
  const input =
    target === null
      ? null
      : { threadId: target.threadId, itemId: target.itemId, revision: target.revision };
  return useEnvironmentQuery<OrchestrationV2GetTurnItemResult, unknown>(
    target === null || input === null
      ? null
      : source
        ? source(input)
        : orchestrationEnvironment.turnItem({ environmentId: target.environmentId, input }),
  );
}
