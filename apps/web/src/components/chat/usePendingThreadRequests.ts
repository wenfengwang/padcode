import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentId,
  type RuntimeRequestId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  derivePendingThreadRequests,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { useEffect, useRef, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  type ComposerThreadDraftState,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  withdrawDisplacedCustomAnswerFromPrompt,
  derivePendingUserInputProgress,
  threadContextsReferencedByAnswer,
} from "../../pendingUserInput";
import {
  clearQuestionAttachmentDraft,
  questionAttachmentDraftId,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import { derivePendingApprovals, type PendingUserInput } from "../../session-logic";
import {
  type PaddockQuestions,
  usePaddockQuestionDraft,
  usePaddockQuestions,
} from "../../state/paddockQuestions";
import { toastManager } from "../ui/toast";

import type { ChatComposerHandle } from "./ChatComposer";

const NO_PENDING_REQUESTS = { approvals: [], userInputs: [] } as const;
const NO_PENDING_APPROVALS: ReturnType<typeof derivePendingApprovals> = [];
const NO_PENDING_USER_INPUTS: PendingUserInput[] = [];
const NO_RESPONDING_REQUEST_IDS: RuntimeRequestId[] = [];

interface PendingUserInputDraftScope {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activePendingUserInput: PendingUserInput | null;
}

function pendingUserInputDraftKeys(scope: PendingUserInputDraftScope) {
  const { environmentId, activeThreadId, activePendingUserInput } = scope;
  return {
    requestKey: userInputDraftKey(environmentId, activeThreadId, activePendingUserInput?.requestId),
    questionKeys:
      activeThreadId && activePendingUserInput
        ? activePendingUserInput.questions.map((question) =>
            questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            ),
          )
        : [],
  };
}

const selectQuestionComposerDrafts =
  (keys: ReadonlyArray<string>) =>
  (state: { readonly draftsByThreadKey: Record<string, ComposerThreadDraftState> }) =>
    Object.fromEntries(keys.map((key) => [key, state.draftsByThreadKey[key]]));

function deriveActivePendingDraft(
  scope: PendingUserInputDraftScope,
  formDraftAnswers: Record<string, PendingUserInputDraftAnswer>,
  activePendingQuestionIndex: number,
  questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
) {
  const { environmentId, activeThreadId, activePendingUserInput } = scope;
  const activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer> =
    !activePendingUserInput || !activeThreadId
      ? {}
      : Object.fromEntries(
          activePendingUserInput.questions.map((question) => {
            const draft =
              questionComposerDrafts[
                questionAttachmentDraftId(
                  environmentId,
                  activeThreadId,
                  activePendingUserInput.requestId,
                  question.id,
                )
              ];
            const attachmentCount = draft ? draft.images.length + draft.files.length : 0;
            return [question.id, { ...formDraftAnswers[question.id], attachmentCount }];
          }),
        );
  const activePendingProgress = activePendingUserInput
    ? derivePendingUserInputProgress(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
        activePendingQuestionIndex,
      )
    : null;
  const activePendingResolvedAnswers = activePendingUserInput
    ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
    : null;
  return {
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
  };
}

/**
 * The open question's answers, position and progress. These change on every keystroke, so
 * the composer subscribes to them rather than the chat view.
 */
export function usePendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const formDraftAnswers = usePaddockQuestionDraft();
  const activePendingQuestionIndex = usePendingUserInputQuestionIndex(
    (state) => state[requestKey] ?? 0,
  );
  const questionComposerDrafts = useComposerDraftStore(
    useShallow(selectQuestionComposerDrafts(keys)),
  );
  return deriveActivePendingDraft(
    scope,
    formDraftAnswers,
    activePendingQuestionIndex,
    questionComposerDrafts,
  );
}

// Request callbacks read drafts when called, so the chat view never subscribes to them.
function readPendingUserInputDraft(
  scope: PendingUserInputDraftScope,
  questions: PaddockQuestions | null,
) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  return deriveActivePendingDraft(
    scope,
    questions?.readDraft() ?? {},
    usePendingUserInputQuestionIndex.getState()[requestKey] ?? 0,
    selectQuestionComposerDrafts(keys)(useComposerDraftStore.getState()),
  );
}

