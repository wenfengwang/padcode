import type { PendingQuestion } from "@paddockai/client";
import { useQuestionForm, useSession } from "@paddockai/react";
import {
  paddockPendingUserInput,
  paddockQuestionDraftAnswers,
} from "@t3tools/client-runtime/paddock-timeline";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { useLayoutEffect, useRef } from "react";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";

const NO_APPROVALS: ReadonlyArray<ThreadPendingApproval> = [];

/**
 * The scoped session's open question (`session.summary.pendingQuestions`) as the question panel
 * reads it, answered through `useQuestionForm`. Paddock has no per-call approvals.
 */
export function useSelectedThreadRequests() {
  const { session } = useSession();
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const pending = (JSON.parse(pendingKey) as PendingQuestion[]).map(paddockPendingUserInput);
  const activePendingUserInput = pending[0] ?? null;
  const form = useQuestionForm(activePendingUserInput?.requestId ?? "");
  const formRef = useRef(form);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for handlers that run between renders
  useLayoutEffect(() => {
    formRef.current = form;
  });
  const activePendingUserInputDrafts = paddockQuestionDraftAnswers(form.draft);
  const activePendingUserInputAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingUserInputDrafts)
    : null;

  const isActive = (requestId: RuntimeRequestId) =>
    activePendingUserInput !== null && activePendingUserInput.requestId === requestId;

  const onSelectUserInputOption = (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => {
    if (!isActive(requestId)) return;
    if (formRef.current.draft[question.id]?.text) form.setText(question.id, "");
    form.toggleOption(question.id, value);
  };

  const onChangeUserInputCustomAnswer = (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => {
    if (!isActive(requestId)) return;
    form.setText(questionId, customAnswer);
    const question = formRef.current.questions.find((entry) => entry.id === questionId);
    if (!question?.multiSelect || customAnswer.trim().length === 0) return;
    for (const optionId of formRef.current.draft[questionId]?.optionIds ?? []) {
      form.toggleOption(questionId, optionId);
    }
  };

  const respond = (action: "submit" | "dismiss") => {
    if (activePendingUserInput === null) return Promise.resolve();
    const title =
      action === "submit"
        ? m(msg("Could not send your answer"))
        : m(msg("Could not dismiss the question"));
    const request = action === "submit" ? formRef.current.submit() : formRef.current.dismiss();
    return request.catch((error: unknown) => {
      Dialog.alert(title, error instanceof Error ? error.message : undefined);
    });
  };

  return {
    activePendingApproval: null,
    activePendingApprovals: NO_APPROVALS,
    activePendingUserInput,
    activePendingUserInputDrafts,
    activePendingUserInputAnswers,
    respondingApprovalId: null,
    respondingUserInputId:
      form.submitting && activePendingUserInput ? activePendingUserInput.requestId : null,
    onSelectUserInputOption,
    onChangeUserInputCustomAnswer,
    onSubmitUserInput: () => respond("submit"),
    onDismissUserInput: () => respond("dismiss"),
  };
}
