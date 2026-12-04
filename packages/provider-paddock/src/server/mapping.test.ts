import { describe, expect, it } from "@effect/vitest";

import {
  deriveAgentId,
  deriveMessageId,
  parseSandboxPath,
  toSandboxVirtualPath,
} from "../sandbox.ts";
import { snapshotDelta, toPaddockAnswers, toPlanSteps, toolPresentation } from "./mapping.ts";

describe("sandbox paths", () => {
  const agent = deriveAgentId("https://github.com/octocat/Hello-World.git");
  it("derives stable agent and message ids in Paddock's id format", () => {
    expect(agent).toMatch(/^agt_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    expect(deriveAgentId("https://github.com/octocat/Hello-World.git")).toBe(agent);
    expect(deriveMessageId("m1", 0)).toBe(deriveMessageId("m1", 0));
    expect(deriveMessageId("m1", 0)).not.toBe(deriveMessageId("m2", 0));
  });
  it("maps virtual paths both ways", () => {
    const path = toSandboxVirtualPath(agent, "/workspace/repo");
    expect(path).toBe(`/sandboxes/${agent}/workspace/repo`);
    expect(parseSandboxPath(path)).toEqual({ agentId: agent, path: "/workspace/repo" });
    expect(parseSandboxPath(`/sandboxes/${agent}`)).toEqual({ agentId: agent, path: "/" });
    expect(parseSandboxPath(`/sandboxes/${agent}/workspace/../etc`)).toEqual({
      agentId: agent,
      path: "/etc",
    });
    expect(parseSandboxPath("/home/user/repo")).toBeUndefined();
    expect(parseSandboxPath("/sandboxes/not-an-agent/x")).toBeUndefined();
  });
});

describe("mapping", () => {
  const questions = [
    {
      id: "q",
      header: null,
      prompt: "Pick",
      options: [
        { id: "a", label: "Alpha", description: null },
        { id: "b", label: "Beta", description: null },
      ],
      multiSelect: true,
      freeText: true,
      default: null,
    },
  ];
  it("maps answers by option id, label, and free text", () => {
    expect(toPaddockAnswers(questions, { q: ["a", "Beta", "other"] })).toEqual({
      q: { optionIds: ["a", "b"], text: "other" },
    });
    expect(toPaddockAnswers(questions, { q: "typed" })).toEqual({
      q: { optionIds: [], text: "typed" },
    });
  });
  it("maps plan items and tools", () => {
    expect(toPlanSteps("m", [{ text: " x ", status: "in_progress" }])).toEqual([
      { id: "m:0", text: "x", status: "running" },
    ]);
    expect(toolPresentation("shell", "Bash", { command: "ls -la" })).toEqual({
      type: "command_execution",
      input: "ls -la",
    });
    expect(
      toolPresentation("file_edit", "Edit", { file_path: "/a", old_string: "x", new_string: "y" }),
    ).toMatchObject({
      type: "file_change",
      fileName: "/a",
    });
    expect(toolPresentation("mcp", "mcp__x__y", { a: 1 })).toMatchObject({
      type: "dynamic_tool",
      toolName: "mcp__x__y",
    });
  });
  it("computes snapshot deltas", () => {
    expect(snapshotDelta(undefined, "ab")).toBe("ab");
    expect(snapshotDelta("ab", "abc")).toBe("c");
    expect(snapshotDelta("ab", "xy")).toBe("xy");
  });
});

describe("permission modes", () => {
  it("maps the three offered runtime modes 1:1 to Paddock modes", async () => {
    const { PADDOCK_RUNTIME_MODES, toPermissionMode } = await import("./mapping.ts");
    expect(PADDOCK_RUNTIME_MODES.map(toPermissionMode)).toEqual(["bypass", "auto", "workspace"]);
  });
});
