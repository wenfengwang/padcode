import type { Model } from "@paddockai/client";

export function paddockTestModel(
  name: string,
  provider: string,
  scope: Model["scope"] = "deployment",
): Model {
  return {
    name,
    provider,
    scope,
    contextWindow: null,
    maxInputTokens: null,
    maxOutputTokens: null,
    efforts: null,
    defaultEffort: null,
    speeds: null,
    harnesses: ["claude-code", "codex", "pi", "native"],
  };
}
