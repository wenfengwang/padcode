import type { Session } from "@paddockai/client";
import { paddockThreadShell } from "@t3tools/client-runtime/paddock-sessions";
import {
  presentThreadShell,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import {
  nextThreadAnnouncement,
  type ThreadAnnouncementMemory,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { EnvironmentId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nextThreadActivitySnapshot,
  type ThreadActivityInput,
  type ThreadActivityMemory,
} from "./threadStatusAnnouncement";

const run = RunId.make("run-1");

/** A frame of a working turn: what the question card shows and what the shell holds. */
function frame(card: string | null, shell: string | null): ThreadActivityInput {
  return {
    approvalRequestId: null,
    userInputRequestId: card,
    shellRequestId: shell,
    shellPendingUserInput: shell !== null,
    working: true,
    followUps: "none",
    run: { runId: run, status: "running" },
  };
}

const idle: ThreadActivityInput = { ...frame(null, null), working: false, run: null };
const done: ThreadActivityInput = {
  ...frame(null, null),
  working: false,
  run: { runId: run, status: "completed" },
};

function announcements(frames: ReadonlyArray<ThreadActivityInput>): ReadonlyArray<string | null> {
  let activity: ThreadActivityMemory | null = null;
  let memory: ThreadAnnouncementMemory | null = null;
  return frames.map((input) => {
    activity = nextThreadActivitySnapshot(activity, input);
    const next = nextThreadAnnouncement(memory, activity.snapshot);
    memory = next.memory;
    return next.announcement;
  });
}

describe("nextThreadActivitySnapshot", () => {
  it("says each question once while the card and the shell catch up at different times", () => {
    expect(
      announcements([
        idle,
        frame(null, null),
        // The card shows question A before the shell has it.
        frame("a", null),
        frame("a", "a"),
        // Answered: the card hides A at once, the shell still holds it.
        frame(null, "a"),
        // Question B reaches the card while the shell still holds A, and is answered before the shell has B.
        frame("b", "a"),
        frame(null, "a"),
        frame(null, "b"),
        frame(null, null),
        // A secret request shows only in the shell.
        frame(null, "secret"),
        frame(null, null),
        done,
      ]),
    ).toEqual([
      null,
      "Working",
      "Needs your input",
      null,
      null,
      "Needs your input",
      null,
      null,
      null,
      "Needs your input",
      null,
      "Done",
    ]);
  });
});

describe("an agent thread's announcements", () => {
  const turn = (state: string, endedAt: string | null, reason: string | null = null) =>
    ({
      id: "trn_1",
      state,
      reason,
      startedAt: { occurredAt: "2026-12-15T10:01:00.000Z", recordedAt: null },
      endedAt: endedAt === null ? null : { occurredAt: endedAt, recordedAt: null },
    }) as NonNullable<Session["summary"]["lastTurn"]>;
  const session = (summary: Partial<Session["summary"]>) =>
    ({
      id: "ses_1",
      agentId: "agt_1",
      harness: "claude-code",
      cwd: null,
      metadata: {},
      config: { model: null, effort: null, permissionMode: null },
      createdAt: "2026-12-15T10:00:00.000Z",
      deleted: false,
      summary: {
        running: false,
        lastTurn: null,
        queued: 0,
        pendingQuestions: [],
        background: { threads: [], tasks: [] },
        lastActivityAt: "2026-12-15T10:00:00.000Z",
        ...summary,
      },
    }) as unknown as Session;
  // What the thread screen passes for the open thread: its listed shell's work and latest run.
  const frameOf = (summary: Partial<Session["summary"]>): ThreadActivityInput => {
    const shell = presentThreadShell(
      EnvironmentId.make("agt_1"),
      paddockThreadShell(session(summary)),
    );
    return {
      approvalRequestId: null,
      userInputRequestId: null,
      shellRequestId: shell.source.pendingRuntimeRequest?.id ?? null,
      shellPendingUserInput: shell.hasPendingUserInput === true,
      working: resolveThreadWorkingStartedAt({ runtime: shell.runtime }) !== null,
      followUps: "none",
      run: shell.latestRun,
    };
  };

  it("says Done or Failed when the session's turn ends", () => {
    const running = frameOf({ running: true, lastTurn: turn("running", null) });
    expect(
      announcements([
        frameOf({}),
        running,
        frameOf({ lastTurn: turn("completed", "2026-12-15T10:02:00.000Z") }),
      ]),
    ).toEqual([null, "Working", "Done"]);
    expect(
      announcements([
        frameOf({}),
        running,
        frameOf({ lastTurn: turn("failed", "2026-12-15T10:02:00.000Z", "harness_failed") }),
      ]),
    ).toEqual([null, "Working", "Failed"]);
  });
});
