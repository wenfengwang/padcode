import type { PaddockClient, Question, SessionSnapshot, Thread } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ComposerPendingUserInputPanel } from "../components/chat/ComposerPendingUserInputPanel";
import {
  usePendingThreadRequests,
  usePendingUserInputDraft,
} from "../components/chat/usePendingThreadRequests";
import { usePaddockQuestions } from "./paddockQuestions";
import { PaddockThreadScope } from "./paddockThread";

const environmentId = EnvironmentId.make("agt_questions");
const threadId = ThreadId.make("ses_questions");
const threadRef = { environmentId, threadId };
const stamp = { occurredAt: "2026-12-09T16:48:21.642Z", recordedAt: "2026-12-09T16:48:21.668Z" };

const subagent = {
  id: "a8cb",
  generation: 1,
  kind: "subagent",
  parentThreadId: "main",
  spawnedBy: null,
  agentType: "general-purpose",
  description: "Pick a color",
  prompt: "Ask which color",
  background: false,
  harnessSessionId: null,
  state: "running",
  reason: null,
  startedAt: stamp,
  endedAt: null,
  openTurnId: "trn_child",
  model: null,
  usage: null,
  totalTokens: null,
  phases: null,
  phase: null,
  result: null,
  error: null,
  plan: null,
  position: "0002",
} as unknown as Thread;

function snapshot(questions: Question[], askedBy = "main"): SessionSnapshot {
  return {
    id: threadId,
    agentId: environmentId,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: {},
    config: {},
    createdAt: stamp.recordedAt,
    deleted: false,
    summary: {
      running: true,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [{ id: "evt_q", threadId: askedBy, turnId: "trn_1", questions }],
      background: { threads: [], tasks: [] },
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: stamp.recordedAt,
    },
    threads: [subagent],
    turns: [],
    nextCursor: null,
    items: [],
    tasks: [],
    queue: [],
    markers: [],
    cursor: "c",
  } as unknown as SessionSnapshot;
}

function fakeClient(questions: Question[], askedBy?: string) {
  const answer = vi.fn(async () => ({}));
  const session = {
    answer,
    history: vi.fn(async () => ({ turns: [], items: [], markers: [], nextCursor: null })),
    watch: () => ({
      close: () => {},
      async *[Symbol.asyncIterator]() {
        yield { kind: "snapshot", session: snapshot(questions, askedBy), cursor: "c" };
        yield { kind: "synced", cursor: "c" };
        await new Promise(() => {});
      },
    }),
  };
  return {
    client: { session: () => session } as unknown as PaddockClient,
    answer,
    history: session.history,
  };
}

function QuestionComposer() {
  const [prompt] = useState(() => ({ current: "" }));
  const requests = usePendingThreadRequests({
    environmentId,
    activeThreadId: threadId,
    serverProjection: null,
    composerDraftTarget: threadRef,
    setComposerDraftPrompt: () => {},
    promptRef: prompt,
    composerRef: { current: null },
    setThreadError: () => {},
  });
  const draft = usePendingUserInputDraft({
    environmentId,
    activeThreadId: threadId,
    activePendingUserInput: requests.activePendingUserInput,
  });
  const question = draft.activePendingProgress?.activeQuestion;
  return (
    <>
      <ComposerPendingUserInputPanel
        pendingUserInputs={requests.pendingUserInputs}
        cwd={undefined}
        threadRef={threadRef}
        respondingRequestIds={[]}
        answers={draft.activePendingDraftAnswers}
        questionIndex={draft.activePendingQuestionIndex}
        onToggleOption={requests.onSelectActivePendingUserInputOption}
        onAdvance={requests.onAdvanceActivePendingUserInputStable}
        onDismiss={requests.onDismissUserInput}
      />
      <input
        aria-label="Answer"
        value={draft.activePendingProgress?.customAnswer ?? ""}
        onChange={(event) =>
          question &&
          requests.onChangeActivePendingUserInputCustomAnswer(question.id, event.target.value)
        }
      />
      <button type="button" onClick={requests.onAdvanceActivePendingUserInputStable}>
        Send
      </button>
    </>
  );
}

function AskingThreads() {
  const questions = usePaddockQuestions();
  return (
    <p data-testid="asking">
      {questions?.asksItself ? "asks itself" : "asked by"}:{" "}
      {questions?.childThreadInputs.map((input) => `${input.id} ${input.title}`).join(", ")}
    </p>
  );
}

