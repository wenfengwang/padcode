import type { PendingQuestion } from "@paddockai/client";
import { useAtomValue } from "@effect/atom-react";
import { useQuestionForm, usePaddock, useSession } from "@paddockai/react";
import {
  paddockPendingUserInput,
  paddockQuestionDraftAnswers,
} from "@t3tools/client-runtime/paddock-timeline";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { createContext, type ReactNode, use, useLayoutEffect, useRef, useState } from "react";

import { paddockQuestionTimes } from "./paddockSessions";

const NO_DRAFT: Record<string, PendingUserInputDraftAnswer> = {};

export interface PaddockQuestions {
  readonly pending: ThreadPendingUserInput[];
  readonly submitting: boolean;
  readonly error: string | null;
  readonly readDraft: () => Record<string, PendingUserInputDraftAnswer>;
  readonly selectOption: (questionId: string, optionId: string) => void;
  readonly setCustomAnswer: (questionId: string, text: string) => void;
  /** Answers the open question, then sends `attachments` as a message of the same turn; true once both went through. */
  readonly submit: (attachments: ReadonlyArray<File>) => Promise<boolean>;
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
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const pending = (JSON.parse(pendingKey) as PendingQuestion[]).map((question) =>
    paddockPendingUserInput(question, askedAt.get(question.id) ?? null),
  );
  const form = useQuestionForm(pending[0]?.requestId ?? "");
  const [sendError, setSendError] = useState<string | null>(null);
  const draft = paddockQuestionDraftAnswers(form.draft);
  const draftRef = useRef(draft);
  const formRef = useRef(form);
  const answered = useRef<Array<(ok: boolean) => void>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for event handlers that run between renders, and settles a submit once the form leaves submitting
  useLayoutEffect(() => {
    draftRef.current = draft;
    formRef.current = form;
    if (form.submitting || answered.current.length === 0) return;
    const settled = answered.current;
    answered.current = [];
    for (const settle of settled) settle(form.error === null);
  });
  const { toggleOption, setText, dismiss, submitting } = form;
  const error = form.error?.message ?? sendError;
  const questions: PaddockQuestions = {
    pending,
    submitting,
    error,
    readDraft: () => draftRef.current,
    selectOption: (questionId, optionId) => {
      if (formRef.current.draft[questionId]?.text) setText(questionId, "");
      toggleOption(questionId, optionId);
    },
    setCustomAnswer: (questionId, text) => {
      setText(questionId, text);
      const question = formRef.current.questions.find((entry) => entry.id === questionId);
      if (!question?.multiSelect || text.trim().length === 0) return;
      for (const optionId of formRef.current.draft[questionId]?.optionIds ?? []) {
        toggleOption(questionId, optionId);
      }
    },
    submit: async (attachments) => {
      if (!formRef.current.canSubmit || sessionId === null) return false;
      setSendError(null);
      const settled = new Promise<boolean>((resolve) => answered.current.push(resolve));
      await formRef.current.submit();
      if (!(await settled)) return false;
      if (attachments.length === 0) return true;
      return client
        .session(sessionId)
        .send({
          text: "",
          attachments: attachments.map((file) => ({
            name: file.name,
            data: file,
            mediaType: file.type,
          })),
        })
        .then(
          () => true,
          (cause: unknown) => {
            setSendError(cause instanceof Error ? cause.message : String(cause));
            return false;
          },
        );
    },
    dismiss,
  };
  return (
    <PaddockQuestionsContext value={questions}>
      <PaddockQuestionDraftContext value={draft}>{children}</PaddockQuestionDraftContext>
    </PaddockQuestionsContext>
  );
}
