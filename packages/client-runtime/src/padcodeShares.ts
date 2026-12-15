import type { CreateShare, Share } from "@t3tools/padcode-api/contract/shares";

/** A Padcode API call as an app sends it: its own base URL and credentials, JSON back. */
export type PadcodeApiRequest = <A>(path: string, init?: RequestInit) => Promise<A>;

/** The Padcode API's guest links (`/shares`) on the signed-in user's sessions. */
export function createPadcodeShares(request: PadcodeApiRequest) {
  /** The session's links that still work, newest first. */
  const list = async (sessionId: string): Promise<ReadonlyArray<Share>> =>
    (
      await request<{ readonly data: ReadonlyArray<Share> }>(
        `/shares?sessionId=${encodeURIComponent(sessionId)}`,
      )
    ).data;
  const create = (input: CreateShare): Promise<Share> =>
    request<Share>("/shares", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  const revoke = (shareId: string): Promise<void> =>
    request<void>(`/shares/${encodeURIComponent(shareId)}`, { method: "DELETE" });
  /**
   * A session's one read-only link, made anew: a new link first, then every link the session had
   * before stops working. It rejects when an old link could not be stopped; doing it again leaves
   * one link.
   */
  const replace = async (sessionId: string): Promise<Share> => {
    const previous = await list(sessionId);
    const share = await create({ sessionId });
    await Promise.all(previous.map((each) => revoke(each.id)));
    return share;
  };
  return { list, create, revoke, replace };
}
