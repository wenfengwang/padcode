import type { Item, TurnHead } from "@paddockai/client";
import { RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { PaddockTimelineInput, PaddockTimelineNode } from "../paddockTimeline.ts";

const SESSION_START = DateTime.makeUnsafe("2026-12-18T09:30:00.000Z");

function stamp(second: number) {
  const iso = DateTime.formatIso(DateTime.add(SESSION_START, { seconds: second }));
  return { occurredAt: iso, recordedAt: iso };
}

/** An input's or text's id is also its text; `second` counts from the session's start. */
export type PaddockTestStep =
  | readonly [kind: "prompt" | "steer" | "think", id: string, second: number]
  | readonly [
      kind: "text",
      id: string,
      second: number,
      marks?: { readonly phase?: "commentary" | "final_answer"; readonly stopReason?: string },
    ]
  | readonly [kind: "tool", id: string, second: number, state?: "running" | "unfinished"];

export interface PaddockTestTurn {
  readonly id: string;
  readonly state: "running" | "completed" | "stopped";
  readonly start: number;
  readonly end?: number;
  readonly steps: ReadonlyArray<PaddockTestStep>;
}

const TEST_USER = "Wen";

function testItem(turnId: string, step: PaddockTestStep, position: string): Item {
  const [kind, id, second] = step;
  const common = { id, threadId: "main", turnId, at: stamp(second), position };
  switch (step[0]) {
    case "prompt":
    case "steer":
      return {
        ...common,
        kind: "input",
        message: { kind: "user.text", text: id, target: null, reason: null, metadata: {} },
        actor: { kind: "user", id: "usr_1", name: TEST_USER },
        state: "accepted",
        queuedDuringTurn: kind === "steer" ? turnId : null,
        attachments: [],
      } as Item;
    case "think":
      return { ...common, kind: "reasoning", text: id, state: "complete" } as Item;
    case "text":
      return {
        ...common,
        kind: "text",
        text: id,
        state: "complete",
        phase: step[3]?.phase ?? null,
        stopReason: step[3]?.stopReason ?? null,
      } as Item;
    case "tool": {
      const state = step[3] ?? "done";
      return {
        ...common,
        kind: "tool_call",
        tool: "shell",
        rawName: "Bash",
        input: { command: id },
        state,
        result:
          state === "done"
            ? { messageId: `${id}:out`, output: "ok", isError: false, at: stamp(second + 5) }
            : null,
        progress: null,
        spawnedThreadId: null,
        continuedThreadId: null,
      } as Item;
    }
  }
}

export function paddockTestTimeline(
  turns: ReadonlyArray<PaddockTestTurn>,
  harness = "claude-code",
): PaddockTimelineInput {
  let position = 0;
  const next = () => String(++position).padStart(10, "0");
  return {
    sessionId: "ses_test",
    harness,
    threads: new Map(),
    tasks: new Map(),
    nodes: turns.map((spec): PaddockTimelineNode => ({
      kind: "turn",
      turn: {
        id: spec.id,
        threadId: "main",
        generation: 1,
        index: 1,
        origin: "user",
        triggers: null,
        harnessTurnId: null,
        state: spec.state,
        reason: spec.state === "stopped" ? "stopped" : null,
        error: null,
        stats: null,
        results: [],
        stoppedBy: spec.state === "stopped" ? { kind: "user", id: "usr_1", name: TEST_USER } : null,
        startedAt: stamp(spec.start),
        endedAt: spec.state === "running" ? null : stamp(spec.end ?? spec.start + 60),
        position: next(),
      } as TurnHead,
      entries: spec.steps.map((step) => ({ kind: "item", item: testItem(spec.id, step, next()) })),
    })),
  };
}

export function paddockTestLatestRun(turns: ReadonlyArray<PaddockTestTurn>) {
  const latest = turns.at(-1)!;
  const startedAt = stamp(latest.start).occurredAt;
  const running = latest.state === "running";
  return {
    runId: RunId.make(latest.id),
    status: running ? "running" : latest.state === "stopped" ? "interrupted" : "completed",
    startedAt,
    workStartedAt: startedAt,
    completedAt: running ? null : stamp(latest.end ?? latest.start + 60).occurredAt,
  } as const;
}
