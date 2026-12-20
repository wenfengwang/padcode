import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Share } from "@t3tools/padcode-api/contract/shares";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, harness } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  harness: {
    canShare: true,
    live: [] as Array<{ id: string; createdAt: string; expiresAt: string }>,
    calls: [] as string[],
    failCreate: false,
    next: 0,
  },
}));

const share = (entry: (typeof harness.live)[number]): Share => ({
  ...entry,
  agentId: "agt_1",
  sessionId: "ses_1",
  allowSend: false,
  url: `https://padcode.test/guest#${entry.id}`,
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  Share: {},
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: unknown) => unknown) => {
    const value =
      atom.value === "shares" ? AsyncResult.success(harness.live.map(share)) : atom.value;
    return select ? select(value) : value;
  },
}));
vi.mock("../../state/guestShares", () => ({
  sessionSharesAtom: (sessionId: string) => {
    harness.calls.push(`read ${sessionId}`);
    return { value: "shares" };
  },
  refreshSessionShares: () => {},
}));
vi.mock("../../padcodeApi", async () => {
  const { createPadcodeShares: shares } = await import("@t3tools/client-runtime/padcode-shares");
  const request = async <A,>(path: string, init?: RequestInit): Promise<A> => {
    const method = init?.method ?? "GET";
    harness.calls.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
    if (method === "GET") return { data: harness.live.map(share) } as A;
    if (method === "POST") {
      if (harness.failCreate) throw new Error("Session not found");
      harness.next += 1;
      const entry = {
        id: `shr_new${harness.next}`,
        createdAt: `1970-01-01T00:00:00.${String(harness.next).padStart(3, "0")}Z`,
        expiresAt: "1970-01-02T00:00:00.000Z",
      };
      harness.live.unshift(entry);
      return share(entry) as A;
    }
    const id = path.slice("/shares/".length);
    harness.live = harness.live.filter((entry) => entry.id !== id);
    return undefined as A;
  };
  return { padcodeShares: shares(request), isPadcodeApiError: () => false };
});
vi.mock("./useCanShareWithGuest", () => ({ useCanShareWithGuest: () => harness.canShare }));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { statusAtom: () => ({ value: "live" }) },
}));
vi.mock("./ThreadGuestShareBar", () => ({ useThreadGuestShare: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

let root: Root;
let container: HTMLDivElement;

const renderSheet = (threadId = "ses_1") =>
  act(() =>
    root.render(
      <ThreadGuestShareSheet
        route={{
          params: { environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make(threadId) },
        }}
      />,
    ),
  );
const button = () => container.querySelector("button")!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(harness, { canShare: true, live: [], calls: [], failCreate: false, next: 0 });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("creates the thread's read-only guest link through the Padcode API", async () => {
  await renderSheet();
  expect(container.textContent).toContain(
    "Anyone with the link can read the session until it expires in 24 hours.",
  );
  expect(button().textContent).toBe("Create link");
  expect(button().disabled).toBe(false);

  await act(async () => button().click());

  expect(harness.calls).toContain('POST /shares {"sessionId":"ses_1"}');
  expect(container.textContent).toContain("https://padcode.test/guest#shr_new1");
  expect(container.textContent).toContain("Copy");
});

it("ends the current link when a new one is created, leaving one link", async () => {
  harness.live = [
    { id: "shr_old", createdAt: "1970-01-01T00:00:00.000Z", expiresAt: "1970-01-02T00:00:00.000Z" },
  ];
  await renderSheet();
  expect(container.textContent).toContain(
    "A guest link is active. A new link ends the current one.",
  );
  expect(button().textContent).toBe("Create new link");

  await act(async () => button().click());

  expect(harness.calls.filter((call) => !call.startsWith("read"))).toEqual([
    "GET /shares?sessionId=ses_1",
    'POST /shares {"sessionId":"ses_1"}',
    "DELETE /shares/shr_old",
  ]);
  expect(harness.live.map((entry) => entry.id)).toEqual(["shr_new1"]);
  expect(container.textContent).toContain("https://padcode.test/guest#shr_new1");
});

it("shares the session of a subagent's thread", async () => {
  await renderSheet("ses_1~a8cb");
  await act(async () => button().click());
  expect(harness.calls).toContain("read ses_1");
  expect(harness.calls).toContain('POST /shares {"sessionId":"ses_1"}');
});

it("says so when the link could not be created, and offers to try again", async () => {
  harness.failCreate = true;
  await renderSheet();
  await act(async () => button().click());
  expect(container.textContent).toContain("Could not create a guest link.");
  expect(button().textContent).toBe("Try again");
});

it("stops treating a link as active once it expires", async () => {
  harness.live = [
    { id: "shr_old", createdAt: "1970-01-01T00:00:00.000Z", expiresAt: "1970-01-01T00:00:01.000Z" },
  ];
  await renderSheet();
  expect(button().textContent).toBe("Create new link");
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(container.textContent).not.toContain("A guest link is active.");
  expect(button().textContent).toBe("Create link");
});

it("offers no link on an agent that does not share", async () => {
  harness.canShare = false;
  await renderSheet();
  expect(button().disabled).toBe(true);
});
