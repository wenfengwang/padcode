// Shared with the client settings form; keep schema code browser-safe.
import { makeProviderSettingsSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * A Paddock provider instance runs one harness in Paddock sessions. The Paddock API key and base
 * URL come from the server's environment (PADDOCK_API_KEY, PADDOCK_BASE_URL), never from settings.
 */
export const PaddockSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    harness: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("claude-code")),
      Schema.annotateKey({
        title: "Harness",
        description: "The Paddock harness this instance runs: claude-code, codex or pi.",
      }),
    ),
  },
  { order: ["harness"] },
);
export type PaddockSettings = typeof PaddockSettings.Type;
