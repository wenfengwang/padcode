import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  findPromptLinkProjects,
  findPromptLinkPullRequestThread,
  pickPromptLinkPullRequestThread,
  resolvePromptLinkModelSelection,
} from "@t3tools/client-runtime/prompt-links";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  type NewThreadLink,
  type PromptLinkRepository,
  promptLinkPullRequestUrl,
} from "@t3tools/shared/promptLinks";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { isElectron } from "~/env";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useScratchProject } from "~/hooks/useScratchProject";
import { useProjects, useThreadShells, waitForProject } from "~/state/entities";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { agentDirectoryAtom } from "~/state/agents";
import { environmentPresentations } from "~/state/presentation";
import { agentSessionsReadAtom, allAgentSessionsReadAtom } from "~/state/paddockSessions";
import { environmentShell } from "~/state/shell";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";
import { agentWorkspaceCommands } from "~/state/workspaceCommands";

import { usePullRequestHandoffs } from "../pullRequest/usePullRequestActions";
import { sortScopedProjectsForSidebar } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { placeLinkedPrompt, warnAboutHiddenCharacters } from "./linkedPrompt";
import { decideNewThreadLink } from "./newThreadLinkDecision";

type LinkState =
  | { readonly status: "opening" }
  | { readonly status: "opened" }
  | { readonly status: "failed"; readonly message: string; readonly title?: string }
  | { readonly status: "missing-repository"; readonly repository: PromptLinkRepository }
  | { readonly status: "cloning"; readonly repository: PromptLinkRepository }
  | { readonly status: "choose-agent" }
  | {
      readonly status: "pull-request-checkout";
      readonly project: EnvironmentProject;
    };

type LinkLaunch =
  | {
      readonly kind: "thread";
      readonly thread: Pick<ReturnType<typeof useThreadShells>[number], "environmentId" | "id">;
    }
  | { readonly kind: "draft"; readonly project: EnvironmentProject }
  | { readonly kind: "scratch" }
  | { readonly kind: "settled" };

const openedLinkKeys = new Set<string>();

type PullRequestThreadLookup = {
  readonly targets: ReadonlyArray<readonly [environmentId: EnvironmentId, projectId: ProjectId]>;
  readonly repository: string;
  readonly number: number;
};

// A pull request's thread can be an older settled thread no shell holds, so ask every
// environment with the repository.
const pullRequestThreadLookupAtom = Atom.family((key: string) => {
  const { targets, repository, number } = JSON.parse(key) as PullRequestThreadLookup;
  return Atom.make((get) =>
    pickPromptLinkPullRequestThread(
      targets
        // A shell that is not live cannot answer, and its lookup would wait forever.
        .filter(([environmentId]) => get(environmentShell.statusAtom(environmentId)) === "live")
        .map(([environmentId, projectId]) => ({
          environmentId,
          result: get(
            pullRequestEnvironment.linkedThreadsUncached({
              environmentId,
              input: { projectId, repository, number },
            }),
          ),
        })),
    ),
  ).pipe(Atom.withLabel(`web-prompt-link-pull-request-thread:${key}`));
});

const NO_PULL_REQUEST_THREAD_LOOKUP = Atom.make(null);

// Whether the session lists of these agents (newline-separated ids) are read in full; an id that
// is not an agent's has no list to wait for.
const agentsReadAtom = Atom.family((ids: string) =>
  Atom.make((get) =>
    ids
      .split("\n")
      .filter((id) => id !== "")
      .every((id) => get(agentSessionsReadAtom(id as EnvironmentId)) !== "unread"),
  ).pipe(Atom.withLabel(`web-prompt-link-agents-read:${ids}`)),
);

