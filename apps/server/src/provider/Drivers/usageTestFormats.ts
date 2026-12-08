import type { TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import { grokUsageFormat } from "../../usage/grokTranscriptUsage.ts";

import { codexUsageFormat } from "./codexUsage.ts";

export const TEST_FORMATS: Record<"codex" | "grok", TranscriptUsageFormat<unknown>> = {
  codex: codexUsageFormat,
  grok: grokUsageFormat,
};
