import { expect, it } from "vite-plus/test";

import { extensionForMimeType } from "./mediaPreview.ts";

it("names the file extension of a known MIME type, in any case", () => {
  expect(extensionForMimeType("image/jpeg")).toBe("jpg");
  expect(extensionForMimeType("IMAGE/PNG")).toBe("png");
  expect(extensionForMimeType("image/heic")).toBeNull();
});