export function usePendingThreadRequests(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: ThreadStructure | null;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly setComposerDraftPrompt: (target: ScopedThreadRef | DraftId, prompt: string) => void;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
}) {
  const {
    environmentId,
    activeThreadId,
    serverProjection,
    composerDraftTarget,
    setComposerDraftPrompt,
    promptRef,
    composerRef,
    setThreadError,
  } = input;
  const questions = usePaddockQuestions();
  // In the order the text went into the thread draft, which is how a copy is found again.
  const displacedAnswers = useRef<
    Array<{ readonly draft: string; readonly key: string; readonly text: string }>
  >([]);
  // This hook outlives a thread switch, and each thread has its own draft.
  const displacedDraftKey =
    typeof composerDraftTarget === "string"
      ? composerDraftTarget
      : `${composerDraftTarget.environmentId}:${composerDraftTarget.threadId}`;
  const setPendingUserInputQuestionIndexByRequestId = usePendingUserInputQuestionIndex.setState;
  const pendingRequests =
    serverProjection !== null && serverProjection.thread.id === activeThreadId
      ? derivePendingThreadRequests(serverProjection)
      : NO_PENDING_REQUESTS;
  // The projection changes on every streamed event, so shared empties keep the
  // composer and approval panel from re-rendering while nothing is pending.
  const pendingApprovals =
    pendingRequests.approvals.length === 0
      ? NO_PENDING_APPROVALS
      : derivePendingApprovals(pendingRequests.approvals);
  const pendingUserInputs = questions?.pending ?? NO_PENDING_USER_INPUTS;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingRequestKey = userInputDraftKey(
    environmentId,
    activeThreadId,
    activePendingUserInput?.requestId,
  );
  const draftScope = {
    environmentId,
    activeThreadId,
    activePendingUserInput,
  };
  const activePendingIsResponding =
    activePendingUserInput !== null && questions?.submitting === true;
  const questionError = questions?.error ?? null;
  const reportQuestionError = useStableCallback(setThreadError);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows a failed answer or dismissal as the thread error
  useEffect(() => {
    if (questionError !== null && activeThreadId !== null) {
      reportQuestionError(activeThreadId, questionError);
    }
  }, [questionError, activeThreadId, reportQuestionError]);
  const activePendingApproval = pendingApprovals[0] ?? null;

  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (!activeThreadId || activePendingUserInput?.requestId !== requestId) return;
    await questions?.dismiss();
  };
  const onDismissUserInputStable = useStableCallback(onDismissUserInput);

  const setActivePendingUserInputQuestionIndex = (nextQuestionIndex: number) => {
    if (!activePendingUserInput) {
      return;
    }
    setPendingUserInputQuestionIndexByRequestId((existing) => ({
      ...existing,
      [activePendingRequestKey]: nextQuestionIndex,
    }));
  };

  const onSelectActivePendingUserInputOption = (questionId: string, optionValue: string) => {
    if (!activePendingUserInput) {
      return;
    }
    // The option replaces the custom answer. Anything typed there is the
    // user's text, so it goes back to the thread draft instead of vanishing.
    const displacedAnswer = readPendingUserInputDraft(draftScope, questions)
      .activePendingDraftAnswers[questionId]?.customAnswer;
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displacedAnswer);
    if (nextPrompt !== currentPrompt) {
      setComposerDraftPrompt(composerDraftTarget, nextPrompt);
      displacedAnswers.current.push({
        draft: displacedDraftKey,
        key: `${activePendingRequestKey}:${questionId}`,
        text: displacedAnswer ?? "",
      });
      toastManager.add({
        type: "info",
        title: m(msg("Your typed text was set aside")),
        description: m(msg("It will be back in the composer once the question is answered.")),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      if (activeThreadId) {
        const store = useComposerDraftStore.getState();
        const questionTarget = questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          questionId,
        );
        store.addThreadContexts(
          composerDraftTarget,
          threadContextsReferencedByAnswer(
            displacedAnswer ?? "",
            store.getComposerDraft(questionTarget)?.threadContexts ?? [],
          ),
          { appendReference: false },
        );
      }
    }
    questions?.selectOption(questionId, optionValue);
    promptRef.current = "";
    composerRef.current?.resetCursorState({ cursor: 0 });
  };
  const onSelectActivePendingUserInputOptionStable = useStableCallback(
    onSelectActivePendingUserInputOption,
  );

  const writePrompt = useStableCallback((prompt: string) => {
    promptRef.current = prompt;
  });
  // Undo can put set-aside text back into the answer; left in the draft too, it is sent twice.
  const withdrawRestoredAnswer = useStableCallback((questionId: string, value: string) => {
    const key = `${activePendingRequestKey}:${questionId}`;
    const entries = displacedAnswers.current;
    const index = entries.findLastIndex(
      (entry) =>
        entry.draft === displacedDraftKey &&
        entry.key === key &&
        entry.text.trim() === value.trim(),
    );
    const displaced = entries[index];
    if (displaced === undefined) return;
    const later = entries
      .slice(index + 1)
      .filter((entry) => entry.draft === displaced.draft)
      .map((entry) => entry.text);
    displacedAnswers.current = entries.filter((entry) => entry !== displaced);
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = withdrawDisplacedCustomAnswerFromPrompt(
      currentPrompt,
      displaced.text,
      later,
    );
    if (nextPrompt !== currentPrompt) setComposerDraftPrompt(composerDraftTarget, nextPrompt);
  });
  const onChangeActivePendingUserInputCustomAnswer = (questionId: string, value: string) => {
    const question = activePendingUserInput?.questions.find((entry) => entry.id === questionId);
    if (!question || question.allowCustomAnswer === false) return;
    writePrompt(value);
    withdrawRestoredAnswer(questionId, value);
    questions?.setCustomAnswer(questionId, value);
  };

  const submitActivePendingUserInput = async () => {
    if (!questions) return;
    const { questionKeys } = pendingUserInputDraftKeys(draftScope);
    const drafts = selectQuestionComposerDrafts(questionKeys)(useComposerDraftStore.getState());
    const attachments = questionKeys.flatMap((key) => {
      const draft = drafts[key];
      return draft
        ? [
            ...draft.images.map((image) => image.file),
            ...draft.files.flatMap((file) => (file.file ? [file.file] : [])),
          ]
        : [];
    });
    const answer = await questions.submit(attachments);
    if (!answer.answered) return;
    if (answer.filesError === null) {
      for (const key of questionKeys) clearQuestionAttachmentDraft(key);
      return;
    }
    const store = useComposerDraftStore.getState();
    const moved = new Set<string>();
    for (const key of questionKeys) {
      const draft = drafts[key];
      if (!draft) continue;
      for (const id of store.addImages(composerDraftTarget, draft.images)) moved.add(id);
      for (const id of store.addFiles(composerDraftTarget, draft.files).addedIds) moved.add(id);
      clearQuestionAttachmentDraft(key, moved);
    }
    if (activeThreadId) {
      const error = answer.filesError;
      setThreadError(
        activeThreadId,
        m(
          msg`Your answer was sent, but its files were not (${{ error }}). They are back in the composer.`,
        ),
      );
    }
  };

  const onAdvanceActivePendingUserInput = () => {
    if (!activePendingUserInput) return;
    const { activePendingProgress, activePendingResolvedAnswers } = readPendingUserInputDraft(
      draftScope,
      questions,
    );
    if (!activePendingProgress) return;
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedAnswers) void submitActivePendingUserInput();
      return;
    }
    if (!activePendingProgress.canAdvance) return;
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  };
  const onAdvanceActivePendingUserInputStable = useStableCallback(onAdvanceActivePendingUserInput);

  const onPreviousActivePendingUserInputQuestion = () => {
    const { activePendingProgress } = readPendingUserInputDraft(draftScope, questions);
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  };
  const onPreviousActivePendingUserInputQuestionStable = useStableCallback(
    onPreviousActivePendingUserInputQuestion,
  );

  return {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    activePendingIsResponding,
    respondingRequestIds: NO_RESPONDING_REQUEST_IDS,
    onDismissUserInput: onDismissUserInputStable,
    onSelectActivePendingUserInputOption: onSelectActivePendingUserInputOptionStable,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onAdvanceActivePendingUserInputStable,
    onPreviousActivePendingUserInputQuestion: onPreviousActivePendingUserInputQuestionStable,
  };
}
