import type {
  AttachmentInput,
  CreateSessionRequest,
  CreateSessionResult,
  LayerConfigInput,
  Session,
  SessionMessage,
} from "@paddockai/client";
import type { AttachmentProblem } from "@paddockai/react";
import { AGENT_MAX_ATTACHMENT_BYTES } from "@t3tools/client-runtime/agents/capabilities";
import { withUniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { clearedSessionRequest } from "@t3tools/client-runtime/paddock-sessions";
import {
  paddockModelConfig,
  paddockPermissionMode,
} from "@t3tools/client-runtime/paddock-session-config";
import {
  MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type RuntimeMode,
} from "@t3tools/contracts";
import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";

const MAX_ATTACHMENTS = 10;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function paddockAttachmentProblem(sizes: ReadonlyArray<number>): string | null {
  if (sizes.length > MAX_ATTACHMENTS) return m(msg("Attach at most 10 files to one message."));
  if (sizes.some((size) => size > AGENT_MAX_ATTACHMENT_BYTES)) {
    return m(msg("Each attachment can be at most 20 MB."));
  }
  if (sizes.reduce((total, size) => total + size, 0) > MAX_TOTAL_BYTES) {
    return m(msg("Attachments on one message can be at most 32 MB together."));
  }
  return null;
}

export function paddockAttachmentProblemText(problem: AttachmentProblem | null): string | null {
  switch (problem) {
    case null:
      return null;
    case "too_many":
      return m(msg("Attach at most 10 files to one message."));
    case "file_too_large":
      return m(msg("Each attachment can be at most 20 MB."));
    case "total_too_large":
      return m(msg("Attachments on one message can be at most 32 MB together."));
  }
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

/**
 * A draft as Paddock receives it: its attachments under names unique within the message, their
 * chips and context records renamed with them. `reserved` names stay with attachments the
 * message already has.
 */
export function uniquelyNamedDraft<
  D extends {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  },
>(draft: D, reserved?: ReadonlyArray<string>): D {
  const named = withUniqueAttachmentNames(
    { text: draft.text, records: draft.context?.records ?? [], attachments: draft.attachments },
    reserved,
  );
  if (named.attachments === draft.attachments) return draft;
  return {
    ...draft,
    text: named.text,
    attachments: named.attachments,
    ...(draft.context ? { context: { ...draft.context, records: named.records } } : {}),
  };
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
 * Sends a composer draft to the session: its text with context, after the files picked into it
 * are staged in the SDK composer (`staged` resolves with their attachment problem, if any) and
 * the model, effort and permission picks the session does not have yet are applied. `send`
 * resolves with the message id once the SDK holds the send, null when it did not take it.
 */
export async function sendPaddockDraft(input: {
  readonly draft: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly attachments: ReadonlyArray<unknown>;
    readonly modelSelection?: ModelSelection | undefined;
    readonly runtimeMode?: RuntimeMode | undefined;
  };
  readonly session: Pick<Session, "config">;
  readonly staged: () => Promise<string | null>;
  readonly updateConfig: (config: LayerConfigInput) => Promise<unknown>;
  readonly send: (
    text: string,
    metadata: Record<string, unknown> | undefined,
  ) => Promise<MessageId | null>;
}): Promise<PaddockSendOutcome> {
  const { draft } = input;
  const text = paddockMessageText(draft);
  if (text === "" && draft.attachments.length === 0) return { kind: "empty" };
  let problem: string | null;
  try {
    problem = await input.staged();
  } catch (error) {
    return {
      kind: "refused",
      reason: errorText(error, m(msg("An attachment could not be read."))),
    };
  }
  if (problem !== null) return { kind: "refused", reason: problem };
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
  const messageId = await input.send(text, paddockMessageMetadata(draft.text, draft.context));
  return messageId === null
    ? { kind: "refused", reason: m(msg("The message was not taken. Try again.")) }
    : { kind: "sent", messageId };
}

export type PaddockClearedSendOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "sent"; readonly messageId: MessageId; readonly sessionId: string };

/**
 * Sends a draft as the first message of the session `/clear` starts after `cleared`: its
 * clearedSessionRequest, with the draft's picks on the config. `attachments` reads the files once
 * they are staged.
 */
export async function sendPaddockDraftAfterClear(input: {
  readonly draft: Parameters<typeof sendPaddockDraft>[0]["draft"];
  readonly cleared: Pick<Session, "id" | "harness" | "cwd" | "config">;
  readonly staged: () => Promise<string | null>;
  readonly attachments: () => Array<AttachmentInput>;
  readonly externalId: string;
  readonly create: (
    request: CreateSessionRequest & { readonly message: SessionMessage },
  ) => Promise<CreateSessionResult>;
}): Promise<PaddockClearedSendOutcome> {
  const request = clearedSessionRequest(input.cleared);
  const start: {
    picked: LayerConfigInput;
    created: CreateSessionResult | null;
    error: unknown;
  } = { picked: {}, created: null, error: null };
  const outcome = await sendPaddockDraft({
    draft: input.draft,
    session: input.cleared,
    staged: input.staged,
    updateConfig: async (config) => {
      start.picked = config;
    },
    send: async (text, metadata) => {
      try {
        start.created = await input.create({
          ...request,
          externalId: input.externalId,
          config: { ...request.config, ...start.picked },
          message: { text, attachments: input.attachments(), ...(metadata ? { metadata } : {}) },
        });
      } catch (error) {
        start.error = error;
        return null;
      }
      return MessageId.make(start.created.messageId ?? input.externalId);
    },
  });
  switch (outcome.kind) {
    case "empty":
      return outcome;
    case "refused":
      return { kind: "refused", reason: errorText(start.error, outcome.reason) };
    case "sent":
      return { ...outcome, sessionId: start.created!.session.id };
  }
}
