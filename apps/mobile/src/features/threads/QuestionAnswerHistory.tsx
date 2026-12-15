import type { UserInputAttachmentAnswerPayload, UserInputAttachments } from "@t3tools/contracts";
import { Image } from "expo-image";
import { Pressable, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  getQuestionAnswerText,
  type userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";

function AnswerFile(props: {
  attachment: UserInputAttachments[string][number];
  url: string | null;
}) {
  const { url } = props;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={props.attachment.name}
      disabled={!url}
      onPress={() => {
        if (url) void tryOpenExternalUrl(url);
      }}
      className="gap-1"
    >
      {props.attachment.type === "image" && url ? (
        <Image
          source={{ uri: url }}
          cachePolicy="memory-disk"
          style={{ width: 160, height: 96 }}
          contentFit="contain"
        />
      ) : null}
      <Text className="text-sm text-foreground underline">{props.attachment.name}</Text>
    </Pressable>
  );
}

export function QuestionAnswerHistory(props: {
  answer: UserInputAttachmentAnswerPayload;
  questions: ReturnType<typeof userInputRequestQuestions>;
}) {
  return (
    <View className="gap-2">
      {[
        ...new Set([
          ...Object.keys(props.answer.questionTextById ?? {}),
          ...Object.keys(props.answer.answers),
          ...Object.keys(props.answer.attachmentsByQuestionId),
        ]),
      ].map((questionId) => {
        const answerText = getQuestionAnswerText(
          props.answer.answers[questionId],
          props.questions?.find((question) => question.id === questionId),
        );
        return (
          <View key={questionId} className="gap-1">
            {props.answer.questionTextById?.[questionId] ? (
              <Text className="text-sm text-foreground-muted">
                {props.answer.questionTextById[questionId]}
              </Text>
            ) : null}
            {answerText ? (
              <Text className="ml-3 text-sm text-foreground-muted">{answerText}</Text>
            ) : null}
            {(props.answer.attachmentsByQuestionId[questionId] ?? []).map((attachment) => (
              <AnswerFile key={attachment.id} attachment={attachment} url={null} />
            ))}
          </View>
        );
      })}
    </View>
  );
}
