import {
  AssetWorkspaceAssetNotFoundError,
  AuthFilesystemReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  preparedConnectionAtom: null as unknown,
  agentReadable: true,
  paddockAtom: {},
  paddockAsleepAtom: {},
  paddockReadingAtom: {},
  paddockSignedAtom: {},
  paddockViewAtom: null as unknown,
  paddockView: vi.fn(),
  paddockOpen: vi.fn(),
  paddockRetry: vi.fn(),
  openerOpen: vi.fn(),
}));

vi.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : atom === state.paddockAtom
        ? AsyncResult.success({ url: "file:///cache/image.png", readAt: 2 })
        : atom === state.paddockReadingAtom
          ? AsyncResult.initial(true)
          : atom === state.paddockSignedAtom
            ? AsyncResult.success({
                url: "https://api.test/paddock/files/t/clip.mp4",
                readAt: 2,
                expiresAt: 3,
              })
            : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: { connection: { phase: state.phase, error: null } },
  }),
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => null },
}));
vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: state.executeQuery,
}));
vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("./agentFiles", () => ({
  useAgentAccess: (environmentId: string | null) => ({
    canReadFiles: environmentId !== null && state.agentReadable,
    isPending: false,
    error: null,
  }),
  readAgentAccess: () => ({ canReadFiles: state.agentReadable }),
}));
vi.mock("./paddockResourceUrls", () => ({
  paddockResourceUrls: {
    view: (...args: unknown[]) => {
      state.paddockView(...args);
      return state.paddockViewAtom;
    },
    open: state.paddockOpen,
    retry: state.paddockRetry,
  },
  usePaddockResourceOpener: () => ({ open: state.openerOpen }),
}));
vi.mock("./vcs", () => ({ agentGitExec: () => async () => ({ exitCode: 0, stdout: "" }) }));
vi.mock("./sandboxActivity", () => ({ sandboxActivity: {} }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mFallback };
});

import { STREAMED } from "@t3tools/client-runtime/state/paddock-resource-urls";

import { openAssetUrl, useAssetUrlOpener, useAssetUrlState, useFreshAssetUrl } from "./assets";

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = {
  _tag: "native-app-icon",
  app: { _tag: "app-path", path: "/Apps/Tool.app" },
} as const;
const upload = { _tag: "attachment", attachmentId: "upload" } as const;
const paddockFile = { _tag: "media-file", threadId, path: "shots/image.png" } as const;

beforeEach(() => {
  state.agentReadable = true;
  state.paddockViewAtom = state.paddockAtom;
  state.paddockView.mockReset();
  state.paddockRetry.mockReset();
  state.paddockOpen
    .mockReset()
    .mockResolvedValue({ url: "file:///cache/fresh.png", release: () => {} });
  state.openerOpen.mockReset().mockResolvedValue("file:///cache/fresh.png");
  state.session = null;
  state.phase = "connected";
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it("keeps a host file loading until its file grant resolves", () => {
  expect(useAssetUrlState(environmentId, resource).state).toEqual({ _tag: "Loading" });
  expect(state.assetQuery).not.toHaveBeenCalled();

  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useAssetUrlState(environmentId, resource).state).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource).state).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(useAssetUrlState(environmentId, upload).state).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("lets the server authorize an explicit open before the client grant loads", async () => {
  await expect(useAssetUrlOpener(environmentId, resource)()).resolves.toBe(
    "https://host.test/api/assets/image.png",
  );
  expect(state.mint).toHaveBeenCalledWith({ environmentId, input: { resource } });
  expect(state.openerOpen).not.toHaveBeenCalled();

  const denied = new EnvironmentAuthorizationError({
    message: "This connection cannot read host files.",
    requiredScope: AuthFilesystemReadScope,
  });
  state.mint.mockResolvedValue(AsyncResult.failure(Cause.fail(denied)));
  await expect(useAssetUrlOpener(environmentId, resource)()).resolves.toBeNull();
});

it("rejects with the server's error and resolves null only without a connection", async () => {
  const missing = new AssetWorkspaceAssetNotFoundError({
    resource,
    checkedPath: "/repo/missing.png",
  });
  state.executeQuery.mockResolvedValue(AsyncResult.failure(Cause.fail(missing)));
  state.preparedConnectionAtom = Atom.make({
    _tag: "Some",
    value: { httpBaseUrl: "https://host.test" },
  });
  await expect(openAssetUrl(environmentId, resource)).rejects.toBe(missing);

  state.preparedConnectionAtom = Atom.make({ _tag: "None" });
  await expect(openAssetUrl(environmentId, resource)).resolves.toBeNull();
});

it("reads an agent's file and a thread's attachment from Paddock, not the T3 server", async () => {
  expect(useAssetUrlState(environmentId, paddockFile, "rev-1").state).toEqual({
    _tag: "Success",
    expiresAt: Number.MAX_SAFE_INTEGER,
    url: "file:///cache/image.png",
  });
  expect(state.paddockView).toHaveBeenCalledWith(environmentId, paddockFile, "rev-1", undefined);
  expect(state.assetQuery).not.toHaveBeenCalled();

  const attachment = { ...upload, threadId, fileName: "spec.pdf", mimeType: "application/pdf" };
  await expect(useAssetUrlOpener(environmentId, attachment)()).resolves.toBe(
    "file:///cache/fresh.png",
  );
  expect(state.paddockRetry).not.toHaveBeenCalled();
  expect(state.openerOpen).toHaveBeenCalledWith(environmentId, attachment, undefined);
  await expect(openAssetUrl(environmentId, attachment)).resolves.toMatchObject({
    url: "file:///cache/fresh.png",
  });
  expect(state.paddockOpen).toHaveBeenLastCalledWith(environmentId, attachment, {});
  expect(state.mint).not.toHaveBeenCalled();
});

it("tells a resource waiting for its sleeping agent from one being read", () => {
  state.paddockViewAtom = state.paddockAsleepAtom;
  expect(useAssetUrlState(environmentId, paddockFile).state).toEqual({
    _tag: "Loading",
    asleep: true,
  });
  state.paddockViewAtom = state.paddockReadingAtom;
  expect(useAssetUrlState(environmentId, paddockFile).state).toEqual({ _tag: "Loading" });
});

it("refuses an agent's file without access to the agent, but reads a thread's attachment", async () => {
  state.agentReadable = false;
  expect(useAssetUrlState(environmentId, paddockFile).state).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.paddockView).not.toHaveBeenCalled();
  await expect(openAssetUrl(environmentId, paddockFile)).resolves.toBeNull();

  const attachment = { ...upload, threadId, fileName: "shot.png", mimeType: "image/png" };
  expect(useAssetUrlState(environmentId, attachment).state).toMatchObject({ _tag: "Success" });
  expect(state.paddockView).toHaveBeenCalledWith(environmentId, attachment, undefined, undefined);
});

