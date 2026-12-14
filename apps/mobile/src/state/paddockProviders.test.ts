import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { canUploadComposerAttachment } from "../lib/composerAttachmentUploadQueue";

vi.mock("./paddockClient", () => ({ readPaddockClient: vi.fn() }));

const { harnessModelsAtom, paddockServerConfig } = await import("./paddockProviders");
const { readPaddockClient } = await import("./paddockClient");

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
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      favorites: [{ provider: ProviderInstanceId.make("claude-code"), model: "claude-opus-5-5" }],
    },
  });

  it("carries the agent and its harness's provider for the composer", () => {
    expect(config.environment.environmentId).toBe("agt-1");
    expect(config.environment.label).toBe("Sandbox");
    expect(config.providers.map((provider) => provider.instanceId)).toEqual(["claude-code"]);
  });

  it("carries the user's model choices as its settings", () => {
    expect(config.settings.favorites).toEqual([
      { provider: "claude-code", model: "claude-opus-5-5" },
    ]);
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

describe("harnessModelsAtom", () => {
  it("reads the models of the thread's own agent and harness", async () => {
    const reads: Array<readonly [string, string]> = [];
    vi.mocked(readPaddockClient).mockReturnValue({
      agent: (agentId: string) => ({
        models: ({ harness }: { readonly harness: string }) => ({
          all: async () => {
            reads.push([agentId, harness]);
            return [{ id: `${agentId}/${harness}` }];
          },
        }),
      }),
    } as never);
    const registry = AtomRegistry.make();
    const first = harnessModelsAtom(EnvironmentId.make("agt-1"), "claude-code");
    const second = harnessModelsAtom(EnvironmentId.make("agt-2"), "codex");
    registry.mount(first);
    registry.mount(second);
    try {
      await vi.waitFor(() => {
        expect(AsyncResult.isSuccess(registry.get(first))).toBe(true);
        expect(AsyncResult.isSuccess(registry.get(second))).toBe(true);
      });
      const models = (atom: typeof first) => {
        const result = registry.get(atom);
        return AsyncResult.isSuccess(result) ? result.value.models : [];
      };
      expect(models(first)).toEqual([{ id: "agt-1/claude-code" }]);
      expect(models(second)).toEqual([{ id: "agt-2/codex" }]);
      expect(reads).toEqual([
        ["agt-1", "claude-code"],
        ["agt-2", "codex"],
      ]);
    } finally {
      registry.dispose();
    }
  });
});