export function NewThreadLinkView({ link }: { readonly link: NewThreadLink }) {
  const locationKey = useLocation({ select: (location) => location.state.__TSR_key ?? "" });
  const gt = useGT();
  const navigate = useNavigate();
  const allAgentsRead = useAtomValue(allAgentSessionsReadAtom);
  const projects = useProjects();
  const threads = useThreadShells();
  const agentDirectory = useAtomValue(agentDirectoryAtom);
  const agents = AsyncResult.isSuccess(agentDirectory) ? agentDirectory.value : [];
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const cloneIntoAgent = useAtomCommand(agentWorkspaceCommands.clone, { reportFailure: false });
  const [state, setState] = useState<LinkState>(() =>
    openedLinkKeys.has(locationKey) ? { status: "opened" } : { status: "opening" },
  );
  const [started, setStarted] = useState(false);
  const [launch, setLaunch] = useState<LinkLaunch | null>(null);
  const launchedRef = useRef<LinkLaunch | null>(null);

  const recentProjects = () =>
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.isScratch !== true),
      threads,
      "updated_at",
    );

  const openDraft = async (project: EnvironmentProject, extraPrompt?: string) => {
    const opened = await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
      replace: true,
    }).catch(() => null);
    if (opened === null) {
      setState({ status: "failed", message: gt`Padcode could not open a new session.` });
      return;
    }
    setState({ status: "opened" });
    const notes: Array<string> = [];
    if (link.kind === "new" && link.provider !== null) {
      const providers =
        appAtomRegistry
          .get(environmentPresentations.providersByEnvironmentAtom)
          .get(project.environmentId) ?? [];
      const resolved = resolvePromptLinkModelSelection(providers, {
        provider: link.provider,
        model: link.model,
      });
      if (resolved !== null) {
        useComposerDraftStore.getState().setModelSelection(opened.draftId, resolved.selection, {
          explicit: true,
          replaceOptions: true,
        });
      }
      if (resolved === null || !resolved.exact) {
        notes.push(
          resolved === null
            ? gt`The link asked for ${{ provider: link.provider }}, which is not set up here, so your default model is used.`
            : gt`The link asked for ${{ model: link.model }}, which ${{ provider: link.provider }} does not offer here, so its default model is used.`,
        );
      }
    }
    const text = [link.prompt?.text, extraPrompt].filter(Boolean).join("\n\n");
    if (text.length === 0) return;
    placeLinkedPrompt(
      opened.draftId,
      { text, hiddenCharacters: link.prompt?.hiddenCharacters ?? 0 },
      notes,
    );
  };

  const openScratchDraft = async (chosen?: EnvironmentId) => {
    const environmentId = chosen ?? scratchEnvironmentId(null);
    if (environmentId === null) {
      setState(
        agents.length > 1
          ? { status: "choose-agent" }
          : { status: "failed", message: gt`Create a server to open this link.` },
      );
      return;
    }
    setState({ status: "opening" });
    const project = await openScratchProject(environmentId);
    if (project === null) {
      setState({
        status: "failed",
        message: gt`This server’s default folder has not loaded yet. Open the link again in a moment.`,
      });
      return;
    }
    await openDraft(
      project,
      link.kind === "pull-request" ? promptLinkPullRequestUrl(link.pullRequest) : undefined,
    );
  };

  const cloneRepository = async (
    repository: PromptLinkRepository,
    environmentId: EnvironmentId,
  ) => {
    setState({ status: "cloning", repository });
    const result = await cloneIntoAgent({
      environmentId,
      remoteUrl: `https://github.com/${repository.owner}/${repository.name}.git`,
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Clone failed`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      }
      setState({ status: "missing-repository", repository });
      return;
    }
    const project = await waitForProject(scopeProjectRef(environmentId, result.value), 5_000).catch(
      () => null,
    );
    if (project === null) {
      setState({
        status: "failed",
        message: gt`The repository was cloned, but its folder did not appear.`,
      });
      return;
    }
    if (link.kind === "pull-request") {
      setState({ status: "pull-request-checkout", project });
      return;
    }
    await openDraft(project);
  };

  const repository = link.kind === "new" ? link.repository : link.pullRequest;
  const localPullRequestThread =
    link.kind === "pull-request"
      ? findPromptLinkPullRequestThread(threads, link.pullRequest)
      : undefined;
  const repositoryProjects =
    repository === null ? [] : findPromptLinkProjects(recentProjects(), repository);
  // Mounted only while deciding, so "Open it again" asks the server again.
  const lookupProjects =
    state.status === "opening" &&
    !started &&
    link.kind === "pull-request" &&
    localPullRequestThread === undefined
      ? repositoryProjects
      : [];
  const serverPullRequestThread = useAtomValue(
    link.kind === "pull-request" && lookupProjects.length > 0
      ? pullRequestThreadLookupAtom(
          JSON.stringify({
            targets: lookupProjects.map((project) => [project.environmentId, project.id]),
            repository: `${link.pullRequest.owner}/${link.pullRequest.name}`,
            number: link.pullRequest.number,
          } satisfies PullRequestThreadLookup),
        )
      : NO_PULL_REQUEST_THREAD_LOOKUP,
  );
  // Only a "not there" answer waits for session lists: the repository's own agents when its
  // projects are known, every agent when none is.
  const repositoryAgentsRead = useAtomValue(
    agentsReadAtom(
      [...new Set(repositoryProjects.map((project) => project.environmentId))]
        .toSorted()
        .join("\n"),
    ),
  );

  if (state.status === "opening" && !started) {
    const decision = decideNewThreadLink({
      link,
      localPullRequestThread,
      repositoryProjects,
      serverPullRequestThread,
      repositoryAgentsRead,
      allAgentsRead,
    });
    if (decision !== null) {
      setStarted(true);
      switch (decision.kind) {
        case "thread":
          setState({ status: "opened" });
          setLaunch({ kind: "thread", thread: decision.thread });
          break;
        case "scratch":
          setLaunch({ kind: "scratch" });
          break;
        case "draft":
          setLaunch({ kind: "draft", project: decision.project });
          break;
        case "pull-request-checkout":
          setState({ status: "pull-request-checkout", project: decision.project });
          setLaunch({ kind: "settled" });
          break;
        case "missing-repository":
          setState({ status: "missing-repository", repository: decision.repository });
          setLaunch({ kind: "settled" });
          break;
      }
    }
  }

  const runLaunch = useEffectEvent((next: LinkLaunch) => {
    openedLinkKeys.add(locationKey);
    switch (next.kind) {
      case "thread": {
        const threadRef = scopeThreadRef(next.thread.environmentId, next.thread.id);
        if (link.prompt !== null) placeLinkedPrompt(threadRef, link.prompt);
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: next.thread.environmentId, threadId: next.thread.id },
          replace: true,
        });
        return;
      }
      case "scratch":
        void openScratchDraft();
        return;
      case "draft":
        void openDraft(next.project);
        return;
      case "settled":
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs each launch decision once: navigates to the thread or opens a draft
  useEffect(() => {
    if (launch === null || launchedRef.current === launch) return;
    launchedRef.current = launch;
    runLaunch(launch);
  }, [launch]);

  switch (state.status) {
    case "opening":
      return <LinkPage title={gt`Opening the link...`} />;
    case "cloning":
      return (
        <LinkPage
          title={gt`Cloning ${{ repository: `${state.repository.owner}/${state.repository.name}` }}...`}
        />
      );
    case "opened":
      return (
        <LinkPage title={gt`This link is open`}>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              openedLinkKeys.delete(locationKey);
              setStarted(false);
              setState({ status: "opening" });
            }}
          >
            <T>Open it again</T>
          </Button>
        </LinkPage>
      );
    case "failed":
      return (
        <LinkPage title={state.title ?? gt`Could not open the link`} description={state.message} />
      );
    case "missing-repository": {
      const name = `${state.repository.owner}/${state.repository.name}`;
      const linkAgent = scratchEnvironmentId(null);
      const cloneTargets =
        linkAgent === null ? agents : agents.filter((entry) => entry.environmentId === linkAgent);
      return (
        <LinkPage
          title={gt`You don't have ${{ repository: name }}`}
          description={gt`Clone it to work on it here, or use the default folder.`}
        >
          {cloneTargets.map((entry) => (
            <Button
              key={entry.environmentId}
              size="sm"
              onClick={() => void cloneRepository(state.repository, entry.environmentId)}
            >
              {gt`Clone into ${{ agent: entry.displayName }}`}
            </Button>
          ))}
          <Button size="sm" variant="outline" onClick={() => void openScratchDraft()}>
            <T>Use default folder</T>
          </Button>
        </LinkPage>
      );
    }
    case "choose-agent":
      return (
        <LinkPage
          title={gt`Which server should open this link?`}
          description={gt`The session starts in the server's default folder.`}
        >
          {agents.map((entry) => (
            <Button
              key={entry.environmentId}
              size="sm"
              variant="outline"
              onClick={() => void openScratchDraft(entry.environmentId)}
            >
              {entry.displayName}
            </Button>
          ))}
        </LinkPage>
      );
    case "pull-request-checkout":
      return link.kind === "pull-request" ? (
        <PullRequestLinkCheckout link={link} project={state.project} />
      ) : null;
  }
}

