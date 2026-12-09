import type { Session } from "@paddockai/client";
import {
  paddockModelConfig,
  paddockPermissionMode,
} from "@t3tools/client-runtime/paddock-session-config";
import type { ModelSelection, RuntimeMode } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../i18n/messages";

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export function paddockAttachmentProblem(sizes: ReadonlyArray<number>): string | null {
  if (sizes.length > MAX_ATTACHMENTS) return m(msg("Attach at most 10 files to one message."));
  if (sizes.some((size) => size > MAX_ATTACHMENT_BYTES)) {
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
