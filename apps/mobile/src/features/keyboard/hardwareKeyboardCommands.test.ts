import { describe, expect, it } from "vite-plus/test";

import { parseActiveThreadPath } from "./hardwareKeyboardCommands";

describe("parseActiveThreadPath", () => {
  it("decodes route components", () => {
    expect(parseActiveThreadPath("/threads/local%20machine/thread%2Fone/review")).toEqual({
      environmentId: "local machine",
      threadId: "thread/one",
    });
  });

  it("leaves the route's query out of the thread id", () => {
    expect(parseActiveThreadPath("/threads/agt_1/ses_abc?inspector=%5Bobject%20Object%5D")).toEqual(
      { environmentId: "agt_1", threadId: "ses_abc" },
    );
  });

  it("ignores malformed encoded route components", () => {
    expect(parseActiveThreadPath("/threads/%E0%A4%A/thread-1")).toBeNull();
  });
});
