import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { installPadcodeAccount, paddockAgent, SIGNED_IN } from "../../../test/paddockApp";
import { render } from "../../../test/render";
import { padcodeServers } from "../../padcodeApi";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { refreshAgentDirectory } from "../../state/agents";
import { JoinServerSettings, ServerMembersSection } from "./ServerMembersDialog";

const first = paddockAgent("agt_first", "First");
const second = paddockAgent("agt_second", "Second");
const token = `inv_${"a".repeat(43)}`;
const url = `${window.location.origin}/join#${token}`;
const expiresAt = "2099-01-01T00:00:00.000Z";
const server = { agentId: second.id, name: "Second", expiresAt, role: null };
const listing = { members: [{ userId: "person", name: "Mira Vale" }], inviteExpiresAt: null };

function setup(agents: () => readonly unknown[]) {
  const cleanup = new DisposableStack();
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  cleanup.defer(() => vi.unstubAllEnvs());
  cleanup.use(
    vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ data: agents(), unavailableAgentIds: [] })),
  );
  cleanup.use(installPadcodeAccount());
  return cleanup;
}

function members(agentId: string) {
  return (
    <AppAtomRegistryProvider>
      <ServerMembersSection agentId={agentId} label={agentId} />
    </AppAtomRegistryProvider>
  );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const click = (name: string) => userEvent.click(button(name));

it("confirms link changes and member removal inline and copies only a freshly issued link on request", async () => {
  using _setup = setup(() => [first]);
  using _list = vi.spyOn(padcodeServers, "list").mockResolvedValue(listing);
  using replace = vi.spyOn(padcodeServers, "replace").mockResolvedValue({ url, expiresAt });
  using revoke = vi.spyOn(padcodeServers, "revoke").mockResolvedValue(undefined);
  using remove = vi.spyOn(padcodeServers, "remove").mockResolvedValue(undefined);
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(members(first.id));
  await expect.element(button("Manage Mira Vale")).toBeEnabled();
  expect(screen.getByRole("listitem").elements()).toHaveLength(2);
  await expect.element(screen.getByText("(you)")).toBeVisible();
  await expect.element(button(`Manage ${SIGNED_IN.userId}`)).not.toBeInTheDocument();
  await click("Invite by link");
  await click("Create link");
  await expect.element(button("Copy link")).toBeEnabled();
  expect(screen.container.innerHTML).not.toContain(token);
  expect(copy).not.toHaveBeenCalled();
  await click("Copy link");
  expect(copy).toHaveBeenCalledExactlyOnceWith(url);
  await click("Replace link");
  await click("Cancel");
  expect(replace).toHaveBeenCalledExactlyOnceWith(first.id);
  await click("Replace link");
  await click("Replace link");
  expect(replace).toHaveBeenCalledTimes(2);
  await click("Revoke link");
  expect(revoke).not.toHaveBeenCalled();
  await click("Revoke link");
  expect(revoke).toHaveBeenCalledExactlyOnceWith(first.id);
  await click("Create link");
  await click("Manage Mira Vale");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(page.getByText(/also revokes the invitation link/)).toBeVisible();
  await click("Cancel");
  expect(remove).not.toHaveBeenCalled();
  await click("Manage Mira Vale");
  await click("Remove");
  expect(remove).toHaveBeenCalledExactlyOnceWith(first.id, "person");
  await expect.element(button("Manage Mira Vale")).not.toBeInTheDocument();
  await click("Invite by link");
  await expect.element(button("Copy link")).not.toBeInTheDocument();
  expect(screen.getByRole("listitem").elements()).toHaveLength(1);
});

it("drops temporary links across server and account switches and stops loading members without owner access", async () => {
  let agents = [first, second];
  using _setup = setup(() => agents);
  using list = vi
    .spyOn(padcodeServers, "list")
    .mockResolvedValueOnce(listing)
    .mockResolvedValue({ members: [], inviteExpiresAt: expiresAt });
  using _replace = vi.spyOn(padcodeServers, "replace").mockResolvedValue({ url, expiresAt });
  await using screen = await render(members(first.id));
  await click("Invite by link");
  await click("Create link");
  await expect.element(button("Copy link")).toBeEnabled();
  await screen.rerender(members(second.id));
  await click("Manage link");
  await expect.element(button("Copy link")).not.toBeInTheDocument();
  await expect.element(page.getByText("Mira Vale")).not.toBeInTheDocument();
  await click("Replace link");
  await click("Replace link");
  await expect.element(button("Copy link")).toBeEnabled();
  using _newAccount = installPadcodeAccount({ ...SIGNED_IN, userId: "someone-else" });
  await expect.element(page.getByText("someone-else", { exact: true })).toBeVisible();
  await click("Manage link");
  await expect.element(button("Copy link")).not.toBeInTheDocument();
  agents = [{ ...first, role: "member" }];
  refreshAgentDirectory(appAtomRegistry);
  await expect.element(page.getByText("(you)")).not.toBeInTheDocument();
  await screen.rerender(members(first.id));
  await expect.element(page.getByRole("heading", { name: "Members" })).not.toBeInTheDocument();
  expect(list.mock.calls).toEqual([[first.id], [second.id], [second.id]]);
});

it("refreshes after a failed update and never offers expired links for copying", async () => {
  using _setup = setup(() => [first]);
  using _list = vi.spyOn(padcodeServers, "list").mockResolvedValue(listing);
  using replace = vi
    .spyOn(padcodeServers, "replace")
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ url, expiresAt: "2000-01-01T00:00:00.000Z" })
    .mockResolvedValueOnce({ url: `https://other.test/join#${token}`, expiresAt });
  await using screen = await render(members(first.id));
  await click("Invite by link");
  await click("Create link");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(button("Create link")).toBeDisabled();
  await click("Refresh");
  await click("Create link");
  await expect.element(button("Create link")).toBeEnabled();
  expect(replace).toHaveBeenCalledTimes(2);
  await expect.element(button("Copy link")).not.toBeInTheDocument();
  await click("Create link");
  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(button("Copy link")).not.toBeInTheDocument();
  expect(screen.container.innerHTML).not.toContain(token);
});

