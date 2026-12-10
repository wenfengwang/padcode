import type { AttachmentInput, LayerConfigInput, Session } from "@paddockai/client";
import {
  paddockModelConfig,
  paddockPermissionMode,
} from "@t3tools/client-runtime/paddock-session-config";
import {
  type MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type RuntimeMode,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";

const MAX_ATTACHMENTS = 10;
export const PADDOCK_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function paddockAttachmentProblem(sizes: ReadonlyArray<number>): string | null {
  if (sizes.length > MAX_ATTACHMENTS) return m(msg("Attach at most 10 files to one message."));
  if (sizes.some((size) => size > PADDOCK_MAX_ATTACHMENT_BYTES)) {
    return m(msg("Each attachment can be at most 20 MB."));
  }
  if (sizes.reduce((total, size) => total + size, 0) > MAX_TOTAL_BYTES) {
    return m(msg("Attachments on one message can be at most 32 MB together."));
  }
  return null;
}

/** The session's layer config a send needs first: the draft's model, effort and permission picks. */
export function paddockSendConfig(
  session: Pick<Session, "config">,
  draft: {
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  },
) {
  const model = draft.modelSelection ? paddockModelConfig(draft.modelSelection) : null;
  const permissionMode = draft.runtimeMode ? paddockPermissionMode(draft.runtimeMode) : null;
  const update = {
    ...(model && model.model !== session.config.model ? { model: model.model } : {}),
    ...(model?.effort && model.effort !== session.config.effort ? { effort: model.effort } : {}),
    ...(permissionMode && permissionMode !== session.config.permissionMode
      ? { permissionMode }
      : {}),
  };
  return Object.keys(update).length === 0 ? null : update;
}

/** A draft's text as Paddock receives it, its context chips written into the text. */
export function paddockMessageText(draft: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
}): string {
  return projectComposerContextForProvider({
    text: draft.text,
    records: draft.context?.records ?? [],
  }).trim();
}

export type PaddockSendOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "sent"; readonly messageId: MessageId };

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message !== "" ? error.message : fallback;

/**
 * Sends a composer draft to the session: its text with context, its files inline, and first the
 * model, effort and permission picks the session does not have yet. `send` resolves with the
 * message id once the SDK holds the send, null when it did not take it.
 */
export async function sendPaddockDraft<A extends { readonly sizeBytes: number }>(input: {
  readonly draft: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments: ReadonlyArray<A>;
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  };
  readonly session: Pick<Session, "config">;
  readonly readAttachments: (attachments: ReadonlyArray<A>) => Promise<AttachmentInput[]>;
  readonly updateConfig: (config: LayerConfigInput) => Promise<unknown>;
  readonly send: (text: string, files: AttachmentInput[]) => Promise<MessageId | null>;
}): Promise<PaddockSendOutcome> {
  const { draft } = input;
  const text = paddockMessageText(draft);
  if (text === "" && draft.attachments.length === 0) return { kind: "empty" };
  const problem = paddockAttachmentProblem(draft.attachments.map((file) => file.sizeBytes));
  if (problem !== null) return { kind: "refused", reason: problem };
  let files: AttachmentInput[];
  try {
    files = await input.readAttachments(draft.attachments);
  } catch (error) {
    return {
      kind: "refused",
      reason: errorText(error, m(msg("An attachment could not be read."))),
    };
  }
  const config = paddockSendConfig(input.session, draft);
  if (config !== null) {
    try {
      await input.updateConfig(config);
    } catch (error) {
      return {
        kind: "refused",
        reason: errorText(error, m(msg("The thread settings could not be saved."))),
      };
    }
  }
  const messageId = await input.send(text, files);
  return messageId === null
    ? { kind: "refused", reason: m(msg("The message was not taken. Try again.")) }
    : { kind: "sent", messageId };
}
