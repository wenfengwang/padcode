import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { toPadcodeApiError } from "../../padcodeApi";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function apiFailureMessage(result: AsyncResult.AsyncResult<unknown, unknown>) {
  return AsyncResult.isFailure(result)
    ? toPadcodeApiError(Cause.squash(result.cause)).message
    : null;
}

export function toastApiError(title: string, cause: unknown) {
  toastManager.add(
    stackedThreadToast({ type: "error", title, description: toPadcodeApiError(cause).message }),
  );
}
