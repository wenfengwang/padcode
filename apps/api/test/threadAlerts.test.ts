import { assert, describe, it } from "@effect/vitest";
import { type M, mFallback } from "gt-i18n";

import { type ThreadAlert, threadAlertCopy } from "../src/contract/threadAlerts.ts";

describe("threadAlertCopy", () => {
  it("titles the alert with its thread and words the body in the resolver's language", () => {
    const alerts: ReadonlyArray<ThreadAlert> = [
      { kind: "completed", threadTitle: "Fix login", detail: null },
      { kind: "completed", threadTitle: null, detail: "All done." },
      { kind: "failed", threadTitle: "Fix login", detail: null },
      { kind: "failed", threadTitle: "Fix login", detail: "rate_limit" },
      { kind: "question", threadTitle: "Fix login", detail: null },
      { kind: "question", threadTitle: "Fix login", detail: "Deploy?" },
    ];
    assert.deepStrictEqual(
      alerts.map((alert) => threadAlertCopy(alert)),
      [
        { title: "Fix login", body: "Finished" },
        { title: "Padcode", body: "All done." },
        { title: "Fix login", body: "Failed" },
        { title: "Fix login", body: "Failed: rate_limit" },
        { title: "Fix login", body: "Waiting for your answer" },
        { title: "Fix login", body: "Deploy?" },
      ],
    );
    const german = ((message, options) => `de: ${mFallback(message, options)}`) as M;
    assert.deepStrictEqual(
      alerts.map((alert) => threadAlertCopy(alert, german).body),
      [
        "de: Finished",
        "All done.",
        "de: Failed",
        "de: Failed: rate_limit",
        "de: Waiting for your answer",
        "Deploy?",
      ],
    );
  });
});
