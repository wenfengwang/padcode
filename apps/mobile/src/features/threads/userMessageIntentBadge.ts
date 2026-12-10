import type {
  OrchestrationV2TurnItemStatus,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface UserMessageIntentBadgePresentation {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly steer: boolean;
}

export function resolveUserMessageIntentBadge(
  intent: OrchestrationV2UserMessageInputIntent | undefined,
  status: OrchestrationV2TurnItemStatus | undefined,
  resolve: MessageResolver = m,
): UserMessageIntentBadgePresentation | null {
  if (status === "cancelled") {
    const label = resolve(msg("Cancelled"));
    return { label, accessibilityLabel: label, steer: false };
  }
  if (status === "pending" && (intent === "steer" || intent === "promoted_queued_to_steer")) {
    return {
      label: resolve(msg("Steer · waiting to be read")),
      accessibilityLabel: resolve(
        msg("Steer waiting for the agent to read it after the running command finishes"),
      ),
      steer: true,
    };
  }
  switch (intent) {
    case "steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(msg("Steered the active turn")),
        steer: true,
      };
    case "promoted_queued_to_steer":
      return {
        label: resolve(msg({ context: "badge, message sent into the running turn" })`Steer`),
        accessibilityLabel: resolve(
          msg("Originally queued, then promoted to steer the active turn"),
        ),
        steer: true,
      };
    case "queued_turn":
    case "turn_start":
    case undefined:
      return null;
  }
}
