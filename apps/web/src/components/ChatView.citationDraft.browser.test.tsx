import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installPaddockApp,
  paddockAgent,
  sessionWithHistory,
} from "../../test/paddockApp";
import { act, render } from "../../test/render";

vi.mock(import("~/padcodeApi"), async (original) => {
  const { PADDOCK_MODELS, SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    fetchModels: async () => PADDOCK_MODELS,
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const client = fakePaddockClient();
  return { paddockClientFor: () => client, readPaddockClient: () => client };
});

const agent = paddockAgent(AGENT_ID, "render");

function citationOf(sessionId: string) {
  return {
    version: 1 as const,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make(sessionId),
    messageId: MessageId.make(`${sessionId}_answer_0`),
    text: "Answer 0",
    start: 0,
    end: 8,
    prefix: "",
    suffix: "",
  };
}

async function renderApp(path: string) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router and i18n.
  const app = await render(<AppRoot router={router} />, { router: false, locale: false });
  return { router, app };
}

it("an unsaved citation comment survives leaving the thread and coming back", async () => {
  using _paddock = installPaddockApp(
    [agent],
    [sessionWithHistory("ses_cited", 1), sessionWithHistory("ses_empty", 1)],
  );
  const citation = citationOf("ses_cited");
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("ses_cited"));
  useComposerDraftStore
    .getState()
    .setPrompt(citedRef, `See ${serializeAssistantCitation(citation)} `);
  const { router, app } = await renderApp(`/${ENVIRONMENT_ID}/ses_cited`);
  await using _app = app;
  await expect.element(page.getByText("Answer 0 for ses_cited.")).toBeVisible();
  const comment = page.getByLabelText("Comment on selected text");
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_empty` }));
  await expect.element(page.getByText("Answer 0 for ses_empty.")).toBeVisible();
  await expect.element(page.getByText("Ask anything. @ files, $ skills, / commands")).toBeVisible();
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_cited` }));

  expect(useComposerDraftStore.getState().getComposerDraft(citedRef)?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});

it("an unsaved citation comment survives going back to a new-thread draft", async () => {
  using _paddock = installPaddockApp([agent], [sessionWithHistory("ses_remount", 1)]);
  const citation = citationOf("ses_remount");
  const citedRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("ses_remount"));
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(citedRef, `See ${serializeAssistantCitation(citation)} `);
  const draftId = DraftId.make("draft-citation-remount");
  drafts.setProjectDraftThreadId(
    scopeProjectRef(ENVIRONMENT_ID, ProjectId.make(AGENT_ID)),
    draftId,
    { threadId: ThreadId.make("ses_remount_draft") },
  );
  const { router, app } = await renderApp(`/draft/${draftId}`);
  await using _app = app;
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_remount` }));
  await expect.element(page.getByText("Answer 0 for ses_remount.")).toBeVisible();
  const comment = page.getByLabelText("Comment on selected text");
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(comment).toHaveFocus();
  await userEvent.keyboard("check this");

  // The draft route remounts the composer instead of switching the editor's draft.
  await act(() => router.history.back());
  await expect.element(page.getByText("Answer 0 for ses_remount.")).not.toBeInTheDocument();
  await act(() => router.history.forward());

  expect(useComposerDraftStore.getState().getComposerDraft(citedRef)?.prompt).toBe(
    `See ${serializeAssistantCitation(withAssistantCitationComment(citation, "check this"))} `,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit citation comment" }));
  await expect.element(comment).toHaveValue("check this");
});
