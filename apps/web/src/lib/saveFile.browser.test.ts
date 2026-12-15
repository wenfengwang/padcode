import { expect, it, vi } from "vite-plus/test";

import { saveBlob } from "./saveFile";

function saved(blob: Blob, name: string) {
  using click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  using createUrl = vi.spyOn(URL, "createObjectURL");
  saveBlob(blob, name);
  return {
    name: (click.mock.contexts[0] as HTMLAnchorElement).download,
    blob: createUrl.mock.calls[0]![0] as Blob,
  };
}

it("saves bytes as octet-stream under the name given", async () => {
  const file = saved(new Blob(["png"], { type: "image/png" }), "shot.png");
  expect(file.name).toBe("shot.png");
  expect(file.blob.type).toBe("application/octet-stream");
  expect(await file.blob.text()).toBe("png");
});

it("gives a name without an extension the one of the bytes' type", () => {
  expect(saved(new Blob(["png"], { type: "image/png" }), "0f3a9c2e-uuid").name).toBe(
    "0f3a9c2e-uuid.png",
  );
  expect(saved(new Blob(["{}"], { type: "application/json" }), "data").name).toBe("data.json");
  expect(saved(new Blob(["x"], { type: "application/x-unknown" }), "blob").name).toBe("blob");
  expect(saved(new Blob(["x"]), "notes").name).toBe("notes");
});
