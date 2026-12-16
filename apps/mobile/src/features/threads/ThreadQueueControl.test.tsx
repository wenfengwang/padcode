import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    facts: null as unknown,
    factsKeys: [] as string[],
    pendingRequests: null as unknown,
    followUps: { sessionId: "ses_1", held: false, messages: [] as unknown[] },
    beginEdit: vi.fn((_threadKey: string, _sessionId: string, _messageId: string) => true),
  },
}));

vi.mock("react-native", () => ({
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  ScrollView: Slot,
  View: (props: { children?: ReactNode; accessibilityLabel?: string }) => (
    <div aria-label={props.accessibilityLabel}>{props.children}</div>
  ),
}));
vi.mock("react-native-gesture-handler", () => ({ GestureHandlerRootView: Slot }));
vi.mock("react-native-gesture-handler/ReanimatedSwipeable", () => ({ default: Slot }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: () => {} }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly read: () => unknown }) => atom.read(),
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    pendingRequestsAtom: () => ({ read: () => harness.pendingRequests }),
  },
  paddockThreadFacts: {
    factsAtom: (key: string) => {
      harness.factsKeys.push(key);
      return { read: () => harness.facts };
    },
  },
}));
vi.mock("../../state/followUpQueue", () => ({
  beginFollowUpEdit: harness.beginEdit,
  removeFollowUp: vi.fn(),
  resumeFollowUpQueue: vi.fn(),
  sendFollowUpNow: vi.fn(),
  useFollowUpQueue: () => harness.followUps,
}));
vi.mock("../../state/queued-run-edit", () => ({ useQueuedRunEdit: () => null }));
vi.mock("../../state/entities", () => ({ useQuietThreadShell: () => null }));
vi.mock("./useThreadWorkspace", () => ({ useMissingWorkspace: () => null }));
vi.mock("./queuedAttachmentImages", () => ({ QueueAttachmentThumbnails: () => null }));
vi.mock("../../padcodeApi", () => ({ toPadcodeApiError: (cause: unknown) => cause }));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Menu", () => ({ Menu: Slot }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));

import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { ThreadQueueSheet } from "./ThreadQueueControl";

const stamp = { occurredAt: "2026-12-15T10:00:00.000Z", recordedAt: "2026-12-15T10:00:00.000Z" };
const paddockInput = (id: string, text: string) => ({
  kind: "item",
  item: { id, kind: "input", state: "queued", message: { text, metadata: {} }, at: stamp },
});
const followUp = (messageId: string, text: string) => ({
  messageId,
  text,
  metadata: {},
  attachments: [],
  sending: false,
  createdAt: "2026-12-15T10:01:00.000Z",
  updatedAt: "2026-12-15T10:01:00.000Z",
});
const question = (threadId: string) => ({ id: `q_${threadId}`, threadId });

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function render() {
  act(() =>
    root.render(
      <ThreadQueueSheet
        route={{ params: { environmentId: "agt_1", threadId: "ses_1" } } as never}
      />,
    ),
  );
}

const buttons = () => [...container.querySelectorAll("button")];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  harness.factsKeys.length = 0;
  harness.beginEdit.mockClear();
  harness.pendingRequests = null;
  harness.followUps = {
    sessionId: "ses_1",
    held: false,
    messages: [followUp("msg_follow", "Follow-up from Padcode")],
  };
  harness.facts = {
    nodes: [paddockInput("in_paddock", "Queued by Paddock")],
    session: { summary: { pendingQuestions: [] } },
  };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("lists the inputs Paddock queued before the follow-ups, without actions on them", () => {
  render();
  expect(harness.factsKeys).toContain(
    threadKey({ environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make("ses_1") }),
  );
  const text = container.textContent ?? "";
  expect(text.indexOf("Queued by Paddock")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("Queued by Paddock")).toBeLessThan(text.indexOf("Follow-up from Padcode"));
  expect(container.querySelector('[aria-label="Queued by Paddock"]')).not.toBeNull();
  expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual([
    "Follow-up from Padcode",
    "Send now, queued message 2",
  ]);
  expect(text).not.toContain("No messages waiting in this queue.");
});

it("blocks editing queued messages while the thread's question is open, as the thread screen does", () => {
  harness.facts = {
    nodes: [],
    session: { summary: { pendingQuestions: [question("main")] } },
  };
  render();
  expect(container.textContent).toContain("Answer the question to edit queued messages");
  const row = buttons().find(
    (button) => button.getAttribute("aria-label") === "Follow-up from Padcode",
  )!;
  expect(row.disabled).toBe(true);
  act(() => row.click());
  expect(harness.beginEdit).not.toHaveBeenCalled();
});

it("leaves editing open when only a child thread asks", () => {
  harness.facts = {
    nodes: [],
    session: { summary: { pendingQuestions: [question("agent_1")] } },
  };
  render();
  expect(container.textContent).not.toContain("Answer the question to edit queued messages");
  const row = buttons().find(
    (button) => button.getAttribute("aria-label") === "Follow-up from Padcode",
  )!;
  act(() => row.click());
  expect(harness.beginEdit).toHaveBeenCalledWith("agt_1:ses_1", "ses_1", "msg_follow");
});

it("reads the T3 requests for a thread without published facts", () => {
  harness.facts = null;
  harness.pendingRequests = { approvals: [], userInputs: [{ requestId: "req_1" }] };
  render();
  expect(container.textContent).toContain("Answer the question to edit queued messages");
  expect(container.textContent).not.toContain("Queued by Paddock");
});
