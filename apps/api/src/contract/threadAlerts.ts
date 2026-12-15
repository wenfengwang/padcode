import { type M, mFallback, msg } from "gt-i18n";

export type ThreadAlertKind = "completed" | "failed" | "question";

export interface ThreadAlert {
  readonly kind: ThreadAlertKind;
  readonly threadTitle: string | null;
  readonly detail: string | null;
}

/** A thread alert's title and body as push and the apps show it; detail is the reply, error or question. */
export function threadAlertCopy(
  alert: ThreadAlert,
  resolve: M = mFallback,
): { readonly title: string; readonly body: string } {
  return { title: alert.threadTitle ?? "Padcode", body: alertBody(alert, resolve) };
}

function alertBody({ kind, detail }: ThreadAlert, resolve: M): string {
  switch (kind) {
    case "completed":
      return detail ?? resolve(msg("Finished"));
    case "failed":
      return detail === null ? resolve(msg("Failed")) : resolve(msg`Failed: ${{ detail }}`);
    case "question":
      return detail ?? resolve(msg("Waiting for your answer"));
  }
}
