import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  open: vi.fn(),
  share: vi.fn(),
  release: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("react", () => ({
  useEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
}));
vi.mock("gt-react-native", () => ({
  useGT: () => (strings: TemplateStringsArray) => strings.join(""),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: state.alert }));
vi.mock("../../state/assets", () => ({ openAssetUrl: state.open }));
vi.mock("../../lib/attachmentDownload", () => ({ shareAttachmentUrl: state.share }));

import { useFileChipShare } from "./useFileChipShare";

const environmentId = EnvironmentId.make("agt_1");
const threadId = ThreadId.make("ses_1");

beforeEach(() => {
  state.open
    .mockReset()
    .mockResolvedValue({ url: "file:///lease/report.pdf", release: state.release });
  state.share.mockReset().mockResolvedValue(undefined);
  state.release.mockReset();
  state.alert.mockReset();
});

it("shares an agent file from its Paddock lease and lets the lease go", async () => {
  useFileChipShare(environmentId, threadId, "chip")({ fullPath: "/work/report.pdf" });
  await vi.waitFor(() => expect(state.release).toHaveBeenCalledOnce());

  const resource = { _tag: "media-file", threadId, path: "/work/report.pdf" };
  expect(state.open).toHaveBeenCalledWith(environmentId, resource, expect.any(AbortSignal));
  expect(state.share).toHaveBeenCalledWith({
    url: "file:///lease/report.pdf",
    attachment: { name: "report.pdf", mimeType: "application/pdf", resource },
    signal: expect.any(AbortSignal),
    sourceIdentifier: "chip",
  });
  expect(state.alert).not.toHaveBeenCalled();
});

it("says the file could not be loaded when the agent's files are not readable", async () => {
  state.open.mockResolvedValue(null);
  useFileChipShare(environmentId, threadId, "chip")({ fullPath: "/work/report.pdf" });
  await vi.waitFor(() => expect(state.alert).toHaveBeenCalledOnce());

  expect(state.share).not.toHaveBeenCalled();
  expect(state.alert).toHaveBeenCalledWith(
    "Could not share file",
    "The file could not be loaded. Reconnect and try again.",
  );
});
