import { MessageId } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export type CodexFeedbackSubmission = {
  readonly id: MessageId;
  readonly command: string;
  readonly createdAt: string;
} & (
  | { readonly status: "uploading" | "interrupted" }
  | { readonly status: "sent"; readonly feedbackId: string }
  | { readonly status: "failed"; readonly errorMessage: string }
);

export function parseCodexFeedbackCommand(text: string): { readonly reason?: string } | null {
  const match = /^\/feedback(?:\s+([\s\S]*))?$/iu.exec(text.trim());
  if (!match) {
    return null;
  }
  const reason = match[1]?.trim();
  return reason ? { reason } : {};
}

export function codexFeedbackNotice(
  submission: CodexFeedbackSubmission,
  resolve: MessageResolver = m,
) {
  switch (submission.status) {
    case "interrupted":
      return null;
    case "uploading":
      return { title: resolve(msg("Sending feedback to OpenAI...")), description: undefined };
    case "sent":
      return {
        title: resolve(msg("Feedback sent to OpenAI")),
        description: resolve(msg`Thread ID: ${{ feedbackId: submission.feedbackId }}`),
      };
    case "failed":
      return {
        title: resolve(msg("Could not send feedback to OpenAI")),
        description: submission.errorMessage,
      };
  }
}

export function codexFeedbackMessage(
  submission: CodexFeedbackSubmission,
  role: "user" | "assistant" = "user",
  resolve: MessageResolver = m,
) {
  const text =
    role === "user"
      ? submission.command
      : submission.status === "sent"
        ? resolve(
            msg`Feedback sent to OpenAI.

Thread ID: \`${{ feedbackId: submission.feedbackId }}\``,
          )
        : submission.status === "failed"
          ? resolve(
              msg`Could not send feedback to OpenAI.

${{ errorMessage: submission.errorMessage }}`,
            )
          : resolve(msg("Sending feedback to OpenAI..."));

  return {
    id: role === "user" ? submission.id : MessageId.make(`${submission.id}:feedback`),
    role,
    text,
    turnId: null,
    streaming: false,
    createdAt: submission.createdAt,
    updatedAt: submission.createdAt,
  };
}
