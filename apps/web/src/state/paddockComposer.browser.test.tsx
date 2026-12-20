import type { NewSession } from "@paddockai/react";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { DraftId } from "../composerDraftStore";

const composerOptions: Array<NewSession> = [];
const linked: Array<unknown> = [];

vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  useComposer: ((options: NewSession) => {
    composerOptions.push(options);
    return { attachments: [], pending: [], text: "" };
  }) as never,
}));

vi.mock(import("./agents"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const scope = Atom.make({ signal: new AbortController().signal, sessions: new Set<string>() });
  return { ...(await original()), agentScopeAtom: () => scope as never };
});

vi.mock(import("./paddockThreadCommands"), async (original) => {
  const actual = await original();
  return {
    paddockThreadCommands: {
      ...actual.paddockThreadCommands,
      linkPullRequest: {
        label: "test:link-pull-request",
        run: (_registry: unknown, target: unknown) =>
          Effect.sync(() => {
            linked.push(target);
            return {};
          }),
      },
    } as never,
  };
});

import { usePaddockComposer } from "./paddockComposer";

function Draft(props: { readonly linkPullRequestUrl: string | null }) {
  usePaddockComposer({
    agentId: "agt_1",
    draftId: DraftId.make("draft_1"),
    draftTarget: null,
    newSession: { cwd: "app", metadata: { branch: "feature" } },
    linkPullRequestUrl: props.linkPullRequestUrl,
  });
  return null;
}

it("links the draft's pull request once its session exists, not in the create", async () => {
  await using _screen = await render(
    <Draft linkPullRequestUrl="https://github.com/acme/app/pull/7" />,
    { router: false },
  );
  const options = composerOptions.at(-1)!;
  expect(options.session).toEqual({ cwd: "app", metadata: { branch: "feature" } });
  expect(linked).toEqual([]);

  await act(() => options.onSessionCreated("ses_1"));
  await vi.waitFor(() =>
    expect(linked).toEqual([
      {
        environmentId: "agt_1",
        input: { threadId: "ses_1", url: "https://github.com/acme/app/pull/7" },
      },
    ]),
  );
});
