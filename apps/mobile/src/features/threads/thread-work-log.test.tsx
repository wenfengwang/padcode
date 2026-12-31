import type { Item } from "@paddockai/client";
import { paddockVisibleTurnItems } from "@t3tools/client-runtime/paddock-timeline";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mFallback } from "gt-react-native";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const rendered = vi.hoisted(() => ({
  images: [] as string[],
  actionsSources: [] as unknown[],
  fetched: [] as unknown[],
  symbols: [] as Array<{ name: unknown; tint: unknown }>,
}));
const { passthrough } = vi.hoisted(() => ({
  passthrough: (props: { children?: ReactNode }) => props.children ?? null,
}));

vi.mock("react-native", () => ({
  Animated: { View: passthrough },
  Pressable: passthrough,
  ScrollView: passthrough,
  StyleSheet: { create: <A,>(styles: A) => styles, absoluteFill: {} },
  Text: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  View: passthrough,
  useAnimatedValue: () => ({}),
}));
vi.mock("react-native-reanimated", () => {
  const transition = { duration: () => transition, reduceMotion: () => transition };
  return {
    default: { View: passthrough },
    FadeIn: transition,
    FadeOut: transition,
    LinearTransition: transition,
    ReduceMotion: {},
    useAnimatedScrollHandler: () => undefined,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value, set: () => {}, get: () => value }),
    withTiming: (value: unknown) => value,
  };
});
vi.mock("react-native-svg", () => ({
  default: passthrough,
  Defs: passthrough,
  LinearGradient: passthrough,
  Rect: passthrough,
  Stop: passthrough,
}));
vi.mock("@expo/ui/community/masked-view", () => ({ MaskedView: passthrough }));
vi.mock("@legendapp/list/reanimated", () => ({ AnimatedLegendList: () => null }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("expo-haptics", () => ({}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/PadcodeMark", () => ({ PadcodeMark: () => null }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: unknown; tintColorClassName?: unknown }) => {
    rendered.symbols.push({ name: props.name, tint: props.tintColorClassName });
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/FilePreviewGallery", () => ({ FilePreviewGallery: passthrough }));
vi.mock("./ThreadMarkdownImage", () => ({
  ThreadMarkdownImageView: (props: { uri: string; actionsSource?: unknown }) => {
    rendered.images.push(props.uri);
    rendered.actionsSources.push(props.actionsSource);
    return null;
  },
}));
vi.mock("./thread-subagent-group", () => ({ ThreadSubagentGroup: () => null }));
vi.mock("./ProposedPlanCard", () => ({ ProposedPlanCard: () => null }));
vi.mock("./work-log-layout", () => ({
  WorkLogLabel: (props: { children?: ReactNode; tone?: string }) => (
    <span data-tone={props.tone}>{props.children}</span>
  ),
  WorkLogBlock: passthrough,
  WorkLogRows: passthrough,
  WorkLogIconSlot: passthrough,
  WorkLogPressable: passthrough,
}));
vi.mock("./QuestionAnswerHistory", () => ({ QuestionAnswerHistory: () => null }));
vi.mock("./thread-command-output", () => ({
  ThreadCommandOutput: () => null,
  useCommandOutputStreaming: () => false,
}));
vi.mock("./markdownCodeHighlightState", () => ({ useMarkdownCodeHighlight: () => null }));
vi.mock("./BrowserAppIcon", () => ({ BrowserAppIcon: () => null }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => () => {} }));
vi.mock("./work-shimmer-steps", () => ({ startShimmerSteps: () => () => {} }));
vi.mock("../pull-requests/pullRequestGlyphs", () => ({ PullRequestGlyph: () => null }));
vi.mock("../../lib/appState", () => ({
  useAppActive: () => true,
  useReduceMotionEnabled: () => false,
}));
vi.mock("../../lib/highlights", () => ({
  highlightCommand: () => null,
  withTokenStarts: (lines: unknown) => lines,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: async () => true }));
vi.mock("../../state/threads", () => ({ environmentThreadDetails: {}, threadEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));
vi.mock("../../state/queries", () => ({
  useTurnItemDetail: (target: unknown) => {
    if (target !== null) rendered.fetched.push(target);
    return { data: null, error: null, isPending: target !== null };
  },
}));
vi.mock("../../state/assets", () => ({ useAssetUrl: () => null }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useThreadShell: () => null,
}));
vi.mock("../../state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  const notAgent = Atom.make(false);
  return { agentEnvironmentIdsAtom: Atom.make(new Set<string>()), isAgentAtom: () => notAgent };
});
vi.mock("../../state/presentation", () => ({ environmentPresentations: {} }));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));

import { buildThreadFeed } from "../../lib/threadActivity";
import { ThreadWorkLog } from "./thread-work-log";

