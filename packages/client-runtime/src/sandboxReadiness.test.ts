import { PaddockError } from "@paddockai/client";
import { describe, expect, it } from "vite-plus/test";

import { isSandboxNotReady, untilSandboxAwake, whenSandboxReady } from "./sandboxReadiness.ts";

const refused = new PaddockError({
  status: 403,
  code: "forbidden",
  reason: "sandbox_refused",
  message: "The Builder plan runs at most 2 sandboxes of Paddock Cloud at a time.",
});
const sleeping = new PaddockError({
  status: 503,
  code: "unavailable",
  reason: "provider_unreachable",
  message: "the sandbox did not wake; retry later",
});
const disconnected = new PaddockError({
  status: 503,
  code: "unavailable",
  reason: "disconnected",
  message: "the sandbox cannot be reached",
});
const forbidden = new PaddockError({ status: 403, code: "forbidden", message: "no grant" });
const missing = new PaddockError({ status: 404, code: "not_found", message: "no file" });

describe("isSandboxNotReady", () => {
  it("recognizes a refused or unwoken sandbox from Paddock", () => {
    expect(isSandboxNotReady(refused)).toBe(true);
    expect(isSandboxNotReady(sleeping)).toBe(true);
  });

  it("recognizes the Padcode API's pass-through of those errors", () => {
    expect(isSandboxNotReady({ status: 403, code: "sandbox_refused", message: "plan" })).toBe(true);
    expect(isSandboxNotReady({ status: 503, code: "sleeping", message: "asleep" })).toBe(true);
    expect(isSandboxNotReady({ status: 502, code: "paddock_unavailable", message: "x" })).toBe(
      false,
    );
  });

  it("follows wrapped causes", () => {
    expect(isSandboxNotReady(new Error("read failed", { cause: refused }))).toBe(true);
  });

  it("leaves other errors alone, including a lost connection to an awake sandbox", () => {
    expect(isSandboxNotReady(disconnected)).toBe(false);
    expect(isSandboxNotReady(forbidden)).toBe(false);
    expect(isSandboxNotReady(missing)).toBe(false);
    expect(isSandboxNotReady(new Error("boom"))).toBe(false);
    expect(isSandboxNotReady(null)).toBe(false);
  });
});

describe("whenSandboxReady", () => {
  it("runs the read again while the sandbox is not ready", async () => {
    let calls = 0;
    const result = await whenSandboxReady(
      async () => {
        calls += 1;
        if (calls < 3) throw refused;
        return "ok";
      },
      undefined,
      [0, 0, 0],
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up with the last error once the pauses run out", async () => {
    let calls = 0;
    await expect(
      whenSandboxReady(
        async () => {
          calls += 1;
          throw sleeping;
        },
        undefined,
        [0, 0],
      ),
    ).rejects.toBe(sleeping);
    expect(calls).toBe(3);
  });

  it("does not repeat other failures", async () => {
    let calls = 0;
    await expect(
      whenSandboxReady(
        async () => {
          calls += 1;
          throw missing;
        },
        undefined,
        [0, 0],
      ),
    ).rejects.toBe(missing);
    expect(calls).toBe(1);
  });

  it("stops waiting when aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = whenSandboxReady(
      async () => {
        calls += 1;
        controller.abort(new Error("unmounted"));
        throw refused;
      },
      controller.signal,
      [60_000],
    );
    await expect(pending).rejects.toBe(refused);
    expect(calls).toBe(1);
  });
});

describe("untilSandboxAwake", () => {
  it("asks for the state until the sandbox is awake", async () => {
    const states = ["sleeping", "sleeping", "awake"];
    let asked = 0;
    await untilSandboxAwake(async () => states[asked++] ?? "awake", undefined, [0, 0]);
    expect(asked).toBe(3);
  });

  it("stops asking when aborted", async () => {
    const controller = new AbortController();
    const pending = untilSandboxAwake(
      async () => {
        controller.abort(new Error("unmounted"));
        return "sleeping";
      },
      controller.signal,
      [60_000],
    );
    await expect(pending).rejects.toThrow("unmounted");
  });
});
