import type { Composer } from "@paddockai/react";
import { describe, expect, it } from "vite-plus/test";

import { sendPaddockText } from "./paddockComposer";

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
