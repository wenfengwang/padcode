import * as Schema from "effect/Schema";

/** A Paddock API call failed; `code` is Paddock's error code when the API answered. */
export class PaddockApiError extends Schema.TaggedError<PaddockApiError>()("PaddockApiError", {
  operation: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const cause = this.cause as { message?: unknown } | undefined;
    return `Paddock ${this.operation} failed${this.code ? ` (${this.code})` : ""}${
      typeof cause?.message === "string" ? `: ${cause.message}` : ""
    }.`;
  }
}

export const toPaddockApiError = (operation: string) => (cause: unknown) => {
  const code = (cause as { code?: unknown } | null)?.code;
  return new PaddockApiError({
    operation,
    ...(typeof code === "string" ? { code } : {}),
    cause,
  });
};
