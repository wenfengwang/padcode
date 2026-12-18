import type { Item, Session, SessionSnapshot, Turn, TurnPage } from "@paddockai/client";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import { AGENT_MAX_ATTACHMENT_BYTES } from "./agents/capabilities.ts";
import {
  paddockThreadTranscript,
  readPaddockThreadTranscript,
  ThreadTranscriptTooLargeError,
} from "./paddockTranscript.ts";

/** A claude-code session recorded from a local Paddock, titled "rb-f3 fixture". */
const snapshot = recorded as unknown as SessionSnapshot;
const session = recorded as unknown as Session;
const [recordedTurn] = snapshot.turns as [Turn];

const page = (turns: ReadonlyArray<Turn>, items: ReadonlyArray<Item> = []): TurnPage => ({
  turns: [...turns],
  items: [...items],
  markers: [],
  threads: [],
  tasks: [],
  nextCursor: null,
});

function laterTurn(text: string): Turn {
  const input = recordedTurn.items.find((item) => item.kind === "input")!;
  return {
    ...recordedTurn,
    id: "trn_later",
    position: "0000000100",
    items: [
      {
        ...input,
        id: "msg_later",
        turnId: "trn_later",
        position: "0000000101",
        message: { ...(input as Extract<Item, { kind: "input" }>).message, text },
      } as Item,
    ],
  };
}

const userTexts = (transcript: ReturnType<typeof paddockThreadTranscript>) =>
  transcript.items.flatMap(({ item }) => (item.type === "user_message" ? [item.text] : []));

describe("paddockThreadTranscript", () => {
  it("lists the session's main thread as timeline rows under its title and last activity", () => {
    const transcript = paddockThreadTranscript(session, [page(snapshot.turns)]);
    expect(transcript.threadId).toBe(snapshot.id);
    expect(transcript.title).toBe("rb-f3 fixture");
    expect(DateTime.formatIso(transcript.updatedAt)).toBe(session.summary.lastActivityAt);
    const types = transcript.items.map(({ item }) => item.type);
    expect(types[0]).toBe("user_message");
    expect(types.at(-1)).toBe("assistant_message");
    expect(types).toContain("command_execution");
    expect(transcript.items.map((row) => row.position)).toEqual(
      transcript.items.map((_, index) => index),
    );
  });

  it("puts turns from pages read newest first back in order, items in no turn included", () => {
    const queued = {
      ...laterTurn("queued").items[0]!,
      id: "msg_queued",
      turnId: null,
      position: "0000000200",
    };
    const transcript = paddockThreadTranscript(session, [
      page([laterTurn("second")], [queued as Item]),
      page(snapshot.turns),
    ]);
    const texts = userTexts(transcript);
    expect(texts.slice(1)).toEqual(["second", "queued"]);
  });

  it("is empty for a session with no turns yet", () => {
    expect(paddockThreadTranscript(session, [page([])]).items).toEqual([]);
  });
});

describe("readPaddockThreadTranscript", () => {
  const clientWith = (pages: ReadonlyArray<TurnPage>) => {
    const history = vi.fn(() => ({
      async *pages() {
        yield* pages;
      },
    }));
    const get = vi.fn(() => Promise.resolve(session));
    return { client: { session: vi.fn(() => ({ get, history })) }, history };
  };

  it("fails as too large for a thread whose rows do not fit in one attachment", async () => {
    const { client } = clientWith([page([laterTurn("x".repeat(AGENT_MAX_ATTACHMENT_BYTES))])]);
    await expect(
      readPaddockThreadTranscript(client as never, snapshot.id, new AbortController().signal),
    ).rejects.toBeInstanceOf(ThreadTranscriptTooLargeError);
  });

  it("reads the session and every page of its main-thread history", async () => {
    const pages = [page([laterTurn("second")]), page(snapshot.turns)];
    const { client, history } = clientWith(pages);

    const transcript = await readPaddockThreadTranscript(
      client as never,
      snapshot.id,
      new AbortController().signal,
    );

    expect(client.session).toHaveBeenCalledWith(snapshot.id);
    expect(history).toHaveBeenCalledWith({ limit: 50 }, expect.anything());
    expect(userTexts(transcript).at(-1)).toBe("second");
  });
});
