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
      marks?: {
        readonly phase?: "commentary" | "final_answer";
        readonly stopReason?: string;
        readonly result?: boolean;
        readonly state?: "unfinished";
      },
    ]
  | readonly [kind: "tool", id: string, second: number, state?: "running" | "unfinished"];

export interface PaddockTestTurn {
  readonly id: string;
  readonly state: "running" | "completed" | "stopped";
  readonly start: number;
  readonly end?: number;
  readonly steps: ReadonlyArray<PaddockTestStep>;
}

export const steeredProgress: PaddockTestStep[] = [
  [
    "text",
    "我先把导入入口和表格校验分开看。现在看到的是一条提示被重复展示，但触发这个提示的两处调用看起来并不相同，得沿着事件接收、任务创建以及结果展示的顺序对一下，先确认每一次点击到底交给了哪个处理函数，以及它来自哪个页面。",
    135,
  ],
  ["tool", "rg onImport", 140],
  [
    "text",
    "入口已经确认只有一个，现在需要核对上传成功之后的处理。这里既有一个等待完成的回调，也有表格数据变化时触发的订阅，两条路径都能碰到提示组件。我会再读一下它们的依赖，看看同一个任务在这两条路径上的状态是否完全一致，以及是否在刷新之后重新执行。",
    165,
  ],
  ["tool", "rg onSuccess", 170],
  [
    "text",
    "现在有了两个时间点，文件写入和统计更新之间还有一个很短的空档，这段时间里会先显示旧的统计值。我还要核对一下本地缓存，判断第一次写入的值有没有机会在这里被旧数据替换。\n\n接下来会用相同的表格分别跑一次全新导入和覆盖导入，把两条调用路径的执行先后和得到的结果对照起来看。",
    205,
  ],
  ["tool", "pnpm test import", 210],
  [
    "text",
    "我把这次的检查分成两部分，先看正常导入能不能走完整条路径，再看主动取消时已经发出去的请求会如何收尾。现有的测试有几处依赖固定的执行顺序，我还在确认这是不是让重复提示偶尔漏掉的原因。\n\n1. 先跑一轮连续导入，把每个任务的状态变化按原来的顺序放在一起。\n2. 然后再跑取消后重试的情况，确认旧请求返回时不会把新任务的导入提示清掉。",
    245,
  ],
  ["tool", "pnpm test retry", 250],
];

export const importAnswer = [
  "重复提示来自两个独立的完成通知，不是同一份表格上传了两次。导入结束时，上传组件根据请求成功的返回值弹出一次提示；统计订阅收到表格变化时，又把刷新成功当成导入成功，弹出了第二次提示。刷新页面后只有后一个订阅还在，所以你偶尔也会在没有手动导入时看到它。",
  "1. 现在只有持有导入任务的页面可以发出成功提示。统计订阅仍然刷新行数，但不再提示，其他打开了这张表的窗口也不会跟着弹出通知。",
  "2. 覆盖导入和全新导入共用这一条完成路径。取消后重试时，即使前一次请求更晚返回，也只更新对应的任务，不会覆盖新任务的结果。",
  "3. 我分别在正常导入、连续导入和取消重试三种情况下复现并验证了改动，又用两份不同的表格交叉验证了任务不会串到一起。每次成功的任务都只会看到一次提示，失败和取消的任务不会显示成功。",
  "这次只改了通知的触发位置，没有改表格校验和数据写入。之前已经导入的记录不需要重做。",
].join("\n\n");

export const decisionBeforeSteer =
  "The two options differ in who owns the import job. With the first, every open tab polls separately and shows its own completion notice. With the second, one worker owns the job and the tabs only refresh their tables.\n\nWe'll keep a single worker and one notification per job. Retrying a cancelled job still incurs another upload, so I'll document that trade-off and ask a second reviewer to check cancellation.";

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
        state: step[3]?.state ?? "complete",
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
    nodes: turns.map((spec): PaddockTimelineNode => {
      const start = next();
      const results: TurnHead["results"] = [];
      const entries = spec.steps.map((step) => {
        const item = testItem(spec.id, step, next());
        if (step[0] === "text" && step[3]?.result) {
          results.push({
            id: `${item.id}:result`,
            text: step[1],
            subtype: "success",
            isError: false,
            usage: null,
            costUsd: null,
            durationMs: null,
            at: stamp(step[2]),
            position: next(),
          });
        }
        return { kind: "item" as const, item };
      });
      return {
        kind: "turn",
        entries,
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
          results,
          stoppedBy:
            spec.state === "stopped" ? { kind: "user", id: "usr_1", name: TEST_USER } : null,
          startedAt: stamp(spec.start),
          endedAt: spec.state === "running" ? null : stamp(spec.end ?? spec.start + 60),
          position: start,
        } as TurnHead,
      };
    }),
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
