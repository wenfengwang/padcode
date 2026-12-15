import { expect, it } from "vite-plus/test";

import { extensionForMimeType } from "./mediaPreview.ts";

it("names the usual file extension of a media or document type", () => {
  expect(extensionForMimeType("image/jpeg")).toBe("jpg");
  expect(extensionForMimeType("IMAGE/PNG")).toBe("png");
  expect(extensionForMimeType("image/heic")).toBe("heic");
  expect(extensionForMimeType("image/svg+xml")).toBe("svg");
  expect(extensionForMimeType("image/avif")).toBe("avif");
  expect(extensionForMimeType("video/webm;codecs=vp9")).toBe("webm");
  expect(extensionForMimeType("video/mp4")).toBe("mp4");
  expect(extensionForMimeType("audio/mp4")).toBe("m4a");
  expect(extensionForMimeType("application/pdf")).toBe("pdf");
  expect(extensionForMimeType("application/x-unknown")).toBeNull();
});
