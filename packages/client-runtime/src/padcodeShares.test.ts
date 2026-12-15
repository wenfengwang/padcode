import type { Share } from "@t3tools/padcode-api/contract/shares";
import { describe, expect, it } from "vite-plus/test";

import { createPadcodeShares } from "./padcodeShares.ts";

const share = (id: string): Share => ({
  id,
  agentId: "agt_1",
  sessionId: "ses_1",
  allowSend: false,
  createdAt: "2026-12-15T10:00:00.000Z",
  expiresAt: "2026-12-16T10:00:00.000Z",
  url: `https://padcode.test/guest#${id}`,
});

/** A Padcode API that keeps the session's live links, newest first, and records each call. */
function fakeApi(live: string[], failRevoke: ReadonlySet<string> = new Set()) {
  const calls: string[] = [];
  let next = 0;
  const request = async <A>(path: string, init?: RequestInit): Promise<A> => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
    if (method === "GET") return { data: live.map(share) } as A;
    if (method === "POST") {
      const id = `shr_new${(next += 1)}`;
      live.unshift(id);
      return share(id) as A;
    }
    const id = decodeURIComponent(path.slice("/shares/".length));
    if (failRevoke.has(id)) throw new Error(`could not revoke ${id}`);
    live.splice(live.indexOf(id), 1);
    return undefined as A;
  };
  return { calls, live, shares: createPadcodeShares(request) };
}

describe("createPadcodeShares", () => {
  it("lists, creates and revokes a session's links through /shares", async () => {
    const { calls, shares } = fakeApi(["shr_a"]);
    expect((await shares.list("ses 1")).map((each) => each.id)).toEqual(["shr_a"]);
    expect((await shares.create({ sessionId: "ses_1" })).url).toBe(
      "https://padcode.test/guest#shr_new1",
    );
    await shares.revoke("shr_a");
    expect(calls).toEqual([
      "GET /shares?sessionId=ses%201",
      'POST /shares {"sessionId":"ses_1"}',
      "DELETE /shares/shr_a",
    ]);
  });

  it("replaces the session's link: a new read-only one, then the old ones stop", async () => {
    const { calls, live, shares } = fakeApi(["shr_b", "shr_a"]);
    const share = await shares.replace("ses_1");
    expect(share.id).toBe("shr_new1");
    expect(share.allowSend).toBe(false);
    expect(live).toEqual(["shr_new1"]);
    expect(calls.slice(0, 2)).toEqual([
      "GET /shares?sessionId=ses_1",
      'POST /shares {"sessionId":"ses_1"}',
    ]);
  });

  it("makes the first link of a session without revoking anything", async () => {
    const { calls, live, shares } = fakeApi([]);
    await shares.replace("ses_1");
    expect(live).toEqual(["shr_new1"]);
    expect(calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
  });

  it("rejects when an old link could not be stopped, and doing it again leaves one link", async () => {
    const failing = new Set(["shr_a"]);
    const { live, shares } = fakeApi(["shr_a"], failing);
    await expect(shares.replace("ses_1")).rejects.toThrow("could not revoke shr_a");
    expect(live).toEqual(["shr_new1", "shr_a"]);
    failing.clear();
    await shares.replace("ses_1");
    expect(live).toEqual(["shr_new2"]);
  });
});
