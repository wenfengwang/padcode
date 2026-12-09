import { Button } from "../../components/ui/Button";
import type { MessageId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

export type CodexFeedbackSubmission = {
  readonly id: MessageId;
  readonly command: string;
  readonly createdAt: string;
} & (
  | { readonly status: "uploading" | "interrupted" }
  | { readonly status: "sent"; readonly feedbackId: string }
  | { readonly status: "failed"; readonly errorMessage: string }
);

export function ComposerFeedback({
  submission,
  onDismiss,
}: {
  readonly submission: CodexFeedbackSubmission;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const notice =
    submission.status === "uploading"
      ? { title: gt`Sending feedback to OpenAI...`, description: undefined }
      : submission.status === "sent"
        ? {
            title: gt`Feedback sent to OpenAI`,
            description: gt`Thread ID: ${{ feedbackId: submission.feedbackId }}`,
          }
        : submission.status === "failed"
          ? { title: gt`Could not send feedback to OpenAI`, description: submission.errorMessage }
          : null;
  if (!notice) return null;
  return (
    <View className="px-4 pb-3">
      <View className="gap-2 rounded-[20px] border-continuous bg-card p-4">
        <View className="flex-row items-center gap-3">
          <Text accessibilityLiveRegion="polite" className="min-w-0 flex-1 text-sm text-foreground">
            {notice.title}
          </Text>
          {submission.status !== "uploading" ? (
            <Pressable
              accessibilityLabel={gt`Dismiss feedback notice`}
              accessibilityRole="button"
              hitSlop={12}
              onPress={onDismiss}
              className="p-1 active:opacity-60"
            >
              <SymbolView
                name="xmark"
                size={14}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          ) : null}
        </View>
        {notice.description ? (
          <Text selectable className="text-xs text-foreground-muted">
            {notice.description}
          </Text>
        ) : null}
        {submission.status === "sent" ? (
          <Button
            label={gt`Copy ID`}
            tone="text"
            onPress={() =>
              copyTextWithHaptic(submission.feedbackId, { target: "Codex feedback thread ID" })
            }
          />
        ) : null}
      </View>
    </View>
  );
}
