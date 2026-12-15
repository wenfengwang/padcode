import {
  paddockUsagePeriods,
  paddockUsageSummary,
  type EnvironmentUsageStatus,
  type PaddockUsageStatuses,
} from "@t3tools/client-runtime/paddock-usage";
import { EnvironmentId, type UsageSummaryInput } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  params: undefined as { tab?: string } | undefined,
  reads: [] as string[],
  refresh: vi.fn(),
  statuses: null as ((windowKey: string) => unknown) | null,
}));

vi.mock("react-native", () => ({ View: harness.Children }));
vi.mock("react-native-reanimated", () => {
  const motion = { duration: () => motion, delay: () => motion, reduceMotion: () => motion };
  return {
    default: { View: harness.Children },
    FadeIn: motion,
    ReduceMotion: { System: "system" },
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  useRoute: () => ({ params: harness.params }),
  useIsFocused: () => true,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: harness.Children }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({
    children,
    refreshControl,
  }: {
    children?: ReactNode;
    refreshControl?: ReactNode;
  }) => (
    <>
      {refreshControl}
      {children}
    </>
  ),
}));
vi.mock("../../components/ui/RefreshControl", () => ({
  RefreshControl: ({ onRefresh }: { onRefresh: () => void }) => (
    <button onClick={onRefresh}>Pull to refresh</button>
  ),
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    selected,
    onSelect,
  }: {
    options: ReadonlyArray<{ value: string | number; label: string }>;
    selected: string | number;
    onSelect: (value: string | number) => void;
  }) => (
    <div>
      {options.map((option) => (
        <button
          key={option.value}
          aria-pressed={option.value === selected}
          onClick={() => onSelect(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../lib/appState", () => ({ useReduceMotionEnabled: () => true }));
vi.mock("../layout/workspace-content-width", () => ({
  useWorkspaceSettledContentWidth: () => 390,
}));
vi.mock("../settings/components/SettingsScreen", () => ({ SettingsScreen: harness.Children }));
vi.mock("../settings/components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));
vi.mock("../../state/paddockUsage", () => ({
  paddockUsageStatusesAtom: (windowKey: string) => ({ windowKey }),
  refreshPaddockUsage: harness.refresh,
}));
vi.mock("../home/home-route-visibility", () => ({
  useAtomValueWhileVisible: ({ windowKey }: { windowKey: string }) => {
    harness.reads.push(windowKey);
    return harness.statuses!(windowKey);
  },
}));
vi.mock("./UsageAccessCard", () => ({ UsageAccessCard: () => null }));
vi.mock("./UsageDailyChart", () => ({ UsageDailyChart: () => <p>Daily chart</p> }));
vi.mock("./UsageLimitsSection", () => ({
  useRefreshLimits: () => ({ now: 0, failedLabels: [], refreshing: false, refresh: vi.fn() }),
}));
vi.mock("./UsageLimitsPooled", () => ({ UsageLimitsSection: () => <p>Limits view</p> }));
vi.mock("./usageProviders", () => ({
  PROVIDER_LABEL: { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", grok: "Grok" },
  useProviderColors: () => ({
    claude: "#d97757",
    codex: "#10a37f",
    opencode: "#888",
    grok: "#000",
  }),
  useUsageMixColors: () => ({
    input: "#1",
    cacheRead: "#2",
    cacheWrite: "#3",
    output: "#4",
    other: "#5",
    standard: "#6",
    fast: "#7",
    ultrafast: "#8",
  }),
}));

import { UsageRouteScreen } from "./UsageRouteScreen";

function agentUsage(windowKey: string): PaddockUsageStatuses {
  const agent = (id: string, label: string): EnvironmentUsageStatus => ({
    environmentId: EnvironmentId.make(id),
    label,
    isPending: false,
    canReadDiagnostics: true,
    accessRequests: [],
    isConnected: true,
    error: null,
    summary: null,
  });
  if (windowKey === "") {
    return { environments: [agent("agt_a", "Alpha")], agentsLoading: false, agentsError: null };
  }
  const window = JSON.parse(windowKey) as UsageSummaryInput;
  const lastDay = paddockUsagePeriods(window).at(-1)!;
  const summary = paddockUsageSummary({
    agentId: "agt_a",
    window,
    readings: [
      {
        period: lastDay,
        models: [
          {
            provider: "anthropic",
            scope: "deployment",
            model: "claude-sonnet-4-5",
            mode: null,
            usage: {
              inputTokens: 1_000,
              outputTokens: 500,
              cacheReadTokens: 2_000,
              cacheWriteTokens: 0,
            },
            requests: 4,
            errors: 0,
            durationMs: 900,
          },
        ],
      },
    ],
    readAt: lastDay.to,
  });
  return {
    environments: [{ ...agent("agt_a", "Alpha"), summary }],
    agentsLoading: false,
    agentsError: null,
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.params = undefined;
  harness.reads.length = 0;
  harness.refresh.mockClear();
  harness.statuses = agentUsage;
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

const button = (label: string) =>
  [...host.querySelectorAll("button")].find((element) => element.textContent === label);

// regression: #342 the Usage tab was hard-coded empty and opened on Limits
it("opens on cost with the agents' Paddock usage, and pull to refresh reads it again", () => {
  act(() => root.render(<UsageRouteScreen workspace />));

  expect(button("Cost")?.getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("Daily chart");
  expect(host.textContent).not.toContain("No activity in this window.");
  expect(host.textContent).toContain("claude-sonnet-4-5");
  expect(host.textContent).toContain("Processed tokens3.50K");
  const windowKey = harness.reads.at(-1)!;
  expect(JSON.parse(windowKey)).toMatchObject({ resolution: "day" });

  act(() => button("Pull to refresh")!.click());
  expect(harness.refresh).toHaveBeenCalledWith(windowKey);
});

it("shows the agents' token totals on the Tokens view", () => {
  act(() => root.render(<UsageRouteScreen workspace />));
  act(() => button("Tokens")!.click());

  expect(button("Tokens")?.getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("Processed tokens3.50K");
  expect(harness.reads.at(-1)).not.toBe("");
});

it("opens the limits view from the subscription widget without reading usage", () => {
  harness.params = { tab: "limits" };
  act(() => root.render(<UsageRouteScreen workspace />));

  expect(button("Limits")?.getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("Limits view");
  expect(harness.reads.at(-1)).toBe("");
});

it("waits for the agent list instead of asking to connect an environment", () => {
  harness.statuses = () => ({ environments: [], agentsLoading: true, agentsError: null });
  act(() => root.render(<UsageRouteScreen workspace />));
  expect(host.textContent).not.toContain("Connect an environment to see usage.");

  harness.statuses = () => ({ environments: [], agentsLoading: false, agentsError: "offline" });
  act(() => root.render(<UsageRouteScreen workspace={false} />));
  expect(host.textContent).toContain("offline");
});
