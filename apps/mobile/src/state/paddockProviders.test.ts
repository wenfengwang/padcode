import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { canUploadComposerAttachment } from "../lib/composerAttachmentUploadQueue";

vi.mock("./paddockClient", () => ({ readPaddockClient: vi.fn() }));
vi.mock("../padcodeApi", () => ({ fetchModels: vi.fn(), toPadcodeApiError: vi.fn() }));

const { paddockServerConfig } = await import("./paddockProviders");

describe("paddockServerConfig", () => {
  const config = paddockServerConfig({
    environmentId: EnvironmentId.make("agt-1"),
    label: "Sandbox",
    providers: [
      {
        instanceId: ProviderInstanceId.make("claude-code"),
        slashCommands: [{ name: "review" }],
      } as never,
    ],
  });

  it("carries the agent and its harness's provider for the composer", () => {
    expect(config.environment.environmentId).toBe("agt-1");
    expect(config.environment.label).toBe("Sandbox");
    expect(config.providers.map((provider) => provider.instanceId)).toEqual(["claude-code"]);
  });

  it("sends attachments with the message instead of uploading them first", () => {
    expect(
      canUploadComposerAttachment(
        {
          id: "a",
          type: "image",
          name: "a.png",
          mimeType: "image/png",
          sizeBytes: 1,
          previewUri: "file:///a.png",
        },
        config,
      ),
    ).toBe(false);
  });
});
