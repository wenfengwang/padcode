import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  navigation: { dispatch: vi.fn(), addListener: vi.fn(() => () => {}), goBack: vi.fn() },
  auth: "signedOut",
  signIn: vi.fn(),
  directory: null as unknown,
  refresh: vi.fn(),
  role: "member",
}));
vi.mock("react-native", () => ({ View: harness.Children }));
vi.mock("expo-linking", () => ({ createURL: () => "padcode://join" }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => harness.navigation }));
vi.mock("../../components/ui/AppText", () => ({ AppText: harness.Children }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: harness.Children }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    loading?: boolean;
  }) => (
    <button disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("./ConnectionFormField", () => ({ ConnectionFormField: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/clock", () => ({ useDeadlinePassed: () => false }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "request" }));
vi.mock("../../state/padcodeAuthState", () => ({
  usePadcodeAuth: () => ({ status: harness.auth, me: { userId: "invitee" } }),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  signInWithPaddockOutcome: harness.signIn,
}));
vi.mock("../../state/agents", () => ({
  agentEntryAtom: () => "entry",
  agentDirectoryAtom: "directory",
  refreshAgents: harness.refresh,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (name: string) =>
    name === "directory"
      ? harness.directory
      : {
          agent: { role: harness.role, id: "server" },
          environmentId: "server",
          displayName: "Build",
        },
}));

vi.mock("../../padcodeApi", async (original) => ({
  ...(await original<typeof import("../../padcodeApi")>()),
  padcodeWebUrl: () => "https://padcode.test",
}));
import { padcodeServers } from "../../padcodeApi";
import { JoinServerScreen } from "./JoinServerScreen";
import { ServerMembersScreen } from "./ServerMembersScreen";
import { receiveAppLink, serverInvitation } from "./serverInvitation";

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  harness.role = "member";
  harness.auth = "signedOut";
  harness.directory = AsyncResult.success([]);
  const el = document.createElement("div");
  const root = createRoot(el);
  return {
    el,
    show: (node: ReactNode) => act(async () => root.render(node)),
    press: (text: string) =>
      act(async () =>
        [...el.querySelectorAll("button")].find((button) => button.textContent === text)!.click(),
      ),
    [Symbol.dispose]() {
      act(() => root.unmount());
      serverInvitation.clear();
    },
  };
}

const token = `inv_${"e".repeat(43)}`;
const link = `https://padcode.test/join#${token}`;
const server = {
  name: "Build",
  agentId: "server",
  expiresAt: "2099-01-01T00:00:00Z",
  role: "member" as const,
};

it("keeps the invitation out of native navigation and resumes preview after a cancelled and retried sign-in", async () => {
  using screen = setup();
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue({ ...server, role: null });
  using accept = vi.spyOn(padcodeServers, "accept").mockResolvedValue(server);
  expect(receiveAppLink(link)).toBe("padcode://join");
  await screen.show(<JoinServerScreen />);
  expect(screen.el.textContent).toContain("Sign in with Paddock");
  harness.signIn.mockResolvedValueOnce({ ok: false, cancelled: true });
  await screen.press("Sign in with Paddock");
  expect(screen.el.textContent).toContain("cancelled");
  expect(preview).not.toHaveBeenCalled();
  harness.signIn.mockImplementationOnce(async () => {
    harness.auth = "signedIn";
    return { ok: true };
  });
  await screen.press("Sign in with Paddock");
  await screen.show(<JoinServerScreen />);
  expect(preview).toHaveBeenCalledWith(token);
  expect(accept).not.toHaveBeenCalled();
  await screen.press("Join server");
  expect(accept).toHaveBeenCalledExactlyOnceWith(token);
  expect(harness.refresh).toHaveBeenCalledOnce();
  expect(harness.navigation.dispatch).not.toHaveBeenCalled();
  harness.directory = AsyncResult.success([
    { environmentId: "other" },
    { environmentId: "server" },
  ]);
  await screen.show(<JoinServerScreen />);
  expect(harness.navigation.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      payload: {
        detail: {
          name: "Thread",
          params: {
            draft: {
              environmentId: "server",
              requestId: "request",
              projectId: AGENT_WORKSPACE_PATH,
            },
          },
        },
      },
    }),
  );
});

it("never treats a custom-scheme link as a web invitation or accepts again for an existing member", async () => {
  using screen = setup();
  harness.auth = "signedIn";
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(server);
  using accept = vi.spyOn(padcodeServers, "accept");
  receiveAppLink(`padcode://join#${token}`);
  await screen.show(<JoinServerScreen />);
  expect(preview).not.toHaveBeenCalled();
  act(() => {
    receiveAppLink(link);
  });
  await screen.show(<JoinServerScreen />);
  await screen.press("Open server");
  expect(accept).not.toHaveBeenCalled();
  expect(harness.refresh).toHaveBeenCalledOnce();
});

it("does not fetch members for a non-owner even if the management route is opened directly", async () => {
  using screen = setup();
  using list = vi
    .spyOn(padcodeServers, "list")
    .mockResolvedValue({ members: [], inviteExpiresAt: null });
  using create = vi
    .spyOn(padcodeServers, "replace")
    .mockResolvedValue({ url: link, expiresAt: server.expiresAt });
  const route = { params: { environmentId: "server" } } as never;
  await screen.show(<ServerMembersScreen route={route} />);
  expect(list).not.toHaveBeenCalled();
  harness.role = "owner";
  await screen.show(<ServerMembersScreen route={route} />);
  await screen.press("Create invitation link");
  expect(create).toHaveBeenCalledWith("server");
  expect(screen.el.textContent).toContain("Copy link");
  harness.role = "member";
  await screen.show(<ServerMembersScreen route={route} />);
  expect(screen.el.textContent).not.toContain("Copy link");
});