function renderQuestions(questions: Question[], askedBy?: string) {
  const fake = fakeClient(questions, askedBy);
  return {
    answer: fake.answer,
    history: fake.history,
    screen: render(
      <PaddockProvider client={fake.client}>
        <PaddockThreadScope {...threadRef} missing={null}>
          <QuestionComposer />
          <AskingThreads />
        </PaddockThreadScope>
      </PaddockProvider>,
    ),
  };
}

const color: Question = {
  id: "color",
  header: "Color",
  prompt: "Which color do you prefer?",
  options: [
    { id: "red", label: "Red", description: "You prefer red." },
    { id: "blue", label: "Blue", description: "You prefer blue." },
  ],
  multiSelect: false,
  freeText: true,
};

it("answers a single-select question with the chosen option", async () => {
  const { answer, screen: rendering } = renderQuestions([color]);
  await using screen = await rendering;
  await expect.element(screen.getByRole("button", { name: /Red/ })).toBeVisible();

  await screen.getByRole("button", { name: /Blue/ }).click();

  await vi.waitFor(() =>
    expect(answer).toHaveBeenCalledWith("evt_q", { answers: { color: { optionIds: ["blue"] } } }),
  );
});

it("answers a multi-select question and a free-text question together", async () => {
  const { answer, screen: rendering } = renderQuestions([
    {
      id: "tools",
      header: "Tools",
      prompt: "Which tools?",
      options: [
        { id: "git", label: "Git", description: null },
        { id: "hg", label: "Mercurial", description: null },
      ],
      multiSelect: true,
      freeText: false,
    },
    {
      id: "notes",
      header: "Notes",
      prompt: "Anything else?",
      options: [],
      multiSelect: false,
      freeText: true,
    },
  ]);
  await using screen = await rendering;
  await expect.element(screen.getByRole("button", { name: /^Git/ })).toBeVisible();

  await screen.getByRole("button", { name: /^Git/ }).click();
  await screen.getByRole("button", { name: /Mercurial/ }).click();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByText("Notes", { exact: true })).toBeVisible();
  await userEvent.fill(screen.getByLabelText("Answer").element(), "ship it");
  await screen.getByRole("button", { name: "Send" }).click();

  await vi.waitFor(() =>
    expect(answer).toHaveBeenCalledWith("evt_q", {
      answers: {
        tools: { optionIds: ["git", "hg"] },
        notes: { optionIds: [], text: "ship it" },
      },
    }),
  );
});

it("typed text replaces the checked options of a multi-select question", async () => {
  const { answer, screen: rendering } = renderQuestions([
    {
      id: "tools",
      header: "Tools",
      prompt: "Which tools?",
      options: [{ id: "git", label: "Git", description: null }],
      multiSelect: true,
      freeText: true,
    },
  ]);
  await using screen = await rendering;
  await expect.element(screen.getByRole("button", { name: /^Git/ })).toBeVisible();

  await screen.getByRole("button", { name: /^Git/ }).click();
  await expect
    .element(screen.getByRole("button", { name: /^Git/ }))
    .toHaveAttribute("aria-pressed", "true");
  await userEvent.fill(screen.getByLabelText("Answer").element(), "none of these");
  await expect
    .element(screen.getByRole("button", { name: /^Git/ }))
    .toHaveAttribute("aria-pressed", "false");
  await screen.getByRole("button", { name: "Send" }).click();

  await vi.waitFor(() =>
    expect(answer).toHaveBeenCalledWith("evt_q", {
      answers: { tools: { optionIds: [], text: "none of these" } },
    }),
  );
});

it("dismisses the question", async () => {
  const { answer, screen: rendering } = renderQuestions([color]);
  await using screen = await rendering;
  await expect.element(screen.getByRole("button", { name: /Red/ })).toBeVisible();

  await screen.getByLabelText("Dismiss question without answering").click();

  await vi.waitFor(() => expect(answer).toHaveBeenCalledWith("evt_q", { dismiss: true }));
});

it("names the subagent whose question the panel shows, and answers it by its id", async () => {
  const { answer, history, screen: rendering } = renderQuestions([color], "a8cb");
  await using screen = await rendering;
  await expect
    .element(screen.getByTestId("asking"))
    .toHaveTextContent("asked by: ses_questions~a8cb Pick a color");
  expect(history).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: /Blue/ }).click();

  await vi.waitFor(() =>
    expect(answer).toHaveBeenCalledWith("evt_q", { answers: { color: { optionIds: ["blue"] } } }),
  );
});

it("names no subagent for the main thread's own question", async () => {
  const { screen: rendering } = renderQuestions([color]);
  await using screen = await rendering;
  await expect.element(screen.getByTestId("asking")).toHaveTextContent("asks itself:");
});
