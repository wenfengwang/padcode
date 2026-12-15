import { expect, it } from "vite-plus/test";

import { displayableBytesUrl } from "./displayableBytesUrl";

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

it("shows only inert bytes from a blob URL, and SVG, HTML and every other type from a data URL", () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
  for (const mimeType of ["image/svg+xml", "IMAGE/SVG+XML"]) {
    expect(displayableBytesUrl(svg, mimeType)).toBe(`data:image/svg+xml;base64,${base64(svg)}`);
  }
  const page = new TextEncoder().encode("<script>alert(1)</script>");
  for (const [mimeType, type] of [
    ["text/html; charset=utf-8", "text/html"],
    ["application/xhtml+xml", "application/xhtml+xml"],
    ["text/xml", "text/xml"],
    ["application/json", "application/json"],
    ["", "application/octet-stream"],
  ]) {
    expect(displayableBytesUrl(page, mimeType!)).toBe(`data:${type};base64,${base64(page)}`);
  }
  for (const mimeType of [
    "image/png",
    "video/mp4",
    "audio/mpeg",
    "font/woff2",
    "application/pdf",
    "application/octet-stream",
    "text/plain; charset=utf-8",
  ]) {
    const url = displayableBytesUrl(new Uint8Array([137, 80, 78, 71]), mimeType);
    expect(url, mimeType).toMatch(/^blob:/);
    URL.revokeObjectURL(url);
  }
});