/** Checkout runs setup from PR code, so links alone must not start it. */
function PullRequestLinkCheckout({
  link,
  project,
}: {
  readonly link: Extract<NewThreadLink, { kind: "pull-request" }>;
  readonly project: EnvironmentProject;
}) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: project.environmentId,
    detail: {
      projectId: project.id,
      workspaceRoot: project.workspaceRoot,
      url: promptLinkPullRequestUrl(link.pullRequest),
    },
  });
  const gt = useGT();
  const warnedRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows the hidden-characters warning toast once per linked prompt
  useEffect(() => {
    if (warnedRef.current || link.prompt === null) return;
    warnedRef.current = true;
    warnAboutHiddenCharacters(link.prompt);
  }, [link.prompt]);
  const { owner, name, number } = link.pullRequest;
  return (
    <LinkPage
      title={gt`Check out ${{ pullRequest: `${owner}/${name}#${number}` }}?`}
      description={gt`This puts the pull request's code in a new worktree and runs the folder's setup script on it.`}
    >
      <Button
        size="sm"
        disabled={handoff !== null}
        onClick={() =>
          void startHandoff(
            "prompt-link",
            link.prompt === null ? null : { prompt: link.prompt.text },
          )
        }
      >
        {handoff !== null ? gt`Checking out...` : gt`Check out`}
      </Button>
    </LinkPage>
  );
}

function LinkPage({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly children?: ReactNode;
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>{title}</EmptyTitle>
          {description ? <EmptyDescription>{description}</EmptyDescription> : null}
          {children ? <div className="mt-5 flex justify-center gap-2">{children}</div> : null}
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}