const png = "iVBORw0KGgo=";
const stamp = { occurredAt: "2026-12-15T10:00:00.000Z", recordedAt: null };
const turnHead = {
  id: "trn_1",
  threadId: "main",
  generation: 1,
  index: 1,
  origin: "user",
  triggers: null,
  harnessTurnId: null,
  state: "completed",
  reason: null,
  error: null,
  stats: null,
  results: [],
  stoppedBy: null,
  startedAt: stamp,
  endedAt: stamp,
  position: "0000000001",
  modelMessageStops: {},
};

const written = { replyTo: null, metadata: {} };

function paddockToolRow(input: unknown = {}) {
  const items = paddockVisibleTurnItems({
    sessionId: "ses_1",
    harness: "claude-code",
    nodes: [
      {
        kind: "turn",
        turn: turnHead as never,
        entries: [
          {
            kind: "item" as const,
            item: {
              id: "itm_shot",
              threadId: "main",
              turnId: "trn_1",
              at: stamp,
              position: "itm_shot",
              message: {
                ...written,
                id: "itm_shot",
                kind: "assistant.tool_call",
                tool: "mcp",
                rawName: "mcp__playwright__browser_take_screenshot",
                input,
              },
              state: "done",
              result: {
                message: {
                  ...written,
                  id: "itm_shot_out",
                  kind: "assistant.tool_result",
                  tool: "mcp",
                  output: [
                    { type: "text", text: "Took a screenshot" },
                    { type: "image", data: png, mimeType: "image/png" },
                  ],
                  isError: false,
                },
                at: stamp,
              },
            },
          },
        ],
      },
    ],
    threads: new Map(),
    tasks: new Map(),
    resolve: mFallback,
  });
  const activity = buildThreadFeed(items, { resolve: mFallback }).flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  )[0];
  if (activity === undefined) throw new Error("expected a tool row");
  return activity;
}

function renderOpened(row: ReturnType<typeof paddockToolRow>, expanded = true) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  rendered.images.length = 0;
  rendered.actionsSources.length = 0;
  rendered.fetched.length = 0;
  rendered.symbols.length = 0;
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <ThreadWorkLog
        activities={[row]}
        anchorKey="anchor"
        environmentId={EnvironmentId.make("agt_1")}
        threadId={ThreadId.make("ses_1")}
        copiedRowId={null}
        expandedRows={expanded ? { [row.id]: true } : {}}
        rowSizing={{} as never}
        scrollPositions={new Map()}
        iconSubtleColor="gray"
        edgeFadeColor="white"
        themeAppearance="light"
        onCopyRow={() => {}}
        onToggleRow={() => {}}
        renderImage={() => null}
        renderReasoning={() => null}
        onPressPreview={() => {}}
      />,
    ),
  );
  return { container, [Symbol.dispose]: () => act(() => root.unmount()) };
}

it("shows a Paddock tool row's own output text and image when it is opened", () => {
  const row = paddockToolRow();
  expect(row).toMatchObject({ canExpand: true, fetchesDetail: false });
  using view = renderOpened(row);
  expect(view.container.textContent).toContain("Took a screenshot");
  expect(rendered.images).toEqual([`data:image/png;base64,${png}`]);
  expect(rendered.actionsSources).toEqual([
    {
      uri: `data:image/png;base64,${png}`,
      name: "mcp__playwright__browser_take_screenshot-itm_shot.png",
      mimeType: "image/png",
    },
  ]);
  expect(rendered.fetched).toEqual([]);
});

it("shows a fetching tool row's own images while its full detail loads", () => {
  const row = paddockToolRow({ truncated: true, summary: "{ url: … }" });
  expect(row).toMatchObject({ canExpand: true, fetchesDetail: true });
  using view = renderOpened(row);
  expect(rendered.fetched).toHaveLength(1);
  expect(rendered.images).toEqual([`data:image/png;base64,${png}`]);
  expect(view.container.textContent).toContain("Took a screenshot");
});

