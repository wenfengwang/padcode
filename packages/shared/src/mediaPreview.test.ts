import { expect, it } from "vite-plus/test";

import { fileIconPathForMimeType } from "./mediaPreview.ts";

it("picks a file icon by type, whatever the type's case", () => {
  expect(fileIconPathForMimeType("download", "IMAGE/PNG")).toBe("file.png");
  expect(fileIconPathForMimeType("download", "text/x-python")).toBe("file.py");
  expect(fileIconPathForMimeType("notes.txt", "application/x-unknown")).toBe("notes.txt");
  expect(fileIconPathForMimeType("notes.txt")).toBe("notes.txt");
});
