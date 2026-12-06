import { describe, expect, it } from "@effect/vitest";

import {
  deriveAgentId,
  deriveMessageId,
  parseSandboxPath,
  toSandboxVirtualPath,
} from "../sandbox.ts";
import {
  outputChunk,
  snapshotDelta,
  toPaddockAnswers,
  toPlanSteps,
  toolPresentation,
} from "./mapping.ts";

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

  it("takes what a task wrote since the last read from the end of its output tail", () => {
    const tail = (text: string, totalBytes: number, truncated = false) => ({
      text,
      totalBytes,
      truncated,
    });
    expect(outputChunk(null, tail("ab", 2))).toEqual({ text: "ab", gap: false });
    expect(outputChunk(null, tail("yz", 9, true))).toEqual({ text: "yz", gap: true });
    expect(outputChunk(tail("ab", 2), tail("abc", 3))).toEqual({ text: "c", gap: false });
    expect(outputChunk(tail("abc", 3), tail("abc", 3))).toEqual({ text: "", gap: false });
    expect(outputChunk(tail("wxyz", 10, true), tail("yz€", 13, true))).toEqual({
      text: "€",
      gap: false,
    });
    expect(outputChunk(tail("ab", 2), tail("xy", 9, true))).toEqual({ text: "xy", gap: true });
  });
});

describe("permission modes", () => {
  it("offers Paddock's three modes on Claude Code and Codex and maps each 1:1", async () => {
    const { paddockRuntimeModes, toPermissionMode } = await import("./mapping.ts");
    for (const harness of ["claude-code", "codex"]) {
      expect(paddockRuntimeModes(harness).map((mode) => toPermissionMode(mode, harness))).toEqual([
        "bypass",
        "auto",
        "workspace",
      ]);
      expect(toPermissionMode("approval-required", harness)).toBe("workspace");
    }
  });
  it("offers and sends only bypass on Pi", async () => {
    const { paddockRuntimeModes, toPermissionMode } = await import("./mapping.ts");
    expect(paddockRuntimeModes("pi")).toEqual(["full-access"]);
    expect(toPermissionMode("auto", "pi")).toBe("bypass");
    expect(toPermissionMode("auto-accept-edits", "pi")).toBe("bypass");
  });
});
