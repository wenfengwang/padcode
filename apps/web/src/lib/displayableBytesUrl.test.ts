import { expect, it } from "vite-plus/test";

import { displayableBytesUrl } from "./displayableBytesUrl";

it("shows SVG bytes from a data URL and other bytes from a blob URL", () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');
  for (const mimeType of ["image/svg+xml", "IMAGE/SVG+XML"]) {
    expect(displayableBytesUrl(svg, mimeType)).toBe(
      `data:image/svg+xml;base64,${btoa(String.fromCharCode(...svg))}`,
    );
  }
  const png = displayableBytesUrl(new Uint8Array([137, 80, 78, 71]), "image/png");
  expect(png).toMatch(/^blob:/);
  URL.revokeObjectURL(png);
});
