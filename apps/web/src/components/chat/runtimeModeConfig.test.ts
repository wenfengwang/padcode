import { describe, expect, it } from "vite-plus/test";

import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeOptions,
} from "./runtimeModeConfig";

describe("draftSupportedRuntimeModes", () => {
  const editsOnly = {
    instanceId: "fx",
    supportedRuntimeModes: ["auto-accept-edits"],
  } as const;
  const noAuto = {
    instanceId: "muse",
    supportedRuntimeModes: ["auto-accept-edits", "full-access"],
  } as const;
  const everyMode = { instanceId: "codex" };
  const providers = [editsOnly, noAuto, everyMode];

  it.each([
    { label: "one provider that supports it", selections: [editsOnly, noAuto] },
    { label: "a provider that reports no modes", selections: [editsOnly, everyMode] },
  ])("shows Full access when a multi-model draft includes $label", ({ selections }) => {
    const modes = draftSupportedRuntimeModes(
      editsOnly.supportedRuntimeModes,
      selections,
      providers,
    );
    expect(resolveCompatibleRuntimeMode("full-access", modes).mode).toBe("full-access");
  });

  it("falls back only when no selected provider can run the mode", () => {
    const modes = draftSupportedRuntimeModes(undefined, [editsOnly, noAuto], providers);
    expect(resolveCompatibleRuntimeMode("auto", modes).mode).toBe("auto-accept-edits");
  });
});

describe("resolveCompatibleRuntimeMode", () => {
  it("never offers approval-required and shows a thread in it as the most restrictive mode", () => {
    const { modes, mode } = resolveCompatibleRuntimeMode("approval-required", undefined);
    expect(modes).toEqual(["auto-accept-edits", "auto", "full-access"]);
    expect(mode).toBe("auto-accept-edits");
  });
});

describe("draftRuntimeModeLimitsInstance", () => {
  const claude = { instanceId: "claude" };
  const codex = { instanceId: "codex" };

  it.each([
    { label: "no multi-model selection", selections: null, expected: "active" },
    { label: "an empty multi-model selection", selections: [], expected: "active" },
    { label: "one selected model", selections: [claude], expected: "claude" },
    { label: "models that share one provider", selections: [claude, claude], expected: "claude" },
    { label: "models on different providers", selections: [claude, codex], expected: undefined },
  ])("checks the limits of the provider every thread uses: $label", ({ selections, expected }) => {
    expect(draftRuntimeModeLimitsInstance("active", selections)).toBe(expected);
  });
});

describe("resolveRuntimeModeOptions", () => {
  it("keeps a mode the provider cannot run in this folder listed, disabled with the reason", () => {
    const options = resolveRuntimeModeOptions(runtimeModeOptions, undefined, undefined, [
      { mode: "auto", reason: "project-settings" },
    ]);
    expect(options.map((option) => [option.mode, option.disabledReason])).toEqual([
      ["auto-accept-edits", undefined],
      ["auto", "This workspace's Claude settings turn auto mode off."],
      ["full-access", undefined],
    ]);
  });

  it("names and orders the Paddock driver's permission modes its own way", () => {
    const { modes } = resolveCompatibleRuntimeMode("auto", [
      "full-access",
      "auto",
      "auto-accept-edits",
    ]);
    const paddock = resolveRuntimeModeOptions(modes, undefined, undefined, undefined, "paddock");
    expect(paddock.map((option) => [option.mode, option.label])).toEqual([
      ["full-access", "Bypass"],
      ["auto", "Auto"],
      ["auto-accept-edits", "Workspace"],
    ]);
    const other = resolveRuntimeModeOptions(modes, undefined, undefined, undefined, "codex");
    expect(other.map((option) => option.label)).toEqual([
      "Auto-accept edits",
      "Auto",
      "Full access",
    ]);
  });
});
