import { describe, expect, it } from "vite-plus/test";

import {
  draftSupportedRuntimeModes,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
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

describe("resolveRuntimeModeOptions", () => {
  it("names and orders the Paddock driver's permission modes its own way", () => {
    const { modes } = resolveCompatibleRuntimeMode("auto", [
      "full-access",
      "auto",
      "auto-accept-edits",
    ]);
    const paddock = resolveRuntimeModeOptions(modes, undefined, undefined, "paddock");
    expect(paddock.map((option) => [option.mode, option.label])).toEqual([
      ["full-access", "Bypass"],
      ["auto", "Auto"],
      ["auto-accept-edits", "Workspace"],
    ]);
    const other = resolveRuntimeModeOptions(modes, undefined, undefined, "codex");
    expect(other.map((option) => option.label)).toEqual([
      "Auto-accept edits",
      "Auto",
      "Full access",
    ]);
  });
});
