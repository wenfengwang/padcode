import type { EnvironmentId, ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import {
  linkedThreadPullRequest,
  threadPullRequestMetadataKey,
} from "@t3tools/client-runtime/thread-pull-requests";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { readThreadShell } from "~/state/entities";
import { paddockThreadCommands } from "~/state/paddockThreadCommands";
import { environmentServerConfigsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

// A primitive mode prevents unchanged status pushes from re-rendering every link.
const linkModeAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) =>
    threadPullRequestLinkMode(
      environmentId === null
        ? undefined
        : get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities,
    ),
  ).pipe(Atom.withLabel("pull-request-link-mode")),
);

export function usePullRequestLinking(environmentId: EnvironmentId | null | undefined) {
  const mode = useAtomValue(linkModeAtom(environmentId ?? null));
  const link = useAtomCommand(paddockThreadCommands.linkPullRequest, { reportFailure: false });
  const unlink = useAtomCommand(paddockThreadCommands.unlinkPullRequest, { reportFailure: false });
  const canLink = (url: string) =>
    mode !== "unsupported" && sourceControlClients.parseChangeRequestUrl(url) !== null;
  const isLinked = (
    thread: { readonly pullRequests?: readonly ThreadPullRequestLink[] } | null,
    url: string,
  ) =>
    thread !== null &&
    mode !== "unsupported" &&
    linkedThreadPullRequest(thread.pullRequests ?? [], url) !== null;
  const changeLink = async (threadRef: ScopedThreadRef, url: string, linked: boolean) => {
    if (threadRef.environmentId !== environmentId || !canLink(url))
      throw new Error(m(msg("The pull request is not available in this environment.")));
    const existing = linkedThreadPullRequest(readThreadShell(threadRef)?.pullRequests ?? [], url);
    if (linked === (existing !== null)) return;
    const target = {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    };
    const result = await (existing === null
      ? link({ ...target, input: { ...target.input, url } })
      : unlink({
          ...target,
          input: { ...target.input, key: threadPullRequestMetadataKey(existing) },
        }));
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) throw new Error(m(msg("Link update interrupted.")));
      throw squashAtomCommandFailure(result);
    }
  };
  return { mode, canLink, isLinked, changeLink };
}
