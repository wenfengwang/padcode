import type { PendingQuestion } from "@paddockai/client";
import { useAtomValue } from "@effect/atom-react";
import { useQuestionForm, usePaddock, useSession } from "@paddockai/react";
import {
  paddockPendingUserInput,
  paddockQuestionDraftAnswers,
} from "@t3tools/client-runtime/paddock-timeline";
import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import type {
  ThreadPendingApproval,
  ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, ThreadId, type RuntimeRequestId } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { useLayoutEffect, useRef } from "react";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { readDraftAttachmentInputs } from "./paddockDraftAttachments";
import { paddockQuestionTimes } from "./paddockSessions";
import { questionAttachmentDraftKey } from "./question-attachments";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  scheduleUnusedComposerAttachmentCleanup,
} from "./use-composer-drafts";

const NO_APPROVALS: ReadonlyArray<ThreadPendingApproval> = [];

/**
 * The scoped session's open question (`session.summary.pendingQuestions`) as the question panel
 * reads it, answered through `useQuestionForm`; files attached to the answer follow it as a message
 * of the same turn. Paddock has no per-call approvals.
 */
export function useSelectedThreadRequests() {
  const client = usePaddock();
  const { session } = useSession();
  const askedAt = useAtomValue(paddockQuestionTimes.times);
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const pending = (JSON.parse(pendingKey) as PendingQuestion[]).map((question) =>
    paddockPendingUserInput(question, askedAt.get(question.id) ?? null),
  );
  const activePendingUserInput = pending[0] ?? null;
  const form = useQuestionForm(activePendingUserInput?.requestId ?? "");
  const formRef = useRef(form);
  const answered = useRef<Array<(ok: boolean) => void>>([]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for handlers that run between renders, and settles a submit once the form leaves submitting
  useLayoutEffect(() => {
    formRef.current = form;
    if (form.submitting || answered.current.length === 0) return;
    const settled = answered.current;
    answered.current = [];
    for (const settle of settled) settle(form.error === null);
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

  const submit = async () => {
    if (activePendingUserInput === null || session === null || !formRef.current.canSubmit) return;
    const keys = activePendingUserInput.questions.map((question) =>
      questionAttachmentDraftKey(
        EnvironmentId.make(session.agentId),
        ThreadId.make(session.id),
        activePendingUserInput.requestId,
        question.id,
      ),
    );
    const attachments = keys.flatMap((key) => getComposerDraftSnapshot(key).attachments);
    const settled = new Promise<boolean>((resolve) => answered.current.push(resolve));
    await formRef.current.submit();
    if (!(await settled) || attachments.length === 0) return;
    await client
      .session(session.id)
      .send({ text: "", attachments: await readDraftAttachmentInputs(attachments) });
    for (const key of keys) clearComposerDraftContent(key);
    scheduleUnusedComposerAttachmentCleanup(attachments);
  };

  const respond = (action: "submit" | "dismiss") => {
    if (activePendingUserInput === null) return Promise.resolve();
    const title =
      action === "submit"
        ? m(msg("Could not send your answer"))
        : m(msg("Could not dismiss the question"));
    const request = action === "submit" ? submit() : formRef.current.dismiss();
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
