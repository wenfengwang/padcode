import { describe, expect, it } from "vite-plus/test";

import { sandboxUserPath } from "./sandboxWorkspacePath";

const DIRECTORY = "/home/user/workspace/";

describe("sandboxUserPath", () => {
  it("reads a kept root and a typed path as the same path in the sandbox", () => {
    expect(sandboxUserPath("/sandboxes/agt_01abc/home/user/workspace/demo", DIRECTORY)).toBe(
      "/home/user/workspace/demo",
    );
    expect(sandboxUserPath("demo", DIRECTORY)).toBe("/home/user/workspace/demo");
    expect(sandboxUserPath("~/workspace/demo", DIRECTORY)).toBe("/home/user/workspace/demo");
    expect(sandboxUserPath("/home/user/workspace/demo", DIRECTORY)).toBe(
      "/home/user/workspace/demo",
    );
    expect(sandboxUserPath("~", DIRECTORY)).toBe("/home/user");
    expect(sandboxUserPath("/sandboxes/agt_01abc", DIRECTORY)).toBe("/");
  });
});
