import { expect, it, vi } from "vite-plus/test";

import {
  discardStashFiles,
  pruneStashFiles,
  readStashFiles,
  saveStashFiles,
} from "./promptStashFiles";

const pdf = () => new File(["%PDF-1.4\n"], "report.pdf", { type: "application/pdf" });

it("reads back the saved bytes of an entry's files until they are discarded", async () => {
  await saveStashFiles("entry-saved", [
    { id: "report", file: pdf() },
    { id: "notes", file: new File(["notes"], "notes.txt", { type: "text/plain" }) },
  ]);

  const saved = await readStashFiles("entry-saved");
  expect([...saved.keys()]).toEqual(["report", "notes"]);
  expect(saved.get("report")).toMatchObject({ name: "report.pdf", type: "application/pdf" });
  expect(await saved.get("report")!.text()).toBe("%PDF-1.4\n");

  discardStashFiles("entry-saved");
  await vi.waitFor(async () => {
    expect((await readStashFiles("entry-saved")).size).toBe(0);
  });
});

it("prunes files whose stash entry is gone, sparing live entries and ones still being written", async () => {
  using now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  await saveStashFiles("entry-live", [{ id: "report", file: pdf() }]);
  await saveStashFiles("entry-orphan", [{ id: "report", file: pdf() }]);
  now.mockReturnValue(1_000_000 + 5 * 60_000);
  await saveStashFiles("entry-writing", [{ id: "report", file: pdf() }]);

  await pruneStashFiles(new Set(["entry-live"]));

  expect((await readStashFiles("entry-live")).size).toBe(1);
  expect((await readStashFiles("entry-orphan")).size).toBe(0);
  expect((await readStashFiles("entry-writing")).size).toBe(1);
  now.mockReturnValue(1_000_000 + 10 * 60_000);
  await pruneStashFiles(new Set());
  expect((await readStashFiles("entry-live")).size).toBe(0);
  expect((await readStashFiles("entry-writing")).size).toBe(0);
});
