import { PaddockConnectionError, PaddockError, PaddockTimeoutError } from "@paddockai/client";
import type { Composer } from "@paddockai/react";
import { describe, expect, it } from "vite-plus/test";

import { paddockSendRefused, paddockSendRefusal, sendPaddockText } from "./paddockComposer";

function fakeComposer(attachmentNames: ReadonlyArray<string>) {
  const sent: Array<{ text: string; attachments: ReadonlyArray<string> }> = [];
  const state = { text: "draft text", attachments: [...attachmentNames] };
  const composer = {
    get text() {
      return state.text;
    },
    get attachments() {
      return state.attachments.map((name) => ({ name, data: new Blob(), mediaType: "text/plain" }));
    },
    setText: (text: string) => {
      state.text = text;
    },
    removeAttachment: (index: number) => {
      state.attachments = state.attachments.filter((_, i) => i !== index);
    },
    send: () => {
      sent.push({ text: state.text, attachments: [...state.attachments] });
      state.text = "";
      state.attachments = [];
    },
    pending: [],
  } as unknown as Composer;
  return { composer, sent };
}

describe("sendPaddockText", () => {
  it("sends only its own text, none of the attachments staged from the draft", () => {
    const { composer, sent } = fakeComposer(["notes.txt", "shot.png"]);
    sendPaddockText(composer, "/goal clear");
    expect(sent).toEqual([{ text: "/goal clear", attachments: [] }]);
  });
});

describe("paddockSendRefusal", () => {
  it("holds a second send while a session-creating first send is pending", () => {
    const pending = { pending: [{ messageId: "m1" }] } as unknown as Composer;
    expect(paddockSendRefusal({ composer: pending, startsSession: true, connection: null })).toBe(
      "first-send-pending",
    );
    expect(
      paddockSendRefusal({ composer: pending, startsSession: false, connection: "live" }),
    ).toBeNull();
    expect(
      paddockSendRefusal({ composer: pending, startsSession: false, connection: "deleted" }),
    ).toBe("deleted");
  });
});

describe("paddockSendRefused", () => {
  it("puts a send back only when Paddock certainly refused it", () => {
    const error = (status: number, code: string, reason: string | null = null) =>
      new PaddockError({ status, code, message: code, reason });
    expect(paddockSendRefused(error(400, "invalid_request"))).toBe(true);
    expect(paddockSendRefused(error(404, "not_found"))).toBe(true);
    expect(paddockSendRefused(error(409, "conflict", "request_in_progress"))).toBe(false);
    expect(paddockSendRefused(error(503, "unavailable"))).toBe(false);
    expect(paddockSendRefused(new PaddockConnectionError("dropped"))).toBe(false);
    expect(paddockSendRefused(new PaddockTimeoutError("no receipt"))).toBe(false);
    expect(paddockSendRefused(null)).toBe(false);
  });
});
