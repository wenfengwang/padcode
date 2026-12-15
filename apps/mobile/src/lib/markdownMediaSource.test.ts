import {
  createPaddockResourceUrls,
  OPEN_RESOURCE_GATE,
  isPaddockResource,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mFallback } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";
import { resolveMobileMarkdownMediaSource } from "./markdownMediaSource";

describe("mobile Markdown draft media", () => {
  it("authorizes relative images and videos against the draft directory", () => {
    for (const name of ["diagram.svg", "clip.mp4"]) {
      expect(
        resolveMobileMarkdownMediaSource(`./${name}`, {
          threadId: undefined,
          workspaceRoot: "/project/docs",
          imageEmbed: true,
        }),
      ).toMatchObject({
        access: "environment",
        resource: {
          _tag: "draft-workspace-file",
          cwd: "/project/docs",
          path: `/project/docs/./${name}`,
        },
      });
    }
  });

  it("keeps thread authorization when a thread exists", () => {
    const threadId = ThreadId.make("markdown-thread");
    expect(
      resolveMobileMarkdownMediaSource("image.png", { threadId, workspaceRoot: "/project" }),
    ).toMatchObject({ resource: { _tag: "media-file", threadId, path: "/project/image.png" } });
  });

  it("keeps direct URLs direct and rejects unresolvable or blocked references", () => {
    const input = { threadId: undefined, workspaceRoot: "/project" };
    expect(resolveMobileMarkdownMediaSource("https://example.com/image.png", input)).toMatchObject({
      access: "direct",
      uri: "https://example.com/image.png",
    });
    expect(resolveMobileMarkdownMediaSource("javascript:alert(1)", input)).toBeNull();
    expect(resolveMobileMarkdownMediaSource("image.png", { threadId: undefined })).toBeNull();
  });
});

describe("images in a Markdown file preview", () => {
  const resources = createPaddockResourceUrls({
    paddock: () => {
      throw new Error("no reads in this test");
    },
    gate: OPEN_RESOURCE_GATE,
    sessionCwd: () => "/home/user/workspace/app",
    store: {
      write: async () => ({ url: "", free: () => {} }),
      kept: async () => null,
      keep: async () => ({ url: "", free: () => {} }),
      forget: async () => {},
    },
    maxBytes: 1,
    m: mFallback,
  });
  const agentId = EnvironmentId.make("agt_docs");

  it("reads a relative image from the agent's sandbox, next to the Markdown file", () => {
    for (const threadId of [ThreadId.make("ses_docs"), undefined]) {
      const media = resolveMobileMarkdownMediaSource("img/shot.png", {
        threadId,
        workspaceRoot: "/home/user/workspace/app/docs",
        imageEmbed: true,
      });
      if (media?.access !== "environment") throw new Error("expected a sandbox file");
      expect(isPaddockResource(media.resource)).toBe(true);
      expect(resources.filePath(agentId, media.resource)).toBe(
        "/home/user/workspace/app/docs/img/shot.png",
      );
    }
  });
});
