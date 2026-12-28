import type { ErrorType } from "@paddockai/server";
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

/** The name of a session that Paddock started itself, under an external id of its own; null for any other. */
export function paddockSessionName(
  externalId: string | null,
  resolve: M = mFallback,
): string | null {
  if (externalId === "template") return resolve(msg("Template updates"));
  const entry = /^inbox-(.+)$/u.exec(externalId ?? "")?.[1];
  return entry === undefined ? null : resolve(msg`Inbox: ${{ entry }}`);
}

const TURN_FAILURES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    model_unavailable: msg("Model service temporarily unavailable"),
    rate_limited: msg("Usage limit reached"),
    auth_failed: msg("The model provider rejected the credentials"),
    context_too_long: msg("Conversation too long for the model"),
    harness_failed: msg("Agent failed"),
  } satisfies Record<ErrorType, string>),
);

/** What a Paddock turn's failure reason means to the user; null for a reason without a label. */
export function turnFailureLabel(reason: string | null, resolve: M = mFallback): string | null {
  const label = reason === null ? undefined : TURN_FAILURES.get(reason);
  return label === undefined ? null : resolve(label);
}

/** Paddock continues a turn it interrupted, once and on its own, unless the sandbox was lost. */
export function interruptedTurnContinues(reason: string | null): boolean {
  return reason !== "sandbox_lost";
}
