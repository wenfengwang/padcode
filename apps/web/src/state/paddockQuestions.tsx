import type { PendingQuestion } from "@paddockai/client";
import { useAtomValue } from "@effect/atom-react";
import { useQuestionForm, usePaddock, useSession } from "@paddockai/react";
import { paddockChildThreadInputs } from "@t3tools/client-runtime/paddock-child-threads";
import {
  paddockPendingUserInput,
  paddockQuestionDraftAnswers,
} from "@t3tools/client-runtime/paddock-timeline";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId } from "@t3tools/contracts";
import { createContext, type ReactNode, use, useLayoutEffect, useRef } from "react";

import { m } from "../i18n/messages";
import { publishPaddockChildShells } from "./paddockChildThreadAtoms";
import { paddockQuestionTimes } from "./paddockSessions";
import { usePaddockAskingThreads } from "@t3tools/client-runtime/paddock-timeline-sources";

const NO_DRAFT: Record<string, PendingUserInputDraftAnswer> = {};

/** How a submit went: not answered, or answered with its files sent (`filesError` null) or not. */
export type PaddockAnswer =
  | { readonly answered: false }
  | { readonly answered: true; readonly filesError: string | null };

export interface PaddockQuestions {
  /** Every question of the session in the order asked, its child threads' too: Paddock answers them by id. */
  readonly pending: ThreadPendingUserInput[];
  /** Whether the question on the panel is the main thread's own rather than a child thread's. */
  readonly asksItself: boolean;
  /** The child threads waiting for an answer, which the main thread's banner names. */
  readonly childThreadInputs: ReadonlyArray<EnvironmentThreadShell>;
  readonly submitting: boolean;
  readonly error: string | null;
  readonly readDraft: () => Record<string, PendingUserInputDraftAnswer>;
  readonly selectOption: (questionId: string, optionId: string) => void;
  readonly setCustomAnswer: (questionId: string, text: string) => void;
  /** Answers the open question, then sends `attachments` as a message of the same turn. */
  readonly submit: (attachments: ReadonlyArray<File>) => Promise<PaddockAnswer>;
  readonly dismiss: () => Promise<void>;
}

const PaddockQuestionsContext = createContext<PaddockQuestions | null>(null);
const PaddockQuestionDraftContext =
  createContext<Record<string, PendingUserInputDraftAnswer>>(NO_DRAFT);

export function usePaddockQuestions(): PaddockQuestions | null {
  return use(PaddockQuestionsContext);
}

export function usePaddockQuestionDraft(): Record<string, PendingUserInputDraftAnswer> {
  return use(PaddockQuestionDraftContext);
}

export function PaddockQuestionsProvider({ children }: { readonly children: ReactNode }) {
  const client = usePaddock();
  const { session } = useSession();
  const sessionId = session?.id ?? null;
  const askedAt = useAtomValue(paddockQuestionTimes.times);
  const answering = useRef<{ readonly id: string; readonly settle: (ok: boolean) => void } | null>(
    null,
  );
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const asked = JSON.parse(pendingKey) as PendingQuestion[];
  const pending = asked.map((question) =>
    paddockPendingUserInput(question, askedAt.get(question.id) ?? null),
  );
  const activeId = pending[0]?.requestId ?? "";
  const asking = usePaddockAskingThreads();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the shells of the child threads that ask, so the banner's links open them in a tab, nested ones too
  useLayoutEffect(() => {
    if (session !== null) {
      publishPaddockChildShells(
        EnvironmentId.make(session.agentId),
        session,
        asking.threads.values(),
      );
    }
  }, [session, asking.threads]);
  const childThreadInputs =
    session === null
      ? []
      : paddockChildThreadInputs(session, asking.threads, m).map((shell) =>
          presentThreadShell(EnvironmentId.make(session.agentId), shell),
        );
  const form = useQuestionForm(activeId);
  const draft = paddockQuestionDraftAnswers(form.draft);
  const draftRef = useRef(draft);
  const formRef = useRef(form);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for event handlers that run between renders, and settles a submit once its question is answered or its answer failed
  useLayoutEffect(() => {
    draftRef.current = draft;
    formRef.current = form;
    const waiting = answering.current;
    if (waiting === null) return;
    if (
      !pending.some((question) => question.requestId === waiting.id) ||
      form.state === "answered"
    ) {
      answering.current = null;
      waiting.settle(true);
    } else if (!form.submitting && form.error !== null) {
      answering.current = null;
      waiting.settle(false);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a submit still waiting when the thread closes did not see its answer land
  useLayoutEffect(
    () => () => {
      answering.current?.settle(false);
      answering.current = null;
    },
    [],
  );
  const { toggleOption, setText, dismiss, submitting } = form;
  const error = form.error?.message ?? null;
  const questions: PaddockQuestions = {
    pending,
    asksItself: asked[0]?.threadId === "main",
    childThreadInputs,
    submitting,
    error,
    readDraft: () => draftRef.current,
    selectOption: (questionId, optionId) => {
      const current = formRef.current;
      if (current.draft[questionId]?.text) setText(questionId, "");
      const question = current.questions.find((entry) => entry.id === questionId);
      if (!question?.multiSelect && current.draft[questionId]?.optionIds.includes(optionId)) return;
      toggleOption(questionId, optionId);
    },
    setCustomAnswer: (questionId, text) => {
      setText(questionId, text);
      if (text.trim().length === 0) return;
      for (const optionId of formRef.current.draft[questionId]?.optionIds ?? []) {
        toggleOption(questionId, optionId);
      }
    },
    submit: async (attachments) => {
      if (answering.current !== null || !formRef.current.canSubmit || sessionId === null) {
        return { answered: false };
      }
      const answered = new Promise<boolean>((settle) => {
        answering.current = { id: activeId, settle };
      });
      await formRef.current.submit();
      if (!(await answered)) return { answered: false };
      if (attachments.length === 0) return { answered: true, filesError: null };
      const names = uniqueAttachmentNames(attachments.map((file) => file.name));
      return client
        .session(sessionId)
        .send({
          text: "",
          attachments: attachments.map((file, index) => ({
            name: names[index]!,
            data: file,
            mediaType: file.type,
          })),
        })
        .then<PaddockAnswer, PaddockAnswer>(
          () => ({ answered: true, filesError: null }),
          (cause: unknown) => ({
            answered: true,
            filesError: cause instanceof Error ? cause.message : String(cause),
          }),
        );
    },
    dismiss,
  };
  return (
    <PaddockQuestionsContext value={questions}>
      {asking.sources}
      <PaddockQuestionDraftContext value={draft}>{children}</PaddockQuestionDraftContext>
    </PaddockQuestionsContext>
  );
}

/** A thread that asks no questions of its own, such as a session's child thread. */
export function PaddockNoQuestions({ children }: { readonly children: ReactNode }) {
  return <PaddockQuestionsContext value={null}>{children}</PaddockQuestionsContext>;
}
