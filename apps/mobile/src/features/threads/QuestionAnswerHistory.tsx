import type { UserInputAttachmentAnswerPayload } from "@t3tools/contracts";
import { View } from "react-native";
import {
  getQuestionAnswerText,
  type userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import { AppText as Text } from "../../components/ui/AppText";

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
              <Text key={attachment.id} className="ml-3 text-sm text-foreground">
                {attachment.name}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}
