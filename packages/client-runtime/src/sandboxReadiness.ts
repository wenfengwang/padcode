// @effect-diagnostics globalTimers:off - Promise-based pauses between SDK calls, outside an Effect runtime.
import { PaddockError } from "@paddockai/client";

const NOT_READY_REASONS = new Set(["sandbox_refused", "sleeping", "provider_unreachable"]);

const SANDBOX_WAIT_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
const SANDBOX_POLL_MAX_MS = 30_000;

function readinessFields(cause: unknown): { status: unknown; reason: unknown } | null {
  if (PaddockError.is(cause)) return { status: cause.status, reason: cause.reason };
  if (typeof cause === "object" && cause !== null && "status" in cause && "code" in cause)
    return { status: cause.status, reason: cause.code };
  return null;
}

/**
 * A sandbox call that did not run because the sandbox is not awake: the deployment refused to
 * start it (403 `sandbox_refused`, e.g. a plan's sandbox limit) or it did not wake (503
 * `sleeping` / `provider_unreachable`). Nothing ran in the sandbox, so the call may be repeated.
 * Padcode API errors carry Paddock's reason as their `code`.
 */
export function isSandboxNotReady(cause: unknown): boolean {
  for (let current = cause, depth = 0; current != null && depth < 4; depth++) {
    const fields = readinessFields(current);
    if (
      fields !== null &&
      (fields.status === 403 || fields.status === 503) &&
      typeof fields.reason === "string" &&
      NOT_READY_REASONS.has(fields.reason)
    )
      return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs a background read of an agent's sandbox, and while the sandbox is not awake (see
 * `isSandboxNotReady`) runs it again after a growing pause, about two minutes in all; then the
 * last error stands. Only for reads: a user's command should show the refusal at once.
 */
export async function whenSandboxReady<A>(
  run: (signal: AbortSignal | undefined) => Promise<A>,
  signal?: AbortSignal,
  delays: ReadonlyArray<number> = SANDBOX_WAIT_DELAYS_MS,
): Promise<A> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(signal);
    } catch (cause) {
      const pause = delays[attempt];
      if (pause === undefined || !isSandboxNotReady(cause) || signal?.aborted) throw cause;
      await delay(pause, signal);
    }
  }
}

/**
 * Resolves once the agent's sandbox is awake, asking for the agent's state (which never wakes the
 * sandbox) after a growing pause, at most every 30 s, until `signal` aborts.
 */
export async function untilSandboxAwake(
  sandboxState: (signal: AbortSignal | undefined) => Promise<string>,
  signal?: AbortSignal,
  delays: ReadonlyArray<number> = SANDBOX_WAIT_DELAYS_MS,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    if ((await sandboxState(signal)) === "awake") return;
    await delay(delays[attempt] ?? SANDBOX_POLL_MAX_MS, signal);
  }
}
