import type { PendingQuestion } from "@paddockai/client";
import { useQuestionForm, useSession } from "@paddockai/react";
import {
  paddockPendingUserInput,
  paddockQuestionDraftAnswers,
} from "@t3tools/client-runtime/paddock-timeline";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { createContext, type ReactNode, use, useLayoutEffect, useRef } from "react";

const NO_DRAFT: Record<string, PendingUserInputDraftAnswer> = {};

export interface PaddockQuestions {
  readonly pending: ThreadPendingUserInput[];
  readonly submitting: boolean;
  readonly error: string | null;
  readonly readDraft: () => Record<string, PendingUserInputDraftAnswer>;
  readonly selectOption: (questionId: string, optionId: string) => void;
  readonly setCustomAnswer: (questionId: string, text: string) => void;
  readonly submit: () => Promise<void>;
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
  const { session } = useSession();
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const pending = (JSON.parse(pendingKey) as PendingQuestion[]).map(paddockPendingUserInput);
  const form = useQuestionForm(pending[0]?.requestId ?? "");
  const draft = paddockQuestionDraftAnswers(form.draft);
  const draftRef = useRef(draft);
  const formRef = useRef(form);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for event handlers that run between renders
  useLayoutEffect(() => {
    draftRef.current = draft;
    formRef.current = form;
  });
  const { toggleOption, setText, submit, dismiss, submitting } = form;
  const error = form.error?.message ?? null;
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
    submit,
    dismiss,
  };
  return (
    <PaddockQuestionsContext value={questions}>
      <PaddockQuestionDraftContext value={draft}>{children}</PaddockQuestionDraftContext>
    </PaddockQuestionsContext>
  );
}
