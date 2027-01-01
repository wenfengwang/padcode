// @effect-diagnostics globalTimers:off - Requests are sent outside an Effect runtime.

/**
 * How long a request that only reads may take, its body included. It is longer than the 20 seconds
 * the Padcode API gives the services behind it, so their errors still arrive, and shorter than the
 * 45 seconds the Paddock SDK gives a connection, whose credential is such a request.
 */
const READ_DEADLINE_MS = 30_000;

const onlyReads = (init: RequestInit | undefined) =>
  init?.method === undefined || init.method === "GET";

/**
 * Runs `send`, which must read the whole answer. A request that only reads (a GET, or what `reads`
 * names) is aborted and rejects at the deadline or when the caller's signal aborts, even when the
 * platform's fetch never settles. Any other request is sent as it is.
 */
export function withReadDeadline<A>(
  init: RequestInit | undefined,
  send: (init: RequestInit | undefined) => Promise<A>,
  reads = onlyReads(init),
): Promise<A> {
  if (!reads) return send(init);
  const caller = init?.signal;
  if (caller?.aborted) return Promise.reject(caller.reason);
  return new Promise<A>((resolve, reject) => {
    const controller = new AbortController();
    const end = () => {
      clearTimeout(deadline);
      caller?.removeEventListener("abort", abandon);
    };
    const stop = (reason: unknown) => {
      end();
      reject(reason);
      controller.abort(reason);
    };
    const abandon = () => stop(caller?.reason);
    const deadline = setTimeout(
      () => stop(new Error(`No answer for ${READ_DEADLINE_MS / 1_000} seconds`)),
      READ_DEADLINE_MS,
    );
    caller?.addEventListener("abort", abandon, { once: true });
    send({ ...init, signal: controller.signal })
      .then(resolve, reject)
      .finally(end);
  });
}
