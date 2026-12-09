import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { paddockAttachmentProblem, paddockSendConfig } from "./paddockSend";

const instanceId = ProviderInstanceId.make("claude-code");
const session = {
  config: { model: "claude-sonnet-5-5", effort: "high", permissionMode: "bypass" },
} as Parameters<typeof paddockSendConfig>[0];

describe("paddockSendConfig", () => {
  it("leaves the session alone when the draft picked nothing", () => {
    expect(paddockSendConfig(session, {})).toBeNull();
  });

  it("sends only the picks that differ from the session's config", () => {
    expect(
      paddockSendConfig(session, {
        modelSelection: {
          instanceId,
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        },
        runtimeMode: "auto-accept-edits",
      }),
    ).toEqual({ model: "claude-opus-5-5", permissionMode: "workspace" });
    expect(
      paddockSendConfig(session, {
        modelSelection: {
          instanceId,
          model: "claude-sonnet-5-5",
          options: [{ id: "effort", value: "max" }],
        },
        runtimeMode: "full-access",
      }),
    ).toEqual({ effort: "max" });
  });
});

describe("paddockAttachmentProblem", () => {
  it("holds a message to Paddock's attachment limits", () => {
    expect(paddockAttachmentProblem([1, 2])).toBeNull();
    expect(paddockAttachmentProblem(Array.from({ length: 11 }, () => 1))).toContain("10");
    expect(paddockAttachmentProblem([21 * 1024 * 1024])).toContain("20 MB");
    expect(paddockAttachmentProblem([15, 15, 5].map((mb) => mb * 1024 * 1024))).toContain("32 MB");
  });
});
