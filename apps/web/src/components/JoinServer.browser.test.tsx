import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { installPadcodeAccount } from "../../test/paddockApp";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../test/render";
import { padcodeServers } from "../padcodeApi";
import { captureWebInvitation, serverInvitation } from "../serverInvitation";
import { JoinServer } from "./JoinServer";

const enter = vi.hoisted(() => vi.fn());
vi.mock("../hooks/useScratchProject", () => ({
  useStartServerSession: () => enter,
}));
const token = `inv_${"b".repeat(43)}`;
const link = `${window.location.origin}/join#${token}`;
const me = { userId: "invitee", email: "", projectId: "mine", paddockBaseUrl: "https://api.test" };
const server = {
  name: "Build server",
  agentId: "agt_join",
  role: null,
  expiresAt: "2099-01-01T00:00:00.000Z",
};

function setup() {
  enter.mockClear();
  serverInvitation.clear();
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.test");
  const clean = new DisposableStack();
  clean.defer(() => vi.unstubAllEnvs());
  clean.defer(() => serverInvitation.clear());
  return clean;
}

it("keeps an invitation out of the login URL and waits for consent and the joined server directory", async () => {
  using _env = setup();
  let joined = false;
  using _api = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      unavailableAgentIds: [],
      data: joined
        ? [
            {
              id: server.agentId,
              role: "member",
              grants: ["sessions:manage"],
              metadata: { name: server.name },
              sandbox: { state: "sleeping" },
            },
          ]
        : [],
    }),
  );
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(server);
  using accept = vi.spyOn(padcodeServers, "accept").mockImplementation(async () => {
    joined = true;
    return { ...server, role: "member" };
  });
  const href = window.location.href;
  _env.defer(() => window.history.replaceState(window.history.state, "", href));
  window.history.replaceState(window.history.state, "", link);
  captureWebInvitation();
  expect(window.location.pathname).toBe("/join");
  expect(window.location.hash).toBe("");
  await using screen = await render(<JoinServer me={null} />, { router: "/join" });
  const form = document.querySelector("form")!;
  expect(form.method).toBe("post");
  expect(form.action).toBe("https://api.test/auth/paddock/start");
  expect(new FormData(form).get("token")).toBe(token);
  expect(preview).not.toHaveBeenCalled();
  using _account = installPadcodeAccount(me);
  await screen.rerender(
    <AppAtomRegistryProvider>
      <JoinServer me={me} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(page.getByText(server.name)).toBeVisible();
  expect(accept).not.toHaveBeenCalled();
  expect(enter).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Join server" }));
  await vi.waitFor(() => expect(enter).toHaveBeenCalledExactlyOnceWith(server.agentId));
  expect(accept).toHaveBeenCalledExactlyOnceWith(token);
});

it("rejects other origins and shows an invitation revoked between preview and confirmation", async () => {
  using _env = setup();
  using _api = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ data: [], unavailableAgentIds: [] }));
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(server);
  using accept = vi.spyOn(padcodeServers, "accept").mockRejectedValue({ status: 404 });
  using _account = installPadcodeAccount(me);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <JoinServer me={me} />
    </AppAtomRegistryProvider>,
  );
  const paste = async (value: string) => {
    await userEvent.fill(page.getByLabelText("Invitation link"), value);
    await userEvent.click(page.getByRole("button", { name: "Preview" }));
  };
  await paste(`https://elsewhere.test/join#${token}`);
  await expect.element(page.getByText(/invalid or has expired/)).toBeVisible();
  expect(preview).not.toHaveBeenCalled();
  await paste(link);
  await userEvent.click(page.getByRole("button", { name: "Join server" }));
  await expect.element(page.getByText(/invalid or has expired/)).toBeVisible();
  expect(accept).toHaveBeenCalledExactlyOnceWith(token);
  expect(enter).not.toHaveBeenCalled();
});

it("retries desktop sign-in in place for a pasted trusted link and cancels without joining", async () => {
  using _env = setup();
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  const signIn = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({});
  using _bridge = stubGlobal("desktopBridge", {
    padcodeAuth: { signIn, getAccessToken: async () => null },
  });
  using _api = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ data: [], unavailableAgentIds: [] }));
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(server);
  using accept = vi.spyOn(padcodeServers, "accept");
  await using screen = await render(<JoinServer me={null} />, { router: "/join" });
  using invalidated = vi.spyOn(screen.router!, "invalidate");
  await userEvent.fill(
    page.getByLabelText("Invitation link"),
    `https://padcode.test/join#${token}`,
  );
  await userEvent.click(page.getByRole("button", { name: "Preview" }));
  const signInButton = page.getByRole("button", { name: "Sign in with Paddock" });
  await userEvent.click(signInButton);
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(invalidated).not.toHaveBeenCalled();
  await userEvent.click(signInButton);
  await vi.waitFor(() => expect(invalidated).toHaveBeenCalledOnce());
  expect(signIn.mock.calls).toEqual([[], []]);
  using _account = installPadcodeAccount(me);
  await screen.rerender(
    <AppAtomRegistryProvider>
      <JoinServer me={me} />
    </AppAtomRegistryProvider>,
  );
  await expect.element(page.getByText(server.name)).toBeVisible();
  expect(preview).toHaveBeenCalledWith(token);
  await userEvent.click(page.getByRole("link", { name: "Cancel" }));
  await expect.element(page.getByText(server.name)).not.toBeInTheDocument();
  expect(accept).not.toHaveBeenCalled();
});
