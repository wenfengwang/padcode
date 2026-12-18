import { AgentFileReadMismatchError } from "@t3tools/client-runtime/agent-files";
import { createPaddockAgentFileAtoms } from "@t3tools/client-runtime/state/paddock-agent-files";
import { createPaddockSandboxActivity } from "@t3tools/client-runtime/state/paddock-sandbox";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import {
  expoFetchPaddockClient,
  loadReactNativeResponse,
} from "../../state/reactNativeBlob.test-support";

const { harness, stub } = vi.hoisted(() => ({
  harness: {
    appBars: [] as Array<{ menus?: Array<{ items: Array<{ id: string }> }> }>,
    copiedPaths: [] as Array<string | null>,
    results: new Map<unknown, unknown>(),
    shown: [] as Array<{ readonly title?: unknown; readonly detail?: unknown }>,
    sources: [] as Array<string>,
  },
  stub: () => null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-svg", () => ({
  default: stub,
  Defs: stub,
  LinearGradient: stub,
  Rect: stub,
  Stop: stub,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: () => ({}), push: () => ({}) },
  useNavigation: () => ({ canGoBack: () => true, goBack: () => {}, dispatch: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => harness.results.get(atom) ?? { _tag: "Initial" },
  useAtomRefresh: () => () => {},
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: () => "session" },
}));
vi.mock("../../state/query", async (importOriginal) => {
  const query = await importOriginal<typeof import("../../state/query")>();
  return {
    useEnvironmentQuery: (atom: never) =>
      atom === "metadata"
        ? { data: { kind: "file" }, error: null, isSuccess: true, failure: null }
        : query.useEnvironmentQuery(atom),
  };
});
vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ isReady: true, presentation: null }),
}));
vi.mock("../../state/agentFiles", () => ({
  agentFileMetadata: () => "metadata",
  readAgentFileQuery: () => "read",
  useAgentAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    isPending: false,
    error: null,
  }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: "env" },
    selectedThreadProject: { title: "App", workspaceRoot: "/repo" },
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/repo" }),
}));
vi.mock("../../state/mediaActions", () => ({ useMediaActions: () => ({ actions: [] }) }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: stub,
  useAdaptiveWorkspaceLayout: () => ({ toggleAuxiliaryPane: () => {} }),
  useWorkspacePaneState: () => ({
    fileInspector: { supported: false },
    panes: { auxiliaryPaneVisible: false },
  }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({
    appearance: { codeWordBreak: false },
    setCodeWordBreak: () => {},
    themeAppearance: "dark",
  }),
}));
vi.mock("../threads/ThreadRouteScreen", () => ({ ThreadRouteScreen: stub }));
vi.mock("./agentFilePreview", () => ({
  MOBILE_PREVIEW_COPY_MAX_BYTES: 1024,
  useAgentFileCopy: (input: { path: string | null }) => {
    harness.copiedPaths.push(input.path);
    return {
      uri: input.path === null ? null : `file:///cache/copy/${encodeURIComponent(input.path)}`,
      failed: false,
    };
  },
  useAgentFileDecodedText: () => ({ _tag: "Initial" }),
}));
vi.mock("./useFullFileText", () => ({
  MOBILE_FULL_FILE_MAX_BYTES: 1,
  useFullFileText: () => null,
}));
vi.mock("./useFileTreeEntries", () => ({ useFileTreeEntries: () => ({ refresh: () => {} }) }));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: (props: (typeof harness.appBars)[number]) => {
    harness.appBars.push(props);
    return null;
  },
}));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: (typeof harness.shown)[number]) => {
    harness.shown.push(props);
    return null;
  },
}));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: stub }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: stub }));
vi.mock("../../lib/attachmentDownload", () => ({ openAttachmentInViewer: async () => {} }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: () => {} }));
vi.mock("./DelimitedFilePreview", () => ({ DelimitedFilePreview: stub }));
vi.mock("./AudioFilePreview", () => ({ AudioFilePreview: stub }));
vi.mock("./EpubFilePreview", () => ({ EpubFilePreview: stub }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: stub, FilePreviewNotice: stub }));
vi.mock("./FileMarkdownPreview", () => ({ FileMarkdownPreview: stub }));
vi.mock("./FileTreeBrowser", () => ({ FileTreeBrowser: stub }));
vi.mock("./preload-workspace-file", () => ({ preloadWorkspaceFileContents: () => {} }));
vi.mock("./SourceFileSurface", () => ({
  SourceFileSurface: (props: { readonly contents: string }) => {
    harness.sources.push(props.contents);
    return null;
  },
}));
vi.mock("./WorkspaceFileImagePreview", () => ({ WorkspaceFileImagePreview: stub }));
vi.mock("./WorkspaceFilePreviewError", () => ({ WorkspaceFilePreviewError: stub }));
vi.mock("./WorkspaceFileVideoPreview", () => ({ WorkspaceFileVideoPreview: stub }));
vi.mock("./WorkspaceFileWebPreview", () => ({ WorkspaceFileWebPreview: stub }));

