import type { Session } from "@paddockai/client";
import { ProjectId } from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { describe, expect, it } from "vite-plus/test";

import { paddockLinkedThreads } from "./paddockPullRequestAtoms.ts";

const link = (number: number, linkedAt: string) => ({
  [pullRequestMetadataKey(`github.com/acme/app#${number}`)]: {
    url: `https://github.com/acme/app/pull/${number}`,
    source: "manual",
    linkedAt,
  },
});

const session = (id: string, metadata: Record<string, unknown>) =>
  ({
    id,
    cwd: null,
    deleted: false,
    metadata: { title: id, ...metadata },
    summary: { lastActivityAt: "2026-12-15T00:00:00.000Z" },
  }) as unknown as Session;

describe("paddockLinkedThreads", () => {
  it("finds every thread that links the pull request, whichever of its links it is", () => {
    const sessions = [
      session("ses_first", link(7, "2026-12-10T00:00:00.000Z")),
      session("ses_second", {
        ...link(6, "2026-12-09T00:00:00.000Z"),
        ...link(7, "2026-12-10T00:00:00.000Z"),
      }),
      session("ses_other", link(6, "2026-12-09T00:00:00.000Z")),
    ];
    expect(
      paddockLinkedThreads(sessions, {
        projectId: ProjectId.make("/home/user/workspace/app"),
        repository: "acme/app",
        number: 7,
      }).map((thread) => thread.id),
    ).toEqual(["ses_first", "ses_second"]);
  });
});
