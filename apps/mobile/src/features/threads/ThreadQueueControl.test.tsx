import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    viewer: "usr_1",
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
vi.mock("../../state/padcodeAuthState", () => ({
  padcodeUserIdAtom: { read: () => harness.viewer },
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
vi.mock("./queuedAttachmentImages", () => ({
  QueueAttachmentThumbnails: (props: {
    readonly attachments: ReadonlyArray<{ readonly name: string }>;
  }) => <i data-follow-up-thumbnails={props.attachments.map(({ name }) => name).join(",")} />,
  PaddockQueueAttachmentThumbnails: (props: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly attachments: ReadonlyArray<{ readonly id: string }>;
  }) => (
    <i
      data-paddock-thumbnails={`${props.environmentId}/${props.threadId}:${props.attachments
        .map(({ id }) => id)
        .join(",")}`}
    />
  ),
}));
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
const shot = { name: "shot.png", mediaType: "image/png", size: 3 };
const paddockInput = (
  id: string,
  text: string,
  options: {
    readonly attachments?: ReadonlyArray<typeof shot>;
    readonly actor?: { readonly kind: "user"; readonly id: string; readonly name: string };
    readonly queuedDuringTurn?: string | undefined;
  } = {},
) => ({
  kind: "item",
  item: {
    id,
    state: "queued",
    queuedDuringTurn: "queuedDuringTurn" in options ? options.queuedDuringTurn : "turn_0",
    actor: options.actor ?? { kind: "user", id: "usr_1", name: null },
    message: {
      id,
      kind: "user.text",
      text,
      replyTo: null,
      metadata: {},
      ...(options.attachments ? { attachments: options.attachments } : {}),
    },
    at: stamp,
  },
});
const followUp = (
  messageId: string,
  text: string,
  attachments: ReadonlyArray<typeof shot> = [],
) => ({
  messageId,
  text,
  metadata: {},
  attachments,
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
  harness.viewer = "usr_1";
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
    openTurnId: null,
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

it("labels an input steered into the running turn as waiting to be read, still without actions", () => {
  harness.facts = {
    nodes: [
      { kind: "turn", turn: { id: "turn_1" }, entries: [] },
      paddockInput("in_steer", "Steered by Paddock", { queuedDuringTurn: "turn_1" }),
      paddockInput("in_late", "Left for the next turn"),
    ],
    session: { summary: { pendingQuestions: [] } },
    openTurnId: "turn_1",
  };
  render();
  expect(container.querySelector('[aria-label="Steered by Paddock"]')?.textContent).toBe(
    "Steer · waiting to be readSteered by Paddock",
  );
  expect(container.querySelector('[aria-label="Left for the next turn"]')?.textContent).toBe(
    "Left for the next turn",
  );
  expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual([
    "Follow-up from Padcode",
    "Send now, queued message 3",
  ]);
});

it("leaves out an input sent while the thread was idle: the thread shows it as sent", () => {
  harness.facts = {
    nodes: [paddockInput("in_idle", "Sent while idle", { queuedDuringTurn: undefined })],
    session: { summary: { pendingQuestions: [] } },
    openTurnId: null,
  };
  render();
  expect(container.textContent).not.toContain("Sent while idle");
  expect(buttons().map((button) => button.getAttribute("aria-label"))).toEqual([
    "Follow-up from Padcode",
    "Send now, queued message 1",
  ]);
});

it("shows what the follow-up waits for, with a queue pause taking precedence", () => {
  const summary = { running: true, queued: 1, pendingQuestions: [] };
  harness.facts = { nodes: [], session: { summary }, openTurnId: "turn_1" };
  render();
  expect(container.textContent).toContain("Waiting for the current turn to finish");
  harness.facts = {
    nodes: [],
    session: { summary: { ...summary, running: false } },
    openTurnId: null,
  };
  render();
  expect(container.textContent).toContain("Waiting for earlier input to be processed");
  harness.followUps = { ...harness.followUps, held: true };
  render();
  expect(container.textContent).toContain("Queue paused");
  expect(container.textContent).not.toContain("Waiting for");
});

it("blocks editing queued messages while the thread's question is open, as the thread screen does", () => {
  harness.facts = {
    nodes: [],
    session: { summary: { pendingQuestions: [question("main")] } },
    openTurnId: null,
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
    openTurnId: null,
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

it("titles an input sent with only images as its attachments and shows them as a follow-up row does", () => {
  harness.facts = {
    nodes: [paddockInput("in_image", "", { attachments: [shot] })],
    session: { summary: { pendingQuestions: [] } },
    openTurnId: null,
  };
  harness.followUps = {
    sessionId: "ses_1",
    held: false,
    messages: [followUp("msg_image", "", [shot])],
  };
  render();
  const row = container.querySelector('[aria-label="Attachments"]');
  expect(row).not.toBeNull();
  expect(
    row?.querySelector("[data-paddock-thumbnails]")?.getAttribute("data-paddock-thumbnails"),
  ).toBe("agt_1/ses_1:in_image-0");
  expect(buttons().map((button) => button.getAttribute("aria-label"))).toContain("Attachments");
  expect(container.textContent).not.toContain("Queued message");
});

it("shows the queued input's actual sender until the viewer is that user", () => {
  harness.facts = {
    nodes: [
      paddockInput("in_peer", "can you check?", {
        actor: { kind: "user", id: "usr_2", name: "Robin@example.org" },
      }),
    ],
    session: { summary: { pendingQuestions: [] } },
    openTurnId: null,
  };
  render();
  expect(container.querySelector('[aria-label="Robin: can you check?"]')?.textContent).toContain(
    "Robin",
  );
  expect(container.textContent).not.toContain("@example.org");
  harness.viewer = "usr_2";
  render();
  expect(container.textContent).not.toContain("Robin");
  expect(container.textContent).toContain("can you check?");
});

it("names the guest who wrote an input Paddock queued", () => {
  harness.facts = {
    nodes: [
      paddockInput("in_guest", "hello from a guest", {
        actor: { kind: "user", id: "guest_0123abcd", name: "Ada" },
      }),
    ],
    session: { summary: { pendingQuestions: [] } },
    openTurnId: null,
  };
  render();
  expect(container.querySelector('[aria-label="hello from a guest"]')?.textContent).toBe(
    "Ada  hello from a guest",
  );
});