import { ThreadFileScreen } from "./ThreadFilesRouteScreen";

function fileMenuIds(path: readonly string[]) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  harness.appBars.length = 0;
  harness.copiedPaths.length = 0;
  harness.shown.length = 0;
  harness.sources.length = 0;
  try {
    const route = { params: { environmentId: "env", threadId: "thread", path: [...path] } };
    const props = { route } as unknown as Parameters<typeof ThreadFileScreen>[0];
    act(() => root.render(<ThreadFileScreen {...props} />));
    return harness.appBars.at(-1)?.menus?.[0]?.items.map((item) => item.id) ?? [];
  } finally {
    act(() => root.unmount());
    container.remove();
  }
}

it("offers Open PDF for a workspace PDF with # in its name", () => {
  expect(fileMenuIds(["docs", "Invoice #42.pdf"])).toContain("open-pdf");
});

it("previews a workspace page from its copy in the app cache", () => {
  expect(fileMenuIds(["site", "index.html"])).toContain("open-browser");
  expect(harness.copiedPaths).toContain("/repo/site/index.html");
});

it("copies nothing for a source file", () => {
  fileMenuIds(["src", "main.ts"]);
  expect(harness.copiedPaths.every((path) => path === null)).toBe(true);
});

it("shows File unavailable, not the text React Native's Response makes up, for a workspace file", async () => {
  const native = loadReactNativeResponse();
  const file = new TextEncoder().encode("# merged\n\n" + "candidate | score\n".repeat(3000));
  const { client } = expoFetchPaddockClient(native.Headers, file);
  const environmentId = EnvironmentId.make("env");
  const files = createPaddockAgentFileAtoms(
    () => client,
    () => Promise.reject(new Error("no exec")),
    createPaddockSandboxActivity({
      readAgents: async () => [{ id: environmentId, sandbox: { state: "awake" as const } }],
    }),
  );
  const input = { cwd: "/repo", relativePath: "notes.md" };
  const query = files.readAgentFileQuery({ environmentId, input });
  const registry = AtomRegistry.make();
  try {
    using _globals = native.asGlobals();
    await expect(
      files.readAgentFile(environmentId, input, new AbortController().signal),
    ).rejects.toEqual(
      new AgentFileReadMismatchError({ start: 0, expected: file.length, received: 23 }),
    );
    registry.mount(query);
    await vi.waitFor(() => expect(AsyncResult.isInitial(registry.get(query))).toBe(false));
    harness.results.set("read", registry.get(query));
  } finally {
    registry.dispose();
  }
  try {
    fileMenuIds(["notes.md"]);
  } finally {
    harness.results.delete("read");
  }

  expect(harness.sources).toEqual([]);
  expect(harness.shown.at(-1)).toMatchObject({
    title: "File unavailable",
    detail: "Failed to read workspace file 'notes.md' in '/repo'.",
  });
});
