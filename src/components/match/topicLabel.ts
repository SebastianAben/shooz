import {
  QUESTION_TOPIC_METADATA,
  type GameMode,
  type QuestionTopic,
} from "@/contracts/game";

/** The topic's name when it is worth saying: a Casual match that is not the usual mix. */
export function getFocusedTopicLabel(
  mode: GameMode,
  topic: QuestionTopic | undefined
): string | null {
  return mode === "casual" && topic !== undefined && topic !== "general"
    ? QUESTION_TOPIC_METADATA[topic].label
    : null;
}