it("reads a fresh URL's resource again at its revision through its own retry", () => {
  state.paddockViewAtom = state.paddockAtom;
  const attachment = { ...upload, threadId, fileName: "spec.pdf", mimeType: "application/pdf" };
  useFreshAssetUrl(environmentId, attachment, 3).retry();
  expect(state.paddockRetry.mock.calls).toEqual([[environmentId, attachment, { revision: "3" }]]);
  expect(state.paddockView).toHaveBeenCalledWith(environmentId, attachment, "3");
});

it("streams an agent's video from a signed URL that expires, opened and refreshed as signed", async () => {
  state.paddockViewAtom = state.paddockSignedAtom;
  expect(useAssetUrlState(environmentId, paddockFile, undefined, STREAMED).state).toEqual({
    _tag: "Success",
    url: "https://api.test/paddock/files/t/clip.mp4",
    expiresAt: 3,
  });
  expect(state.paddockView).toHaveBeenCalledWith(environmentId, paddockFile, undefined, STREAMED);

  await useAssetUrlOpener(environmentId, paddockFile, STREAMED)();
  expect(state.openerOpen).toHaveBeenCalledWith(environmentId, paddockFile, STREAMED);
  expect(state.paddockRetry).not.toHaveBeenCalled();
  await openAssetUrl(environmentId, paddockFile, undefined, STREAMED);
  expect(state.paddockOpen).toHaveBeenLastCalledWith(environmentId, paddockFile, {
    signing: STREAMED,
  });
});

it("loads GitHub media through the table, not the T3 server, even without agent access", async () => {
  state.agentReadable = false;
  state.paddockViewAtom = state.paddockSignedAtom;
  const media = {
    _tag: "github-media" as const,
    cwd: "/home/user/workspace/app",
    url: "https://github.com/user-attachments/assets/abc",
  };
  expect(useAssetUrlState(environmentId, media).state).toMatchObject({
    _tag: "Success",
    expiresAt: 3,
  });
  expect(state.paddockView).toHaveBeenCalledWith(environmentId, media);

  await useAssetUrlOpener(environmentId, media)();
  expect(state.openerOpen).toHaveBeenCalledWith(environmentId, media);
  useAssetUrlState(environmentId, media).retry();
  expect(state.paddockRetry.mock.calls).toEqual([[environmentId, media, { revision: null }]]);
  await expect(openAssetUrl(environmentId, media)).resolves.toMatchObject({
    url: "file:///cache/fresh.png",
  });
  expect(state.paddockOpen).toHaveBeenLastCalledWith(environmentId, media, {});
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(state.mint).not.toHaveBeenCalled();
});

it("reads a view again once on retry, at the view's revision and signing, opening nothing", () => {
  state.paddockViewAtom = state.paddockSignedAtom;
  useAssetUrlState(environmentId, paddockFile, "rev-2", STREAMED).retry();
  expect(state.paddockRetry.mock.calls).toEqual([
    [environmentId, paddockFile, { revision: "rev-2", signing: STREAMED }],
  ]);
  expect(state.openerOpen).not.toHaveBeenCalled();
  expect(state.paddockOpen).not.toHaveBeenCalled();

  useAssetUrlState(environmentId, paddockFile, "rev-2").retry({ wake: false });
  expect(state.paddockRetry.mock.calls[1]).toEqual([
    environmentId,
    paddockFile,
    { revision: "rev-2", wake: false },
  ]);

  useAssetUrlState(environmentId, resource).retry();
  expect(state.mint).toHaveBeenCalledWith({ environmentId, input: { resource } });
  expect(state.paddockRetry).toHaveBeenCalledTimes(2);
});
