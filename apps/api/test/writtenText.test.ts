import { assert, describe, it } from "@effect/vitest";

import {
  fileChips,
  imageChips,
  providerText,
  readableText,
  searchableText,
  writtenText,
} from "../src/writtenText.ts";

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

  it("keeps a file link as written unless a space or the end follows it", () => {
    assert.strictEqual(
      readableText("[a.ts](src/a.ts), [b.ts](src/b.ts)"),
      "[a.ts](src/a.ts), b.ts",
    );
  });

  it("reads a chip whose label holds escaped brackets", () => {
    assert.strictEqual(
      readableText("see [Terminal \\[1\\]](t3-context://v1/terminal/ctx_1)"),
      "see Terminal [1]",
    );
  });

  it("drops attachment chips from the words and names the files", () => {
    const text =
      "[s13-notes.txt](t3-context://v1/file/file_1) Osprey ![a.png](t3-context://v1/image/i_1) audit [Terminal 1](t3-context://v1/terminal/ctx_1)";
    assert.strictEqual(readableText(text), " Osprey  audit Terminal 1");
    assert.deepStrictEqual(fileChips(text), ["s13-notes.txt"]);
    assert.deepStrictEqual(fileChips("[a \\[1\\].md](t3-context://v1/file/f_2)"), ["a [1].md"]);
  });

  it("counts image chips", () => {
    assert.strictEqual(
      imageChips("![a.png](t3-context://v1/image/i_1) ![b.png](t3-context://v1/image/i_2) x"),
      2,
    );
    assert.strictEqual(imageChips("[Terminal 1](t3-context://v1/terminal/ctx_1)"), 0);
    assert.strictEqual(
      imageChips("![a.png](t3-context://v1/image/i_1) again ![a.png](t3-context://v1/image/i_1)"),
      1,
    );
  });

  it("searches quotes as words and escaped labels as read, other text as written", () => {
    assert.strictEqual(
      searchableText(
        `${quote({ text: "it breaks", comment: "fix it" })} [\\_\\_init\\_\\_.py](src/__init__.py) [docs](https://x.io) model:a/b`,
      ),
      "it breaks\nComment: fix it __init__.py [docs](https://x.io) model:a/b",
    );
  });

  it("reads quotes out of a provider body and drops the citations block", () => {
    const citations = JSON.stringify([
      { id: "assistant-quote-1", citation: { text: "the build fails", comment: "fix it" } },
      { id: "assistant-quote-2", citation: { text: "no comment" } },
    ]);
    assert.strictEqual(
      providerText(
        `[assistant-quote-1] and [assistant-quote-2] ok\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses.\n${citations}\n</assistant_citations>`,
      ),
      "the build fails\nComment: fix it and no comment ok\n\n",
    );
    for (const text of [
      "plain text",
      "[assistant-quote-1]\n<assistant_citations>\npreamble\nnot json\n</assistant_citations>",
      "[assistant-quote-1]\n<assistant_citations>\npreamble\n[{}]\n</assistant_citations>",
    ]) {
      assert.strictEqual(providerText(text), text);
    }
  });
});
