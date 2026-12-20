import { describe, expect, it } from "vite-plus/test";

import { classifyMarkdownImageSource } from "./markdownImages.js";

describe("classifyMarkdownImageSource", () => {
  it.each([
    ["images/result.png", "/workspace/project", "/workspace/project/images/result.png"],
    // A backslash is an ordinary filename character on POSIX, not a separator.
    ["./a%5Cb.png", "/workspace/project", "/workspace/project/./a\\b.png"],
    [
      "images\\result.png",
      "C:\\Users\\dara\\project",
      "C:\\Users\\dara\\project\\images\\result.png",
    ],
    ["file:///workspace/project/image%20one.png", null, "/workspace/project/image one.png"],
    ["sandbox:/mnt/data/shots/preview.png", null, "/mnt/data/shots/preview.png"],
    ["Sandbox:C:/work/preview%20one.png", null, "C:/work/preview one.png"],
    ["file://server/share/image.png", "\\\\server\\share", "\\\\server\\share\\image.png"],
  ])("maps %s to a workspace file", (source, workspaceRoot, path) => {
    expect(classifyMarkdownImageSource(source, workspaceRoot)).toEqual({
      _tag: "WorkspaceFile",
      path,
      ...(/^(?:file|sandbox):/i.test(source) ? {} : { relative: true }),
    });
  });

  it.each(["image.png", "javascript:alert(1)", "file://%"])(
    "blocks unsupported or unresolved source %s",
    (source) => {
      expect(classifyMarkdownImageSource(source)).toEqual({ _tag: "Blocked" });
    },
  );

  it.each([
    "sandbox://server/share/project/shot.png",
    "sandbox:/%2fserver/share/project/shot.png",
    "sandbox:/%5Cserver/share/project/shot.png",
    "sandbox:%2Fmnt/data/shot.png",
    "sandbox:/mnt%2Fdata/shot.png",
    "sandbox:/mnt%5cdata/shot.png",
    "sandbox:shot.png",
    "sandbox:https://example.com/shot.png",
    "sandbox:/mnt/.../shot.png",
    "sandbox:/mnt/bad%00name.png",
    "sandbox:/mnt/bad%0Aname.png",
    "sandbox:/mnt/bad%1Fname.png",
    "sandbox:/mnt/data/readme.txt",
  ])("never turns an invalid sandbox image into a local or network read: %s", (source) => {
    expect(classifyMarkdownImageSource(source, "\\\\server\\share\\project")).toEqual({
      _tag: "Blocked",
    });
  });

  // Loading these makes Windows send the user's NTLM credentials to the named host.
  it.each([
    "file://attacker.test/share/cat.jpg",
    "\\\\attacker.test\\share\\cat.jpg",
    "/\\attacker.test\\share\\cat.jpg",
    "file:/%5Cattacker.test%5Cshare%5Ccat.jpg",
    "\\\\server\\other\\cat.jpg",
  ])("blocks network path %s outside the project", (source) => {
    expect(classifyMarkdownImageSource(source, "\\\\server\\share\\project")).toEqual({
      _tag: "Blocked",
    });
  });
});
