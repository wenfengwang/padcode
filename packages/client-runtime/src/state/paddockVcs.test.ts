import { ThreadId } from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkCreatedPullRequest } from "./paddockVcs.ts";

describe("linkCreatedPullRequest", () => {
  it("links the pull request an app action opened as one the thread created", async () => {
    const update = vi.fn((_patch: unknown) => Promise.resolve({}));
    const session = vi.fn((_id: string) => ({ update }));
    await linkCreatedPullRequest(
      { session } as never,
      ThreadId.make("ses_1"),
      "https://github.com/acme/app/pull/7",
    );
    await linkCreatedPullRequest({ session } as never, ThreadId.make("ses_1"), "not a link");
    expect(session.mock.calls).toEqual([["ses_1"]]);
    expect(update.mock.calls).toEqual([
      [
        {
          metadata: {
            [pullRequestMetadataKey("github.com/acme/app#7")]: {
              url: "https://github.com/acme/app/pull/7",
              source: "created",
              linkedAt: expect.any(String),
            },
          },
        },
      ],
    ]);
  });
});
