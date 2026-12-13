import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = vi.hoisted(() => ({
  canRead: true,
  read: vi.fn(async (_environmentId: string, _path: string) => new Blob(["zip"])),
  save: vi.fn((_blob: Blob, _name: string) => {}),
}));

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  // GT's testing entry renders the English source with no provider and no React.
  const sourceGT = await (await import("gt-react/testing")).getGT();
  return { ...gt, useGT: () => sourceGT };
});
vi.mock("~/state/agentFiles", () => ({
  useAgentFilesAccess: () => ({ canReadFiles: state.canRead }),
}));
vi.mock("~/state/agentFileUrls", () => ({ readAgentFileBlob: state.read, saveBlob: state.save }));

const environmentId = EnvironmentId.make("agt_files");

it("saves the sandbox file read over Paddock, and only with file access", async () => {
  const saved = Promise.withResolvers<void>();
  state.save.mockImplementationOnce(() => saved.resolve());
  useFileDownload(environmentId)!("/repo", Promise.resolve("dist/a.zip"));
  await saved.promise;
  expect(state.read).toHaveBeenCalledWith(environmentId, "/repo/dist/a.zip");
  expect(state.save).toHaveBeenCalledWith(expect.any(Blob), "a.zip");
  state.canRead = false;
  expect(useFileDownload(environmentId)).toBeNull();
});
