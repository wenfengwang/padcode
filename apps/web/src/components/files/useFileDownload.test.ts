import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = vi.hoisted(() => ({
  canRead: true,
  download: vi.fn(async (_environmentId: string, _resource: unknown, _name: string) => {}),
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
vi.mock("~/state/paddockResourceUrls", () => ({ downloadPaddockResource: state.download }));

const environmentId = EnvironmentId.make("agt_files");

it("saves the sandbox file read over Paddock, and only with file access", async () => {
  const saved = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(async () => saved.resolve());
  useFileDownload(environmentId)!("/repo", Promise.resolve("dist/a.zip"));
  await saved.promise;
  expect(state.download).toHaveBeenCalledWith(
    environmentId,
    { _tag: "draft-workspace-file", cwd: "/repo", path: "dist/a.zip" },
    "a.zip",
  );
  state.canRead = false;
  expect(useFileDownload(environmentId)).toBeNull();
});
