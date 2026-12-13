import { assert, describe, it } from "@effect/vitest";

import { readableText, writtenText } from "../src/writtenText.ts";

const quote = (query: Record<string, string>) =>
  `[Assistant quote](t3-citation://v1/agt_1/ses_1/msg_1?${new URLSearchParams({
    start: "0",
    end: "15",
    prefix: "",
    suffix: "",
    ...query,
  })})`;

describe("written text", () => {
  it("is the metadata text the app wrote, else nothing", () => {
    assert.strictEqual(writtenText({ metadata: { text: "as written" } }), "as written");
    assert.isUndefined(writtenText({ metadata: { app: "padcode" } }));
    assert.isUndefined(writtenText({ metadata: null }));
  });

  it("reads quotes, chips, file mentions and model mentions as words", () => {
    assert.strictEqual(
      readableText(
        [
          `${quote({ text: "see [docs](https://x.io) model:a/b" })} and ${quote({ text: "it breaks", comment: "fix it" })}`,
          "see ![shot.png](t3-context://v1/image/img_1)[Terminal 1](t3-context://v1/terminal/ctx_1)",
          "in [\\_\\_init\\_\\_.py](src/__init__.py) per [the docs](https://example.com/a_b)",
          "on model:claude/claude-opus-4. (model:codex/gpt-5)",
        ].join("\n"),
      ),
      [
        "see [docs](https://x.io) model:a/b and it breaks\nComment: fix it",
        "see Terminal 1",
        "in __init__.py per [the docs](https://example.com/a_b)",
        "on claude-opus-4. (gpt-5)",
      ].join("\n"),
    );
  });

  it("leaves other text and links as written", () => {
    for (const text of [
      "plain [WIP] text (x)",
      "a [b] c",
      "[x](y/z)",
      "[Assistant quote](t3-citation://v1/x)",
    ]) {
      assert.strictEqual(readableText(text), text);
    }
  });
});
