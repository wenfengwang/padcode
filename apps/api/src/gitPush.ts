import type { ExecEvent } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Auth from "./auth.ts";
import {
  GIT_ENV,
  gitFailureReason,
  type GitPushEvent,
  type GitPushRequest,
} from "./contract/git.ts";
import { ApiError } from "./http.ts";
import { call } from "./paddock.ts";
import { serverAccess } from "./servers.ts";

const LIMIT = 1024 * 1024;
const decodeTrace = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function pushEvents() {
  let sid: string | undefined;
  let child: number | undefined;
  let pending: string | null = "";
  let stderr = "";

  function trace(line: string): GitPushEvent[] {
    const record = decodeTrace(line);
    if (Option.isNone(record)) return [];
    const { event, sid: session, child_id: id, child_class, hook_name, code, t_rel } = record.value;
    if (event === "version" && typeof session === "string") sid ??= session;
    if (!sid || sid !== session || typeof id !== "number" || !Number.isInteger(id)) return [];
    if (
      event === "child_start" &&
      child_class === "hook" &&
      hook_name === "pre-push" &&
      child === undefined
    ) {
      child = id;
      return [{ kind: "hook_started", hookName: "pre-push" }];
    }
    if (event !== "child_exit" || id !== child) return [];
    child = undefined;
    return [
      {
        kind: "hook_finished",
        hookName: "pre-push",
        exitCode: typeof code === "number" && Number.isInteger(code) ? code : null,
        durationMs: typeof t_rel === "number" && t_rel >= 0 ? Math.round(t_rel * 1000) : null,
      },
    ];
  }

  return (frame: ExecEvent): GitPushEvent[] => {
    if (frame.kind === "exit") {
      const exitCode = Number.isInteger(frame.exitCode) ? frame.exitCode : null;
      const reason = exitCode ? gitFailureReason(stderr) : undefined;
      return [
        {
          kind: "exit",
          exitCode,
          signal: frame.signal === "SIGKILL" ? "SIGKILL" : null,
          ...(reason ? { reason } : {}),
        },
      ];
    }
    if (frame.kind === "stderr") {
      stderr += frame.data.slice(0, LIMIT - stderr.length);
      return [];
    }
    const lines = frame.data.split("\n");
    if (pending !== null) lines[0] = pending + lines[0];
    else if (lines.length === 1) return [];
    else lines.shift();
    pending = lines.pop()!;
    if (pending.length > LIMIT) pending = null;
    return lines.flatMap(trace);
  };
}

export const push = Effect.fn("Git.push")(function* (
  agentId: string,
  { cwd, upstream }: GitPushRequest,
) {
  const { owner } = yield* serverAccess((yield* Auth.CurrentUser).userId, agentId);
  const args = upstream
    ? ["--set-upstream", "--", upstream.remote, `HEAD:refs/heads/${upstream.branch}`]
    : [];
  // Only Trace2 writes to the SDK's stdout. Hook stdout is discarded; stderr is used only for classification.
  const command = [
    "sh",
    "-c",
    'GIT_TRACE2_EVENT=3 exec git push --quiet "$@" 3>&1 >/dev/null',
    "sh",
    ...args,
  ];
  const stream = yield* Effect.acquireRelease(
    Effect.sync(() =>
      owner.paddock.agent(agentId).exec.stream({ command, cwd, env: GIT_ENV, timeoutSeconds: 300 }),
    ),
    (running) => Effect.sync(() => running.close()),
  );
  // Check for sandbox errors before sending HTTP 200. The request scope owns the exec through the last frame.
  const iterator = stream[Symbol.asyncIterator]();
  const first = yield* call(() => iterator.next()).pipe(
    Effect.catchIf(
      (error) => error.status === 404,
      () =>
        Effect.fail(
          new ApiError({
            status: 404,
            code: "command_not_found",
            message: "The sandbox cannot run git push",
          }),
        ),
    ),
  );
  const incomplete = new ApiError({
    status: 502,
    code: "push_incomplete",
    message: "Git push ended without an exit status.",
  });
  if (first.done) return yield* incomplete;
  const rest = Stream.fromAsyncIterable(
    { [Symbol.asyncIterator]: () => iterator },
    () => incomplete,
  );
  return Stream.concat(Stream.succeed(first.value), rest).pipe(
    Stream.map(pushEvents()),
    Stream.flattenIterable,
    Stream.map((event) => JSON.stringify(event) + "\n"),
    Stream.encodeText,
  );
});