it("draws a warning notice with a warning sign in amber and an error notice in red", () => {
  const notice = (id: string, type: string, data: object) =>
    ({ id, turnId: null, at: stamp, position: null, type, data }) as never;
  const items = paddockVisibleTurnItems({
    sessionId: "ses_1",
    harness: "claude-code",
    nodes: [
      {
        kind: "marker",
        marker: notice("evt_hung", "agent.sandbox.rebooted", { reason: "daemon_hung" }),
      },
      {
        kind: "marker",
        marker: notice("evt_refused", "agent.sandbox.failed", { reason: "refused", message: "" }),
      },
      {
        kind: "marker",
        marker: notice("evt_stopped", "agent.sandbox.failed", {
          reason: "daemon_hung",
          message: "",
        }),
      },
      {
        kind: "marker",
        marker: notice("evt_cold", "agent.sandbox.rebooted", { reason: "cold_boot" }),
      },
    ],
    threads: new Map(),
    tasks: new Map(),
    resolve: mFallback,
  });
  const drawn = buildThreadFeed(items, { resolve: mFallback })
    .flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []))
    .map((row) => {
      using view = renderOpened(row);
      const label = view.container.querySelector("[data-tone]");
      return {
        text: label?.textContent,
        tone: label?.getAttribute("data-tone"),
        symbol: rendered.symbols[0],
      };
    });
  expect(drawn).toEqual([
    {
      text: "The sandbox restarted because the agent's runtime stopped responding.",
      tone: "warning",
      symbol: { name: "exclamationmark.triangle", tint: "accent-warning-foreground" },
    },
    {
      text: "The sandbox could not start.",
      tone: "danger",
      symbol: {
        name: { ios: "exclamationmark.triangle", android: "error" },
        tint: "accent-adaptive-rose-600-400",
      },
    },
    {
      text: "The sandbox was stopped because the agent's runtime stopped responding and restarts did not help. Send a message to try again.",
      tone: "danger",
      symbol: {
        name: { ios: "exclamationmark.triangle", android: "error" },
        tint: "accent-adaptive-rose-600-400",
      },
    },
    {
      text: "The sandbox restarted.",
      tone: "default",
      symbol: { name: { ios: "bolt", android: "bolt" }, tint: undefined },
    },
  ]);
});

describe("Paddock error rows", () => {
  const raw =
    'API Error: 503 {"error":{"message":"No available accounts","type":"api_error"},"type":"error"}';
  const error = (
    id: string,
    retrying: boolean,
    attempt: number | null,
    httpStatus: number | null,
  ): Item => ({
    id,
    threadId: "main",
    turnId: "trn_1",
    at: stamp,
    position: id,
    type: "session.error.raised",
    state: "complete",
    data: {
      type: "model_unavailable",
      message: retrying ? "No available accounts" : raw,
      retrying,
      attempt,
      httpStatus,
    },
  });
  const text = (id: string, value: string): Item => ({
    id,
    threadId: "main",
    turnId: "trn_1",
    at: stamp,
    position: id,
    message: {
      ...written,
      id,
      kind: "assistant.text",
      text: value,
      phase: null,
    },
    state: "complete",
  });
  const retries = [error("e1", true, 1, 503), error("e2", true, 2, 503)];
  const errorRow = (entries: ReadonlyArray<Item>, turn: object = {}) => {
    const items = paddockVisibleTurnItems({
      sessionId: "ses_1",
      harness: "claude-code",
      nodes: [
        {
          kind: "turn",
          turn: { ...turnHead, ...turn } as never,
          entries: entries.map((item) => ({ kind: "item" as const, item })),
        },
      ],
      threads: new Map(),
      tasks: new Map(),
      resolve: mFallback,
    });
    const row = buildThreadFeed(items, { resolve: mFallback }).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0];
    if (row === undefined) throw new Error("expected an error row");
    return row;
  };

  it("titles a retry row by its state and opens it to the raw error text, never JSON", () => {
    const drawn = [
      errorRow(retries, { state: "running", endedAt: null }),
      errorRow([...retries, text("t1", "Done.")]),
    ].map((row) => {
      using view = renderOpened(row);
      const label = view.container.querySelector("[data-tone]");
      return {
        label: label?.textContent,
        tone: label?.getAttribute("data-tone"),
        symbol: rendered.symbols[0],
        text: view.container.textContent,
      };
    });
    expect(drawn.map(({ text: _text, ...row }) => row)).toEqual([
      {
        label: "Retrying provider (2)",
        tone: "default",
        symbol: { name: { ios: "bolt", android: "bolt" }, tint: undefined },
      },
      {
        label: "Provider recovered (2 retries)",
        tone: "default",
        symbol: { name: { ios: "checkmark", android: "check" }, tint: undefined },
      },
    ]);
    for (const row of drawn) {
      expect(row.text).toContain("No available accounts");
      expect(row.text).not.toContain("sourceItemId");
      expect(row.text).not.toContain('"visibility"');
    }
  });

  it("titles a failed turn's card by its error type and folds the raw error until opened", () => {
    const final = error("e3", false, null, null);
    const failed = errorRow([...retries, final, text("t1", raw)], {
      state: "failed",
      reason: "model_unavailable",
      error: final,
    });
    expect(failed).toMatchObject({
      summary: "Model service temporarily unavailable (503)",
      canExpand: true,
    });
    {
      using folded = renderOpened(failed, false);
      expect(folded.container.textContent).toContain("Model service temporarily unavailable (503)");
      expect(folded.container.textContent).not.toContain("API Error");
    }
    using opened = renderOpened(failed);
    expect(opened.container.textContent).toContain(raw);
    expect(opened.container.textContent).not.toContain("sourceItemId");
  });
});
