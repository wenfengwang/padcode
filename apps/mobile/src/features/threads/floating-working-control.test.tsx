import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("react-native", () => ({
  Pressable: (props: {
    children: ReactNode;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-description={props.accessibilityHint}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
  View: Slot,
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("react-native-reanimated", () => {
  const animation = {
    duration: () => animation,
    delay: () => animation,
    reduceMotion: () => animation,
  };
  return {
    default: { View: Slot, createAnimatedComponent: () => Slot },
    Easing: { out: () => () => 0, cubic: () => 0 },
    FadeIn: animation,
    FadeOut: animation,
    ReduceMotion: { System: "system" },
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => true,
    useSharedValue: (value: unknown) => ({ value, set: () => {} }),
    withTiming: (value: unknown) => value,
  };
});
vi.mock("expo-glass-effect", () => ({ GlassContainer: Slot, GlassView: Slot }));
vi.mock("uniwind", () => ({ withUniwind: () => Slot }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("./thread-work-log", () => ({ ShimmeringWorkContent: () => null }));

import { FloatingWorkingControl } from "./floating-working-control";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

const renderControl = (
  props: Partial<Parameters<typeof FloatingWorkingControl>[0]> = {},
): Parameters<typeof FloatingWorkingControl>[0] => {
  const all = {
    colorScheme: "light" as const,
    status: null,
    showScrollToEnd: false,
    onScrollToEnd: () => {},
    agents: null,
    onOpenAgents: vi.fn(),
    commandsCount: 0,
    onOpenCommands: vi.fn(),
    queuedCount: 0,
    sentCount: 0,
    onOpenQueue: vi.fn(),
    ...props,
  };
  act(() => root.render(<FloatingWorkingControl {...all} />));
  return all;
};

it("shows the capsule while only background commands run after the turn has ended", () => {
  const props = renderControl({ commandsCount: 2 });
  const commands = container.querySelector<HTMLButtonElement>(
    '[aria-label="Open commands, 2 commands running"]',
  );
  expect(commands?.textContent).toBe("2");
  act(() => commands!.click());
  expect(props.onOpenCommands).toHaveBeenCalledOnce();
  expect(props.onOpenAgents).not.toHaveBeenCalled();
});

it("puts the commands segment beside the agents segment, each opening its own tab", () => {
  const props = renderControl({
    agents: { label: "1/2", accessibilityLabel: "1 of 2 agents working" },
    commandsCount: 1,
  });
  const segments = Array.from(container.querySelectorAll("button")).map((segment) =>
    segment.getAttribute("aria-label"),
  );
  expect(segments).toEqual([
    "Open agents, 1 of 2 agents working",
    "Open commands, 1 command running",
  ]);
  act(() => container.querySelector<HTMLButtonElement>("button")!.click());
  expect(props.onOpenAgents).toHaveBeenCalledOnce();
  expect(props.onOpenCommands).not.toHaveBeenCalled();
});

it("hides the capsule once nothing runs", () => {
  renderControl();
  expect(container.innerHTML).toBe("");
});

it.each([
  {
    counts: { queuedCount: 2, sentCount: 0 },
    text: "2 queued",
    label: "Open queue, 2 messages",
    hint: "Opens queued messages to send now, edit, or remove",
  },
  {
    counts: { queuedCount: 0, sentCount: 1 },
    text: "1 sent",
    label: "Open queue, 1 sent",
    hint: "Shows messages already sent to the agent, which can't be edited or removed",
  },
  {
    counts: { queuedCount: 1, sentCount: 2 },
    text: "1 queued, 2 sent",
    label: "Open queue, 1 queued, 2 sent",
    hint: "Opens queued messages to send now, edit, or remove. Messages already sent can't be changed.",
  },
])("says $text and offers only what those messages allow", ({ counts, text, label, hint }) => {
  const props = renderControl(counts);
  const queue = container.querySelector("button")!;
  expect(queue.textContent).toBe(text);
  expect(queue.getAttribute("aria-label")).toBe(label);
  expect(queue.getAttribute("aria-description")).toBe(hint);
  act(() => queue.click());
  expect(props.onOpenQueue).toHaveBeenCalledOnce();
});

it("keeps one queue button while messages move from queued to sent to read", () => {
  const text = () => Array.from(container.querySelectorAll("button"), (b) => b.textContent);
  renderControl({ queuedCount: 1, sentCount: 1 });
  expect(text()).toEqual(["1 queued, 1 sent"]);
  renderControl({ queuedCount: 0, sentCount: 2 });
  expect(text()).toEqual(["2 sent"]);
  renderControl({ queuedCount: 0, sentCount: 1 });
  expect(text()).toEqual(["1 sent"]);
  renderControl();
  expect(text()).toEqual([]);
});
