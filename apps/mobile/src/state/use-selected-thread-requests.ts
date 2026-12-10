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
import { scopedThreadKey } from "../lib/scopedEntities";
import { readDraftAttachmentInputs } from "./paddockDraftAttachments";
import { paddockQuestionTimes } from "./paddockSessions";
import { questionAttachmentDraftKey } from "./question-attachments";
import {
  appendComposerDraftAttachments,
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
  const answering = useRef<{ readonly id: string; readonly settle: (ok: boolean) => void } | null>(
    null,
  );
  const pendingKey = JSON.stringify(session?.summary.pendingQuestions ?? []);
  const pending = (JSON.parse(pendingKey) as PendingQuestion[]).map((question) =>
    paddockPendingUserInput(question, askedAt.get(question.id) ?? null),
  );
  const activePendingUserInput = pending[0] ?? null;
  const form = useQuestionForm(activePendingUserInput?.requestId ?? "");
  const formRef = useRef(form);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the latest form for handlers that run between renders, and settles a submit once its question is answered or its answer failed
  useLayoutEffect(() => {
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
    if (
      activePendingUserInput === null ||
      session === null ||
      answering.current !== null ||
      !formRef.current.canSubmit
    ) {
      return;
    }
    const environmentId = EnvironmentId.make(session.agentId);
    const threadId = ThreadId.make(session.id);
    const keys = activePendingUserInput.questions.map((question) =>
      questionAttachmentDraftKey(
        environmentId,
        threadId,
        activePendingUserInput.requestId,
        question.id,
      ),
    );
    const attachments = keys.flatMap((key) => getComposerDraftSnapshot(key).attachments);
    const files = await readDraftAttachmentInputs(attachments);
    const answered = new Promise<boolean>((settle) => {
      answering.current = { id: activePendingUserInput.requestId, settle };
    });
    await formRef.current.submit();
    if (!(await answered) || attachments.length === 0) return;
    const sent = await client
      .session(session.id)
      .send({ text: "", attachments: files })
      .then(
        () => null,
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      );
    for (const key of keys) clearComposerDraftContent(key);
    if (sent === null) {
      scheduleUnusedComposerAttachmentCleanup(attachments);
      return;
    }
    appendComposerDraftAttachments(scopedThreadKey(environmentId, threadId), attachments);
    Dialog.alert(
      m(msg("Your answer was sent, but its files were not")),
      `${sent}\n\n${m(msg("They are back in the composer."))}`,
    );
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
