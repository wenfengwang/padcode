import type { ResolvedKeybindingsConfig, ScopedThreadRef } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const state = vi.hoisted(() => ({
  keybindings: [] as ResolvedKeybindingsConfig,
  params: {} as Record<string, string>,
  workspaceAvailable: true,
  navigate: vi.fn(),
  setShortcuts: vi.fn(async () => undefined),
  toast: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => state.keybindings) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useParams: (() => state.params) as never,
}));
vi.mock(import("../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("../connection/catalog"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: Atom.make({
        isReady: true,
        entries: new Map([["remote", { target: { _tag: "DirectConnectionTarget" } }]]),
      }) as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const live = Atom.make({ status: "live" });
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: (() => live) as never,
    },
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ projectId: "project-1", worktreePath: null })) as never,
  readProject: (() =>
    state.workspaceAvailable ? { workspaceRoot: "/work/project" } : null) as never,
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { useClosedViewStore } from "../closedViewStore";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { writePullRequestListPreferences } from "./pullRequest/pullRequestListPreferences";
import { ReopenClosedViewShortcut } from "./ReopenClosedViewShortcut";

const ref = { environmentId: "remote", threadId: "thread-1" } as ScopedThreadRef;
let menuAction: ((action: string) => void) | undefined;

function setup() {
  vi.clearAllMocks();
  Object.assign(state, {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    params: {},
    workspaceAvailable: true,
  });
  state.navigate.mockResolvedValue(undefined);
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
}

async function renderShortcut() {
  await using stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64"));
  window.desktopBridge = {
    preview: { setForwardedShortcuts: state.setShortcuts },
    onMenuAction: (listener: (action: string) => void) => {
      menuAction = listener;
      return () => {
        menuAction = undefined;
      };
    },
  } as unknown as NonNullable<typeof window.desktopBridge>;
  stack.defer(() => {
    delete window.desktopBridge;
  });
  const screen = stack.use(await render(<ReopenClosedViewShortcut />));
  const environment = stack.move();
  return {
    router: screen.router!,
    /** Attaches an element to the document until the test ends. */
    append(element: HTMLElement) {
      document.body.append(element);
      environment.defer(() => element.remove());
      return element;
    },
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

function press(target: Element = document.body) {
  const event = new KeyboardEvent("keydown", {
    key: "T",
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("root reopen shortcut", () => {
  it.each(["files", "file"] as const)(
    "keeps a failed %s restore retryable without blocking older history",
    async (kind) => {
      setup();
      const store = useClosedViewStore.getState();
      const older = store.remember({
        kind: "panel-tab",
        threadRef: ref,
        surface: { kind: "diff", id: "diff" },
      });
      const failed = store.remember({
        kind: "panel-tab",
        threadRef: ref,
        surface:
          kind === "files"
            ? { kind: "files", id: "files" }
            : {
                kind: "file",
                id: "file:src/app.ts",
                relativePath: "src/app.ts",
                revealLine: null,
                revealRequestId: 0,
              },
      });
      state.workspaceAvailable = false;
      await using _view = await renderShortcut();
      await act(() => {
        press();
      });
      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([
        older,
        failed,
      ]);
      expect(state.navigate).not.toHaveBeenCalled();
      await act(() => {
        menuAction?.("view.reopenClosed");
      });
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
      ).toBe("diff");
      expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([failed]);
      state.workspaceAvailable = true;
      await act(() => {
        press();
      });
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).activeSurfaceId,
      ).toBe(kind === "file" ? "file:src/app.ts" : "files");
      expect(useClosedViewStore.getState().entries).toEqual([]);
    },
  );
  it("includes the reopened issue selection in the /issues URL", async () => {
    setup();
    const issueSurface = {
      id: "issue:remote:project-1:github:github.com:pingdotgg/t3code:42" as const,
      kind: "issue" as const,
      environmentId: "remote",
      projectId: "project-1",
      tracker: "github",
      host: "github.com",
      scope: "pingdotgg/t3code",
      key: "42",
    };
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: ISSUES_PANEL_REF,
      surface: issueSurface,
    });
    await using _view = await renderShortcut();

    await act(() => {
      press();
    });

    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/issues",
        search: expect.objectContaining({
          selectedEnvironmentId: "remote",
          selectedProjectId: "project-1",
          selectedHost: "github.com",
          tracker: "github",
          scope: "pingdotgg/t3code",
          key: "42",
        }),
      }),
    );
  });

  it("reopens a closed pull request tab from another route with saved list preferences and no foreign search params", async () => {
    setup();
    window.localStorage.removeItem("t3.pullRequests.preferences");
    using _cleanup = {
      [Symbol.dispose]: () => window.localStorage.removeItem("t3.pullRequests.preferences"),
    };
    writePullRequestListPreferences({ involvement: "reviewing", state: "merged" });
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: PULL_REQUESTS_PANEL_REF,
      surface: {
        id: "pull-request:remote:project-1:github.com:pingdotgg/t3code#42",
        kind: "pull-request",
        environmentId: "remote",
        projectId: "project-1",
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 42,
      },
    });

    const history = createMemoryHistory({
      initialEntries: [
        "/issues?who=assigned&status=closed&q=login&host=linear.app&tracker=linear&scope=ENG&key=ENG-12",
      ],
    });
    const root = createRootRoute({
      component: () => (
        <>
          <ReopenClosedViewShortcut />
          <Outlet />
        </>
      ),
    });
    const router = createRouter({
      history,
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "issues" }),
        createRoute({ getParentRoute: () => root, path: "pull-requests" }),
      ]),
    });
    state.navigate.mockImplementation(router.navigate);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _view = await render(<RouterProvider router={router} />, { router: false });

    await act(() => {
      press();
    });

    expect(router.state.location.pathname).toBe("/pull-requests");
    expect(router.state.location.search).toEqual({
      involvement: "reviewing",
      state: "merged",
      repository: "pingdotgg/t3code",
      number: 42,
      selectedProjectId: "project-1",
      selectedHost: "github.com",
      selectedEnvironmentId: "remote",
    });
  });

  it("forwards address-bar focus, zoom, and panel new and close from a focused desktop page", async () => {
    setup();
    await using _shortcut = await renderShortcut();
    expect(state.setShortcuts).toHaveBeenLastCalledWith(
      expect.arrayContaining(
        [
          "preview.focusUrl",
          "preview.zoomIn",
          "preview.zoomOut",
          "preview.resetZoom",
          "rightPanel.new",
          "rightPanel.close",
        ].map((command) => expect.objectContaining({ command })),
      ),
    );
  });

  it("waits to reopen a closed tab while a confirmation dialog is open", async () => {
    setup();
    const id = useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef: ref,
      surface: { kind: "files", id: "files" },
    });
    await using view = await renderShortcut();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    const cancel = document.createElement("button");
    cancel.type = "button";
    dialog.append(cancel);
    view.append(dialog);
    cancel.focus();

    const event = await act(() => press(cancel));

    expect(event.defaultPrevented).toBe(true);
    expect(state.navigate).not.toHaveBeenCalled();
    expect(useClosedViewStore.getState().entries.map((entry) => entry.id)).toEqual([id]);
  });
});
