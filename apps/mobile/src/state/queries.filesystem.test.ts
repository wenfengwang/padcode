import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  access: {
    canReadFiles: false,
    canWriteFiles: false,
    canOperateThreads: false,
    canUseTerminal: false,
    canReadUsage: false,
    isPending: true,
    error: null as string | null,
  },
  searchAtom: {},
  searchRequests: vi.fn(),
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(value: A) => [value, vi.fn()],
}));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return { ...gt, useGT: () => sourceGT, useMessages: () => gt.mFallback };
});
vi.mock("./agentFiles", () => ({
  useAgentAccess: () => state.access,
  searchAgentEntries: (target: unknown) => {
    state.searchRequests(target);
    return state.searchAtom;
  },
}));
vi.mock("./pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: {} }));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./threads", () => ({ useEnvironmentThread: vi.fn() }));
vi.mock("./vcs", () => ({ vcsEnvironment: {} }));
vi.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data: atom === state.searchAtom ? { entries: [{ path: "src/index.ts", kind: "file" }] } : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

import { useComposerPathSearch } from "./queries";

const target = {
  environmentId: EnvironmentId.make("test-environment"),
  cwd: "/repo",
  query: "src",
};

beforeEach(() => {
  state.access = {
    canReadFiles: false,
    canWriteFiles: false,
    canOperateThreads: false,
    canUseTerminal: false,
    canReadUsage: false,
    isPending: true,
    error: null,
  };
  state.searchRequests.mockClear();
});

const granted = {
  canReadFiles: true,
  canWriteFiles: true,
  canOperateThreads: true,
  canUseTerminal: true,
  canReadUsage: true,
  isPending: false,
  error: null,
};

it("keeps a file search pending until the agent list loads, then shows matches", () => {
  expect(useComposerPathSearch(target)).toMatchObject({
    entries: [],
    error: null,
    isPending: true,
  });
  state.access = granted;
  expect(useComposerPathSearch(target)).toMatchObject({
    entries: [{ path: "src/index.ts", kind: "file" }],
    error: null,
    isPending: false,
  });
});

it("searches workspace entries for a bare @", () => {
  state.access = granted;
  useComposerPathSearch({ ...target, query: "" });
  expect(state.searchRequests).toHaveBeenCalledExactlyOnceWith({
    environmentId: target.environmentId,
    input: { cwd: target.cwd, query: "", limit: 20 },
  });
});