it("previews in settings without navigating or accepting, then opens only the confirmed server once listed", async () => {
  let joined = false;
  using _setup = setup(() => (joined ? [first, { ...second, role: "member" }] : [first]));
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(server);
  using accept = vi
    .spyOn(padcodeServers, "accept")
    .mockResolvedValue({ ...server, role: "member" });
  const onCancel = vi.fn();
  const onJoined = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <JoinServerSettings onCancel={onCancel} onJoined={onJoined} />
    </AppAtomRegistryProvider>,
  );
  const paste = async (link: string) => {
    await userEvent.fill(page.getByLabelText("Invite link"), link);
    await click("Preview");
  };
  await expect.element(button("Preview")).toBeDisabled();
  await paste(`https://elsewhere.test/join#${token}`);
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(preview).not.toHaveBeenCalled();
  await paste(url);
  await expect.element(button("Join server")).toBeVisible();
  expect(preview).toHaveBeenCalledExactlyOnceWith(token);
  expect(accept).not.toHaveBeenCalled();
  expect(screen.container.innerHTML).not.toContain(token);
  expect(screen.router!.state.location.href).toBe("/");
  await click("Cancel");
  expect(onCancel).toHaveBeenCalledOnce();
  await paste(url);
  await click("Join server");
  await expect.element(button("Retry")).toBeVisible();
  expect(accept).toHaveBeenCalledExactlyOnceWith(token);
  expect(onJoined).not.toHaveBeenCalled();
  joined = true;
  await click("Retry");
  await vi.waitFor(() => expect(onJoined).toHaveBeenCalledExactlyOnceWith(second.id));
  expect(accept).toHaveBeenCalledOnce();
});

it("forgets the preview when accounts change and skips acceptance for an existing member", async () => {
  using _setup = setup(() => [{ ...second, role: "member" }]);
  using preview = vi
    .spyOn(padcodeServers, "preview")
    .mockResolvedValueOnce(server)
    .mockResolvedValue({ ...server, role: "member" });
  using accept = vi.spyOn(padcodeServers, "accept");
  const onJoined = vi.fn();
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <JoinServerSettings onCancel={vi.fn()} onJoined={onJoined} />
    </AppAtomRegistryProvider>,
  );
  await userEvent.fill(page.getByLabelText("Invite link"), url);
  await click("Preview");
  await expect.element(button("Join server")).toBeVisible();
  using _newAccount = installPadcodeAccount({ ...SIGNED_IN, userId: "new-account" });
  await expect.element(page.getByLabelText("Invite link")).toHaveValue("");
  expect(preview).toHaveBeenCalledOnce();
  await userEvent.fill(page.getByLabelText("Invite link"), url);
  await click("Preview");
  await click("Open server");
  await vi.waitFor(() => expect(onJoined).toHaveBeenCalledExactlyOnceWith(second.id));
  expect(accept).not.toHaveBeenCalled();
});
