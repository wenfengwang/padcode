import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListResult,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const agent = EnvironmentId.make("agt_1");
const github = IssueTrackerKind.make("github");

const answer: IssueListResult = {
  viewers: { "github.com": "octo" },
  trackers: [
    {
      tracker: github,
      host: "github.com",
      projectCount: 1,
      capabilities: null,
      configured: true,
      detail: null,
    },
  ],
  entries: [
    {
      tracker: github,
      host: "github.com",
      scope: "acme/widgets",
      key: "7",
      displayKey: "#7",
      title: "Widgets crash on launch",
      url: "https://github.com/acme/widgets/issues/7",
      author: null,
      state: { category: "open", name: "Open" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
      projectId: ProjectId.make("/home/user/workspace"),
      projectTitle: "acme/widgets",
    },
  ],
  errors: [],
  nextCursors: {},
};

vi.mock("react-native", () => ({
  Keyboard: { dismiss: () => {} },
  Platform: { OS: "ios" },
  ScrollView: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: () => {} }) }));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: <T,>(props: {
    data: ReadonlyArray<T>;
    keyExtractor: (item: T) => string;
    renderItem: (info: { item: T }) => ReactNode;
    ListEmptyComponent?: ReactNode;
  }) =>
    props.data.length === 0
      ? props.ListEmptyComponent
      : props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        )),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Chip", () => ({ Chip: () => null }));
vi.mock("../../components/ui/EmptyState", () => ({
  EmptyState: (props: { title: string }) => <p>{props.title}</p>,
}));
vi.mock("../../components/ui/Pane", () => ({ usePaneRole: () => null }));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({ useContentTopInset: () => 0 }));
vi.mock("../../native/NativeScrollViewMarker", () => ({ NativeScrollView: () => null }));
vi.mock("../../native/native-layout-metrics", () => ({
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../../state/entities", () => ({ useProjects: () => [] }));
vi.mock("../../state/queries", () => ({ useDebouncedValue: (value: string) => value }));
vi.mock("../../state/issues", () => ({
  issueEnvironment: { listPage: { label: "listPage" }, rereadPage: { label: "rereadPage" } },
  useServesIssues: () => (environmentId: string) => environmentId === agent,
  useIssueList: (targets: ReadonlyArray<IssueListTarget>) => ({
    answers: targets.map((target) => [target.environmentId, answer] as const),
    fresh: new Map(),
    error: null,
    isPending: false,
    readAnswers: () => [],
    refresh: () => {},
  }),
}));
vi.mock("../../state/paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),
  readPaddockClient: vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({
    environments: [{ environmentId: agent, connectionState: "connected" }],
  }),
}));
vi.mock("../layout/workspace/ListFilterMenu", () => ({ ListFilterMenu: () => null }));
vi.mock("../layout/workspace/SavedViewsMenu", () => ({ SavedViewsMenu: () => null }));
vi.mock("../layout/workspace/useSearchScrollRestoration", () => ({
  useSearchScrollRestoration: () => {},
}));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => () => {},
}));
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabControls: () => ({
    getScrollOffset: () => 0,
    recordScrollOffset: () => {},
    dispatch: () => {},
    bottomClearance: 0,
  }),
  useWorkspaceTabsSelector: () => ({ searchMode: "resting", query: "", scrollOffset: 0 }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("./IssueListRow", () => ({
  IssueListRow: (props: { item: { title: string } }) => <p>{props.item.title}</p>,
}));

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { sandboxActivity } from "../../state/sandboxActivity";
import { IssuesScreen } from "./IssuesScreen";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("lists the GitHub issues of an agent's repositories", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<IssuesScreen />));
  expect(container.textContent).toContain("Widgets crash on launch");
  expect(container.textContent).not.toContain("Issues unavailable");
  act(() => root.unmount());
});

it("acts on the agents' sandboxes only while its pane is the shown one", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const render = (active: boolean) =>
    act(() =>
      root.render(
        <NativeWorkspaceTabActivityContext value={{ active, isActive: () => active }}>
          <IssuesScreen />
        </NativeWorkspaceTabActivityContext>,
      ),
    );
  const acted = vi.spyOn(sandboxActivity, "userAction");
  render(false);
  expect(acted).not.toHaveBeenCalled();
  render(true);
  expect(acted.mock.calls).toEqual([[agent]]);
  render(false);
  render(true);
  expect(acted.mock.calls).toEqual([[agent], [agent]]);
  act(() => root.unmount());
});
