import { PaddockConnectionError, PaddockError } from "@paddockai/client";
import type { Composer } from "@paddockai/react";
import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { paddockSendFailureNotice, sendPaddockText } from "./paddockComposer";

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

describe("paddockSendFailureNotice", () => {
  const agentId = "agent_1" as EnvironmentId;

  it("names Paddock's reason for a refused send and says an unknown outcome is safe to resend", () => {
    expect(
      paddockSendFailureNotice(
        agentId,
        new PaddockError({
          status: 400,
          code: "invalid_request",
          message: "too long",
          reason: null,
        }),
        "/work",
      ),
    ).toEqual({ title: "Message not sent", description: "too long" });
    expect(
      paddockSendFailureNotice(agentId, new PaddockConnectionError("dropped"), "/work"),
    ).toEqual({
      title: "Message not confirmed",
      description: "Send again to retry. If it already went through, it won't be sent twice.",
    });
  });
});
