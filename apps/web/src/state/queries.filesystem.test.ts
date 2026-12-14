import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  access: {
    canReadFiles: false,
    canWriteFiles: false,
    isPending: false,
    error: null as string | null,
  },
  searchAtom: {},
  searchRequests: vi.fn(),
  contentAtom: {},
  contentRequests: vi.fn(),
  contentError: null as string | null,
  contentData: {
    matches: [{ path: "src/index.ts", lineNumber: 3, lineContent: "a match", matchRanges: [] }],
    truncated: false,
  },
}));

vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(value: A) => [value, vi.fn()],
}));
vi.mock("./agentFiles", () => ({
  useAgentFilesAccess: () => state.access,
  searchAgentEntries: (target: unknown) => {
    state.searchRequests(target);
    return state.searchAtom;
  },
  searchAgentContents: (target: unknown) => {
    state.contentRequests(target);
    return state.contentAtom;
  },
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./threads", () => ({ useEnvironmentThread: vi.fn() }));
vi.mock("./vcs", () => ({ vcsEnvironment: {} }));
vi.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data:
      atom === state.searchAtom
        ? { entries: [{ path: "src/index.ts", kind: "file" }] }
        : atom === state.contentAtom
          ? state.contentData
          : null,
    error: atom === state.contentAtom ? state.contentError : null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

import { useComposerPathSearch, useProjectContentSearch } from "./queries";

const target = {
  environmentId: EnvironmentId.make("test-environment"),
  cwd: "/repo",
  query: "src",
};

beforeEach(() => {
  state.access = { canReadFiles: true, canWriteFiles: true, isPending: false, error: null };
  state.searchRequests.mockClear();
  state.contentRequests.mockClear();
  state.contentError = null;
});

const contentTarget = {
  ...target,
  query: " a match ",
  caseSensitive: true,
  wholeWord: true,
  useRegex: false,
};

it.each([
  { query: "", expected: "" },
  { query: "src", expected: "src" },
  { query: "a".repeat(256), expected: "a".repeat(256) },
  {
    query: ["a".repeat(86), "b".repeat(86), "c".repeat(86), "unique.ts"].join("/"),
    expected: ["a".repeat(86), "b".repeat(86), "c".repeat(82)].join("/"),
  },
  { query: `${"a".repeat(255)}😀/boundary.ts`, expected: "a".repeat(255) },
  { query: `${"a".repeat(254)}😀/boundary.ts`, expected: `${"a".repeat(254)}😀` },
])(
  "bounds the path search request while preserving query identity: $query",
  ({ query, expected }) => {
    const result = useComposerPathSearch({ ...target, query: ` ${query} ` });

    expect(state.searchRequests).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { cwd: target.cwd, query: expected, limit: 80 },
    });
    expect(result.searchedTarget).toMatchObject({ ...target, query });
    expect(result.searchedQuery).toBe(query);
    expect(result.isPending).toBe(false);
  },
);

it("explains an overlong content query instead of sending it", () => {
  const result = useProjectContentSearch({ ...contentTarget, query: "a".repeat(257) });

  expect(state.contentRequests).not.toHaveBeenCalled();
  expect(result.matches).toEqual([]);
  expect(result.isPending).toBe(false);
  expect(result.error).toMatch(/256/);
});

it("shows content-search denial before typing and never issues a request", () => {
  state.access = { canReadFiles: false, canWriteFiles: false, isPending: false, error: null };
  for (const query of ["", contentTarget.query]) {
    const result = useProjectContentSearch({ ...contentTarget, query });
    expect(result).toMatchObject({
      canReadFiles: false,
      isCheckingAccess: false,
      matches: [],
      error: "This connection cannot search host files.",
      isPending: false,
    });
  }
  expect(state.contentRequests).not.toHaveBeenCalled();
});

it("searches while the agent is known and drops matches once it is not", () => {
  expect(useProjectContentSearch(contentTarget)).toMatchObject({
    matches: state.contentData.matches,
    isPending: false,
  });

  state.contentRequests.mockClear();
  state.access = {
    canReadFiles: false,
    canWriteFiles: false,
    isPending: false,
    error: "This agent is not available.",
  };
  const result = useProjectContentSearch(contentTarget);
  expect(state.contentRequests).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    canReadFiles: false,
    matches: [],
    error: "This agent is not available.",
    isPending: false,
  });
});
