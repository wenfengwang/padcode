import { expect, it, vi } from "vite-plus/test";

import { createStashFileStore } from "./promptStashFiles";

const pdf = () =>
  new File(["%PDF-1.4\n"], "report.pdf", { type: "application/pdf", lastModified: 1_000 });

it("reads back the saved files of an entry until they are discarded", async () => {
  const files = createStashFileStore("test:prompt-stash-files:read");
  await files.save("entry-saved", [
    { id: "report", file: pdf() },
    { id: "notes", file: new File(["notes"], "notes.txt", { type: "text/plain" }) },
  ]);

  const saved = await files.read("entry-saved");
  expect([...saved.keys()]).toEqual(["report", "notes"]);
  expect(saved.get("report")).toMatchObject({
    name: "report.pdf",
    type: "application/pdf",
    lastModified: 1_000,
  });
  expect(await saved.get("report")!.text()).toBe("%PDF-1.4\n");

  files.discard("entry-saved");
  await vi.waitFor(async () => {
    expect((await files.read("entry-saved")).size).toBe(0);
  });
});

it("prunes files whose stash entry is gone, sparing live entries and ones still being written", async () => {
  const files = createStashFileStore("test:prompt-stash-files:prune");
  using now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  await files.save("entry-live", [{ id: "report", file: pdf() }]);
  await files.save("entry-orphan", [{ id: "report", file: pdf() }]);
  now.mockReturnValue(1_000_000 + 5 * 60_000);
  await files.save("entry-writing", [{ id: "report", file: pdf() }]);

  await files.prune(() => new Set(["entry-live"]));

  expect((await files.read("entry-live")).size).toBe(1);
  expect((await files.read("entry-orphan")).size).toBe(0);
  expect((await files.read("entry-writing")).size).toBe(1);

  now.mockReturnValue(1_000_000 + 10 * 60_000);
  await files.prune(() => null);
  expect((await files.read("entry-writing")).size).toBe(1);
  await files.prune(() => new Set());
  expect((await files.read("entry-live")).size).toBe(0);
  expect((await files.read("entry-writing")).size).toBe(0);
});

it("keeps files readable in this page while they save and after storage refuses them", async () => {
  const files = createStashFileStore("test:prompt-stash-files:held");
  const report = pdf();
  using _put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });

  const saving = files.save("entry-refused", [{ id: "report", file: report }]);
  expect((await files.read("entry-refused")).get("report")).toBe(report);
  await expect(saving).rejects.toThrow("Quota exceeded");
  expect((await files.read("entry-refused")).get("report")).toBe(report);

  files.discard("entry-refused");
  expect((await files.read("entry-refused")).size).toBe(0);
});

it("writes nothing for files discarded while they save", async () => {
  const files = createStashFileStore("test:prompt-stash-files:discarded");
  const saving = files.save("entry-discarded", [{ id: "report", file: pdf() }]);
  files.discard("entry-discarded");
  await saving;

  expect((await files.read("entry-discarded")).size).toBe(0);
});

it("settles quietly when the files of a save fail after they were discarded", async () => {
  const files = createStashFileStore("test:prompt-stash-files:failed-after-discard");
  const report = pdf();
  const reading = Promise.withResolvers<ArrayBuffer>();
  Object.defineProperty(report, "arrayBuffer", { value: () => reading.promise });

  const saving = files.save("entry-gone", [{ id: "report", file: report }]);
  files.discard("entry-gone");
  reading.reject(new DOMException("The file changed on disk", "NotReadableError"));

  await expect(saving).resolves.toBeUndefined();
});

it("keeps saved files when the in-page copy is released", async () => {
  const files = createStashFileStore("test:prompt-stash-files:released");
  await files.save("entry-saved", [{ id: "report", file: pdf() }]);

  files.release("entry-saved");

  expect(await (await files.read("entry-saved")).get("report")!.text()).toBe("%PDF-1.4\n");
});
