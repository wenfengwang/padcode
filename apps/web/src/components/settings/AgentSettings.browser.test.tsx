import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { refreshAgentDirectory } from "~/state/agents";
import { activatePadcodeAccount } from "~/state/padcodeAuth";
import { padcodeServers } from "~/padcodeApi";
import { installPadcodeAccount, SIGNED_IN } from "../../../test/paddockApp";
import type { Agent, SecretInfo } from "@paddockai/client";
import type {
  CreateModelProviderRequest,
  ModelProvider,
  ProviderTest,
  UpdateModelProviderRequest,
} from "@paddockai/server";
import type { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render, type Screen } from "../../../test/render";
import { AppRouteModal } from "../AppRouteModal";
import { HostedEmptyState } from "../HostedEmptyState";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { ServerConfiguration } from "./AgentConfigDialog";
import { AgentSecretsSettings } from "./AgentSecretsSettings";
import { ServerSettings } from "./AgentSettings";
import { ModelProvidersSettings } from "./ModelProvidersSettings";
import { SettingsBreadcrumb } from "./SettingsBreadcrumb";
import { useServerSettingsNavigation } from "./serverSettingsNavigation";

const API = "https://api.padcode.test";
const startScratchThread = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ startScratchThread }),
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));

function Servers() {
  const { server, back } = useServerSettingsNavigation();
  return (
    <AppRouteModal label="Settings" onEscape={server ? back : undefined}>
      <SettingsBreadcrumb pathname="/settings/connections" />
      <ServerSettings />
    </AppRouteModal>
  );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const click = (name: string) => userEvent.click(button(name));
const breadcrumb = () => page.getByRole("navigation", { name: "Settings breadcrumb" });
const sandboxSelect = () => page.getByRole("combobox", { name: "Sandbox provider" });
const chooseSandbox = async (name: string | RegExp) => {
  await userEvent.click(sandboxSelect());
  await userEvent.click(page.getByRole("option", { name }));
};

function agent(id: string, name: string, version: number, memberCount = 1): Agent {
  return {
    id,
    memberCount,
    projectId: "prj_settings",
    role: "owner",
    grants: ["sessions:manage", "files:read", "files:write", "terminal", "usage:read"],
    template: { name: "padcode", version },
    templateStatus: null,
    metadata: { app: "padcode", name },
    sandboxProvider: "local",
    sandboxOptions: {},
    sandbox: {
      state: "sleeping",
      provider: "local",
      scope: "deployment",
      options: {},
      holds: null,
      idleSleepSeconds: 0,
    },
    createdAt: "2026-12-09T09:00:00.000Z",
  } as unknown as Agent;
}

const instance = (
  id: string,
  name: string,
  isDefault = false,
  inUse = false,
): SandboxProviderOption => ({
  id,
  name,
  kind: "e2b",
  scope: id.startsWith("sbp_") ? "project" : "deployment",
  default: isDefault,
  inUse,
});

type SandboxRead = ReadonlyArray<SandboxProviderOption> | "error";

interface FakeApi {
  agents: Agent[];
  directoryError?: string;
  secrets: Map<string, SecretInfo[]>;
  providers: ModelProvider[];
  /** Answers each sandbox provider read in turn, the last one again and again. */
  readonly sandboxes?: Array<SandboxRead | Promise<SandboxRead>>;
  /** Refuses the next server creations with these codes. */
  readonly createRefusals?: string[];
  /** Holds server creations until it settles. */
  createGate?: Promise<void>;
  readonly config?: unknown;
  readonly reads?: string[];
  readonly writes: Array<{
    readonly method: string;
    readonly path: string;
    readonly body: unknown;
  }>;
}

async function withApi(
  api: FakeApi,
  ui: ReactNode,
  body: (screen: Screen) => Promise<void>,
  route = "/settings/connections",
) {
  startScratchThread.mockClear();
  vi.stubEnv("VITE_PADCODE_API_URL", API);
  using cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllEnvs());
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== API) return fetch(input, init);
    expect(init?.credentials).toBe("include");
    const path = url.pathname;
    if (request.method === "GET") api.reads?.push(path);
    const payload =
      request.method === "GET"
        ? undefined
        : await request.text().then((text) => (text ? JSON.parse(text) : undefined));
    if (request.method !== "GET") api.writes.push({ method: request.method, path, body: payload });
    if (path === "/paddock/template") return Response.json({ name: "padcode", version: 3 });
    if (path === "/paddock/agents" && request.method === "GET") {
      if (api.directoryError)
        return Response.json(
          { error: { code: "unavailable", message: api.directoryError } },
          { status: 503 },
        );
      return Response.json({ data: api.agents, unavailableAgentIds: [] });
    }
    if (path === "/paddock/sandbox-providers") {
      const sandboxes = api.sandboxes ?? [[instance("e2b", "e2b", true)]];
      const answer = await (sandboxes.length > 1 ? sandboxes.shift()! : sandboxes[0]!);
      if (answer === "error")
        return Response.json(
          { error: { code: "unavailable", message: "Paddock is down" } },
          { status: 503 },
        );
      return Response.json({ data: answer });
    }
    if (path === "/paddock/agents" && request.method === "POST") {
      await api.createGate;
      const refusal = api.createRefusals?.shift();
      if (refusal)
        return Response.json({ error: { code: refusal, message: refusal } }, { status: 409 });
      const created = agent(`agt_${api.agents.length + 1}`, (payload as { name: string }).name, 3);
      api.agents = [...api.agents, created];
      return Response.json(created);
    }
    const agentMatch = /^\/paddock\/agents\/([^/]+)(\/.*)?$/.exec(path);
    if (agentMatch) {
      const [, id, rest = ""] = agentMatch;
      if (rest.startsWith("/config"))
        return Response.json(
          api.config ?? {
            agent: { env: {}, mcpServers: [], rules: null },
            merged: { mcpServers: [] },
          },
        );
      if (rest === "/members")
        return Response.json({
          members: [{ userId: "person", name: "Teammate" }],
          inviteExpiresAt: api.writes.some(({ path }) => path === `/paddock/agents/${id}/invite`)
            ? "2099-01-01T00:00:00.000Z"
            : null,
        });
      if (rest === "/invite" && request.method === "POST")
        return Response.json({
          url: `https://padcode.test/join#inv_${"a".repeat(43)}`,
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
      if (rest === "/invite" || rest === "/members/person")
        return new Response(null, { status: 204 });
      const current = api.agents.find((candidate) => candidate.id === id)!;
      if (rest === "" && request.method === "PATCH") {
        const renamed = agent(id!, (payload as { name: string }).name, current.template!.version);
        api.agents = api.agents.map((candidate) => (candidate.id === id ? renamed : candidate));
        return Response.json(renamed);
      }
      if (rest === "" && request.method === "DELETE") {
        api.agents = api.agents.filter((candidate) => candidate.id !== id);
        return new Response(null, { status: 204 });
      }
      if (rest === "/upgrade") {
        const upgraded = agent(id!, String(current.metadata.name), 3);
        api.agents = api.agents.map((candidate) => (candidate.id === id ? upgraded : candidate));
        return Response.json(upgraded);
      }
      if (rest === "/secrets") return Response.json({ data: api.secrets.get(id!) ?? [] });
      const secret = /^\/secrets\/(.+)$/.exec(rest);
      if (secret) {
        const name = decodeURIComponent(secret[1]!);
        const others = (api.secrets.get(id!) ?? []).filter((entry) => entry.name !== name);
        if (request.method === "DELETE") {
          api.secrets.set(id!, others);
          return new Response(null, { status: 204 });
        }
        const input = payload as { hosts?: SecretInfo["hosts"] };
        const info: SecretInfo = {
          name,
          setAt: "2026-12-09T12:00:00.000Z",
          hosts: input.hosts ?? null,
        };
        api.secrets.set(id!, [...others, info]);
        return Response.json(info);
      }
    }
    if (path === "/paddock/model-providers" && request.method === "GET")
      return Response.json({ data: api.providers });
    if (path === "/paddock/model-providers" && request.method === "POST") {
      const input = payload as CreateModelProviderRequest;
      const created = {
        name: input.name,
        protocols: input.protocols,
        baseUrl: input.baseUrl ?? null,
        keyPreview: "sk-…1234",
        models: input.models.map((model) => ({ id: model })),
        status: "ok",
        lastError: null,
        statusChangedAt: "2026-12-09T12:00:00.000Z",
        createdAt: "2026-12-09T12:00:00.000Z",
        updatedAt: "2026-12-09T12:00:00.000Z",
      } satisfies ModelProvider;
      api.providers = [...api.providers, created];
      return Response.json(created);
    }
    const provider = /^\/paddock\/model-providers\/([^/]+)(\/test)?$/.exec(path);
    if (provider) {
      const name = decodeURIComponent(provider[1]!);
      if (provider[2] === "/test")
        return Response.json({
          ok: false,
          models: null,
          protocols: [
            { protocol: "openai", ok: false, error: "the tool call: 404 no such route" },
            { protocol: "anthropic", ok: true, error: null },
          ],
        } satisfies ProviderTest);
      if (request.method === "DELETE") {
        api.providers = api.providers.filter((entry) => entry.name !== name);
        return new Response(null, { status: 204 });
      }
      if (request.method === "PATCH") {
        const { models, protocols, baseUrl } = payload as UpdateModelProviderRequest;
        api.providers = api.providers.map((entry) =>
          entry.name === name
            ? {
                ...entry,
                ...(models ? { models: models.map((id) => ({ id })) } : {}),
                ...(protocols ? { protocols } : {}),
                ...(baseUrl ? { baseUrl } : {}),
              }
            : entry,
        );
        return Response.json(api.providers.find((entry) => entry.name === name));
      }
    }
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  });
  using _account = installPadcodeAccount();
  await using screen = await render(<AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>, {
    router: route,
  });
  await body(screen);
}

it("manages reusable invitations and removes a member only after confirmation", async () => {
  const api: FakeApi = {
    agents: [agent("agt_box", "Build server", 3, 3), agent("agt_test", "Test server", 2, 1)],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await withApi(api, <Servers />, async () => {
    await expect
      .element(button("Build server").getByText("3 members", { exact: true }))
      .toBeVisible();
    await expect
      .element(button("Test server").getByText("1 member", { exact: true }))
      .toBeVisible();
    await click("Build server");
    await expect.element(page.getByText("Teammate")).toBeVisible();
    await click("Invite by link");
    await expect.element(page.getByText(/all past and future sessions/)).toBeVisible();
    await click("Create link");
    await click("Copy link");
    expect(copy).toHaveBeenCalledWith(`https://padcode.test/join#inv_${"a".repeat(43)}`);
    await click("Replace link");
    await click("Replace link");
    await click("Servers");
    await click("Test server");
    await click("Invite by link");
    await expect.element(button("Create link")).toBeVisible();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    await click("Servers");
    await click("Build server");
    await click("Manage link");
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    await click("Revoke link");
    await click("Revoke link");
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    await click("Create link");
    await click("Manage Teammate");
    await click("Cancel");
    await expect.element(page.getByText("Teammate")).toBeVisible();
    await click("Manage Teammate");
    await click("Remove");
    await expect.element(page.getByText("Teammate")).not.toBeInTheDocument();
    await expect.element(button("Copy link")).not.toBeInTheDocument();
    expect(
      api.writes
        .filter(({ path }) => path.startsWith("/paddock/agents/agt_box/"))
        .map(({ method, path }) => `${method} ${path}`),
    ).toEqual([
      "POST /paddock/agents/agt_box/invite",
      "POST /paddock/agents/agt_box/invite",
      "DELETE /paddock/agents/agt_box/invite",
      "POST /paddock/agents/agt_box/invite",
      "DELETE /paddock/agents/agt_box/members/person",
    ]);
  });
});

it("shows joined servers without controls, config or secrets", async () => {
  const api: FakeApi = {
    agents: [Object.assign(agent("agt_joined", "Joined server", 1, 3), { role: "member" })],
    reads: [],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  await withApi(
    api,
    <>
      <ServerSettings />
      <AgentSecretsSettings agentId="agt_joined" />
    </>,
    async () => {
      await expect
        .element(button("Joined server").getByText("3 members", { exact: true }))
        .toBeVisible();
      await click("Joined server");
      await expect.element(page.getByText("Shared with you")).toBeVisible();
      await expect.element(button("New session")).toBeEnabled();
      await expect
        .element(page.getByRole("heading", { name: /Members|Configuration/ }))
        .not.toBeInTheDocument();
      expect(startScratchThread).not.toHaveBeenCalled();
      await click("New session");
      expect(startScratchThread).toHaveBeenCalledExactlyOnceWith("agt_joined");
      await expect
        .element(page.getByText("Only the server owner can manage this server."))
        .toBeVisible();
      for (const label of ["Upgrade", "Rename", "Configure", "Delete", "Members", "Add secret"]) {
        await expect
          .element(page.getByRole("button", { name: new RegExp(label) }))
          .not.toBeInTheDocument();
      }
      expect(api.reads).toEqual(["/paddock/agents"]);
      expect(api.writes).toEqual([]);
    },
  );
});

it("adds, renames, upgrades and deletes agents through the Padcode API", async () => {
  const api: FakeApi = {
    agents: [agent("agt_old", "Old agent", 2)],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  await withApi(api, <Servers />, async (screen) => {
    await expect.element(button("Old agent").getByText("Sleeping", { exact: true })).toBeVisible();
    await click("Old agent");
    expect(startScratchThread).not.toHaveBeenCalled();
    await expect.element(page.getByText("Template v2")).toBeVisible();
    await click("Upgrade Old agent");
    await expect.element(page.getByText("Template v3")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Upgrade Old agent" }))
      .not.toBeInTheDocument();

    expect(api.writes).toContainEqual({
      method: "POST",
      path: "/paddock/agents/agt_old/upgrade",
      body: undefined,
    });

    await click("Servers");
    await click("New server");
    await expect.element(button("Create server")).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Server name"), "  Fresh agent ");
    await expect.element(page.getByText("1 member")).toBeVisible();
    await expect.element(sandboxSelect().getByText("e2b", { exact: true })).toBeVisible();
    await click("Create server");
    await expect
      .element(page.getByRole("heading", { name: "Fresh agent", level: 2 }))
      .toBeVisible();
    expect(screen.router!.state.location.search).toEqual({ server: "agt_2" });
    expect(startScratchThread).not.toHaveBeenCalled();
    expect(api.writes).toContainEqual({
      method: "POST",
      path: "/paddock/agents",
      body: { name: "Fresh agent", sandboxProvider: "e2b" },
    });

    await click("Rename server");
    await userEvent.fill(page.getByLabelText("Server name"), "Unsaved");
    await userEvent.keyboard("{Escape}");
    await expect.element(breadcrumb().getByText("Fresh agent")).toBeVisible();
    await click("Rename server");
    await userEvent.fill(page.getByLabelText("Server name"), "Renamed agent");
    await click("Save name");
    await expect.element(breadcrumb().getByText("Renamed agent")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Renamed agent" })).toBeVisible();
    expect(api.writes).toContainEqual({
      method: "PATCH",
      path: "/paddock/agents/agt_2",
      body: { name: "Renamed agent" },
    });

    await click("Delete server");
    await expect.element(page.getByText(/Everyone will lose access/)).toBeVisible();
    await click("Cancel");
    expect(api.agents).toHaveLength(2);
    await click("Delete server");
    await click("Delete server");
    await expect.element(button("Old agent")).toBeVisible();
    await expect.element(page.getByText("Renamed agent")).not.toBeInTheDocument();
    expect(screen.router!.state.location.href).toBe("/settings/connections");
    expect(api.agents.map((entry) => entry.id)).toEqual(["agt_old"]);
  });
});

it("restores a long list with browser Back and the breadcrumb, and unwinds the form before closing settings", async () => {
  const api: FakeApi = {
    agents: Array.from({ length: 60 }, (_, i) => agent(`agt_${i}`, `Server ${i}`, 3)),
    reads: [],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  await withApi(api, <Servers />, async (screen) => {
    const last = button("Server 59");
    await expect.element(last).toBeInTheDocument();
    const viewport = () => document.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
    viewport().scrollTop = viewport().scrollHeight;
    const top = viewport().scrollTop;
    expect(top).toBeGreaterThan(0);
    await userEvent.click(last);
    await expect.element(breadcrumb().getByText("Server 59")).toBeVisible();
    expect(viewport().scrollTop).toBe(0);
    screen.router!.history.back();
    await expect.element(last).toBeInTheDocument();
    expect(viewport().scrollTop).toBe(top);
    screen.router!.history.forward();
    await expect.element(breadcrumb().getByText("Server 59")).toBeVisible();
    await click("Servers");
    await expect.element(last).toBeInTheDocument();
    expect(viewport().scrollTop).toBe(top);
    await click("New server");
    await expect.element(page.getByLabelText("Server name")).toHaveFocus();
    await click("Cancel");
    await click("New server");
    await userEvent.keyboard("{Escape}");
    await expect.element(button("New server")).toBeVisible();
    expect(startScratchThread).not.toHaveBeenCalled();
    expect(api.agents).toHaveLength(60);
  });
});

it("keeps inline invitations out of history and never opens another server when access is lost", async () => {
  const api: FakeApi = {
    agents: [agent("agt_other", "Other", 3)],
    reads: [],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  const token = `inv_${"k".repeat(43)}`;
  const invitation = {
    name: "Team",
    agentId: "agt_team",
    role: null,
    expiresAt: "2099-01-01T00:00:00Z",
  };
  using preview = vi.spyOn(padcodeServers, "preview").mockResolvedValue(invitation);
  using accept = vi.spyOn(padcodeServers, "accept").mockImplementation(async () => {
    api.agents.push(Object.assign(agent("agt_team", "Team", 3, 3), { role: "member" }));
    return { ...invitation, role: "member" };
  });
  await withApi(api, <Servers />, async (screen) => {
    const router = screen.router!;
    await click("Join server");
    await expect.element(breadcrumb().getByText("Join server")).toBeVisible();
    await userEvent.fill(
      page.getByLabelText("Invite link"),
      `${window.location.origin}/join#${token}`,
    );
    await click("Preview");
    await expect.element(button("Join server")).toBeVisible();
    expect(preview).toHaveBeenCalledExactlyOnceWith(token);
    expect(accept).not.toHaveBeenCalled();
    expect(router.state.location.href).toBe("/settings/connections?server=join");
    expect(JSON.stringify(router.state.location.state)).not.toContain(token);
    await click("Join server");
    await expect.element(breadcrumb().getByText("Team")).toBeVisible();
    expect(router.state.location.href).toBe("/settings/connections?server=agt_team");
    expect(startScratchThread).not.toHaveBeenCalled();
    api.agents = api.agents.slice(0, 1);
    refreshAgentDirectory(appAtomRegistry);
    await expect.element(page.getByText("Server unavailable")).toBeVisible();
    await expect.element(button("New session")).not.toBeInTheDocument();
    expect(api.reads?.some((path) => /\/(members|config)$/.test(path))).toBe(false);
    router.history.back();
    await expect.element(button("Other")).toBeVisible();
    expect(router.state.location.href).toBe("/settings/connections");
  });
});

it("reports a directory failure instead of an empty account and resumes the requested server after refresh", async () => {
  const api: FakeApi = {
    agents: [agent("agt_box", "Build server", 3)],
    directoryError: "Unable to read the directory",
    secrets: new Map(),
    providers: [],
    reads: [],
    writes: [],
  };
  await withApi(
    api,
    <Servers />,
    async () => {
      await expect.element(page.getByText("Could not load servers")).toBeVisible();
      await expect.element(page.getByText("Unable to read the directory")).toBeVisible();
      await expect.element(page.getByText("No servers yet")).not.toBeInTheDocument();
      expect(api.reads).toEqual(["/paddock/agents"]);
      delete api.directoryError;
      refreshAgentDirectory(appAtomRegistry);
      await expect.element(breadcrumb().getByText("Build server")).toBeVisible();
      await expect.element(button("New session")).toBeEnabled();
      expect(startScratchThread).not.toHaveBeenCalled();
    },
    "/settings/connections?server=agt_box",
  );
});

it("does not infer a member count or fall back to another server for an unknown deep link", async () => {
  const other = Object.assign(agent("agt_other", "Other", 3), { memberCount: undefined });
  const api: FakeApi = {
    agents: [other],
    secrets: new Map(),
    providers: [],
    reads: [],
    writes: [],
  };
  await withApi(
    api,
    <Servers />,
    async (screen) => {
      await expect.element(page.getByText("Server unavailable")).toBeVisible();
      await expect.element(button("New session")).not.toBeInTheDocument();
      expect(api.reads).toEqual(["/paddock/agents"]);
      await click("Servers");
      await expect.element(button("Other")).toBeVisible();
      await expect.element(button("Other").getByText("1 member")).not.toBeInTheDocument();
      expect(screen.router!.state.location.href).toBe("/settings/connections");
    },
    "/settings/connections?server=agt_missing",
  );
});

it("the home screen without agents adds the first agent instead of pairing a computer", async () => {
  const api: FakeApi = {
    agents: [],
    secrets: new Map(),
    providers: [],
    sandboxes: [[instance("e2b", "e2b"), instance("sbp_lab", "Lab")]],
    reads: [],
    writes: [],
  };
  await withApi(
    api,
    <SidebarProvider>
      <HostedEmptyState />
    </SidebarProvider>,
    async () => {
      await expect.element(page.getByText("No servers yet")).toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "Join server" }))
        .toHaveAttribute("href", "/join");
      await expect
        .element(page.getByText("Create a server to start your first session."))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("t3 pair");
      expect(document.body.textContent).not.toContain("Add pairing link");
      expect(api.reads).not.toContain("/paddock/sandbox-providers");

      await userEvent.click(page.getByRole("button", { name: "New server" }));
      await userEvent.fill(page.getByLabelText("Name"), "First agent");
      await expect.element(sandboxSelect()).toHaveTextContent("Select a sandbox provider");
      await expect.element(page.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
      await chooseSandbox("Lab");
      await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
      await expect
        .poll(() => api.agents.map((entry) => entry.metadata.name))
        .toEqual(["First agent"]);
      expect(api.writes).toContainEqual({
        method: "POST",
        path: "/paddock/agents",
        body: { name: "First agent", sandboxProvider: "sbp_lab" },
      });
    },
  );
});

it("reads the dialog's sandbox providers anew on each opening and for each account, never from an earlier form", async () => {
  type Listing = { readonly data: ReadonlyArray<SandboxProviderOption> };
  const reads: Array<PromiseWithResolvers<Listing>> = [];
  const answer = async (index: number, data: ReadonlyArray<SandboxProviderOption>) => {
    reads[index]!.resolve({ data });
    await reads[index]!.promise;
  };
  using sandboxProviders = vi.spyOn(padcodeServers, "sandboxProviders").mockImplementation(() => {
    const read = Promise.withResolvers<Listing>();
    reads.push(read);
    return read.promise;
  });
  const api: FakeApi = { agents: [], secrets: new Map(), providers: [], writes: [] };
  await withApi(
    api,
    <SidebarProvider>
      <HostedEmptyState />
    </SidebarProvider>,
    async () => {
      const add = page.getByRole("button", { name: "Add", exact: true });
      const open = async (reads: number) => {
        await userEvent.click(page.getByRole("button", { name: "New server" }));
        await expect.poll(() => sandboxProviders.mock.calls.length).toBe(reads);
      };
      const cancel = () => userEvent.click(page.getByRole("button", { name: "Cancel" }));
      await expect.element(page.getByText("No servers yet")).toBeVisible();
      expect(sandboxProviders).not.toHaveBeenCalled();

      await open(1);
      await userEvent.fill(page.getByLabelText("Name"), "Draft");
      await expect.element(sandboxSelect()).toBeDisabled();
      await expect.element(add).toBeDisabled();
      await cancel();
      await open(2);
      await expect.element(page.getByLabelText("Name")).toHaveValue("");
      await answer(0, [instance("sbp_stale", "Stale", true)]);
      await answer(1, [
        instance("shared", "shared", true),
        instance("sbp_twin", "shared"),
        instance("sbp_lab", "Lab"),
      ]);
      await expect.element(sandboxSelect().getByText("shared", { exact: true })).toBeVisible();
      await expect.element(sandboxSelect().getByText("Default", { exact: true })).toBeVisible();
      await userEvent.click(sandboxSelect());
      const listbox = page.getByRole("listbox");
      await expect.poll(() => listbox.getByRole("option").elements().length).toBe(3);
      const twin = listbox.getByRole("option", { name: /sbp_twin/ });
      await expect.element(twin.getByText("shared", { exact: true })).toBeVisible();
      expect(listbox.element().textContent).not.toMatch(/Stale|·|Not available/);
      await userEvent.keyboard("{Escape}");
      await cancel();

      await open(3);
      activatePadcodeAccount({ status: "authenticated", me: { ...SIGNED_IN, userId: "other" } });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      await open(4);
      await answer(2, [instance("sbp_previous", "Previous", true)]);
      await answer(3, [instance("sbp_other", "Other")]);
      await expect.element(sandboxSelect()).toHaveTextContent("Select a sandbox provider");
      await userEvent.click(sandboxSelect());
      await expect.poll(() => page.getByRole("option").elements().length).toBe(1);
      await expect.element(page.getByRole("option", { name: "Other" })).toBeVisible();
    },
  );
});

it("keeps the name and choice in place when the sandbox provider is refused, and creates only with a listed choice", async () => {
  const shared = instance("shared", "shared", true);
  const lab = instance("sbp_lab", "Lab");
  const reloading = Promise.withResolvers<SandboxRead>();
  const gate = Promise.withResolvers<void>();
  const api: FakeApi = {
    agents: [],
    secrets: new Map(),
    providers: [],
    sandboxes: ["error", [shared, lab], reloading.promise, [shared]],
    createRefusals: ["server_busy", "sandbox_provider_in_use", "sandbox_provider_unavailable"],
    reads: [],
    writes: [],
  };
  await withApi(api, <Servers />, async () => {
    const create = button("Create server");
    const name = page.getByLabelText("Server name");
    const sandboxReads = () =>
      api.reads!.filter((path) => path === "/paddock/sandbox-providers").length;
    const creations = () =>
      api.writes.filter(({ method, path }) => method === "POST" && path === "/paddock/agents");
    await click("New server");
    await userEvent.fill(name, "Build box");
    await expect.element(page.getByText("Could not load sandbox providers")).toBeVisible();
    await expect.element(create).toBeDisabled();
    await click("Retry");
    await expect.element(sandboxSelect().getByText("shared", { exact: true })).toBeVisible();
    await chooseSandbox("Lab");

    await click("Create server");
    await expect.element(page.getByText("Could not create server")).toBeVisible();
    await expect.element(page.getByText("server_busy")).toBeVisible();
    expect(sandboxReads()).toBe(2);

    await click("Create server");
    await expect
      .element(page.getByRole("alert").getByText("This sandbox provider is already in use."))
      .toBeVisible();
    await expect.element(page.getByText("Could not create server")).not.toBeInTheDocument();
    await expect.element(sandboxSelect()).toHaveTextContent("Select a sandbox provider");
    await expect.element(create).toBeDisabled();
    reloading.resolve([shared, lab]);
    await expect.element(sandboxSelect()).toHaveTextContent("Lab");
    await expect.element(sandboxSelect()).toHaveAttribute("aria-invalid", "true");
    await expect.element(name).toHaveValue("Build box");

    await click("Create server");
    await expect.element(page.getByText("This sandbox provider is unavailable.")).toBeVisible();
    await expect.element(sandboxSelect()).toHaveTextContent("Select a sandbox provider");
    await expect.poll(sandboxReads).toBe(4);
    await expect.element(create).toBeDisabled();
    await chooseSandbox(/^shared/);
    await expect
      .element(page.getByText("This sandbox provider is unavailable."))
      .not.toBeInTheDocument();

    api.createGate = gate.promise;
    await userEvent.dblClick(create);
    await expect.element(name).toBeDisabled();
    await expect.element(page.getByRole("button", { name: /Create server$/ })).toBeDisabled();
    gate.resolve();
    await expect.element(page.getByRole("heading", { name: "Build box", level: 2 })).toBeVisible();
    expect(creations().map(({ body }) => body)).toEqual([
      { name: "Build box", sandboxProvider: "sbp_lab" },
      { name: "Build box", sandboxProvider: "sbp_lab" },
      { name: "Build box", sandboxProvider: "sbp_lab" },
      { name: "Build box", sandboxProvider: "shared" },
    ]);
  });
});

it("lists sandbox providers in use last and unselectable, lined up with the trigger, and never picks another one for a taken choice", async () => {
  const team = instance("e2b", "Team sandbox with a name far longer than the field", true);
  const lab = instance("sbp_lab", "Lab");
  const office = instance(
    "sbp_office",
    "Office machine with a name longer than the field",
    false,
    true,
  );
  const taken = (provider: SandboxProviderOption) => ({ ...provider, inUse: true });
  const api: FakeApi = {
    agents: [],
    secrets: new Map(),
    providers: [],
    sandboxes: [
      [team, office, lab],
      [team, office, taken(lab)],
      [taken(team), office, taken(lab)],
    ],
    createRefusals: ["sandbox_provider_in_use", "sandbox_provider_in_use"],
    writes: [],
  };
  const size = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(360, 720);
  await using _size = { [Symbol.asyncDispose]: () => page.viewport(size.width, size.height) };
  await withApi(api, <Servers />, async () => {
    const listbox = page.getByRole("listbox");
    const options = () =>
      listbox
        .getByRole("option")
        .elements()
        .map((option) => [option.textContent, option.getAttribute("aria-disabled")]);
    const refused = page.getByRole("alert").getByText("This sandbox provider is already in use.");
    const box = (element: Element) => element.getBoundingClientRect();
    const create = button("Create server");
    const settled = async () => {
      await expect.element(refused).toBeVisible();
      await expect.element(sandboxSelect()).toBeEnabled();
      await expect.element(sandboxSelect()).toHaveTextContent("Select a sandbox provider");
      await expect.element(create).toBeDisabled();
    };
    await click("New server");
    await userEvent.fill(page.getByLabelText("Server name"), "Build box");
    const badge = sandboxSelect().getByText("Default", { exact: true });
    await expect.element(badge).toBeVisible();
    await userEvent.click(sandboxSelect());
    await expect.element(listbox.getByRole("group", { name: "Not available" })).toBeVisible();
    await expect.poll(options).toEqual([
      [`${team.name}Default`, null],
      ["Lab", null],
      [`${office.name}In use`, "true"],
    ]);

    const trigger = box(sandboxSelect().element());
    const frame = box(listbox.element().parentElement!);
    expect(frame.left).toBeCloseTo(trigger.left, 0);
    expect(frame.right).toBeCloseTo(trigger.right, 0);
    const edge = box(badge.element()).right;
    expect(box(listbox.getByText("Default", { exact: true }).element()).right).toBeCloseTo(edge, 0);
    expect(box(listbox.getByText("In use", { exact: true }).element()).right).toBeCloseTo(edge, 0);
    const start = box(listbox.getByText("Lab", { exact: true }).element()).left;
    expect(box(listbox.getByText("Not available").element()).left).toBeCloseTo(start, 0);
    for (const name of [
      sandboxSelect().getByText(team.name),
      listbox.getByText(team.name),
      listbox.getByText(office.name),
    ]) {
      expect(name.element().scrollWidth).toBeGreaterThan(name.element().clientWidth);
    }

    await userEvent.click(listbox.getByRole("option", { name: "Lab", exact: true }));
    await expect.element(sandboxSelect()).toHaveTextContent("Lab");
    await click("Create server");
    await settled();
    await expect.element(page.getByLabelText("Server name")).toHaveValue("Build box");
    await userEvent.click(sandboxSelect());
    await expect.poll(options).toEqual([
      [`${team.name}Default`, null],
      [`${office.name}In use`, "true"],
      ["LabIn use", "true"],
    ]);

    await userEvent.click(listbox.getByRole("option", { name: /^Team sandbox/ }));
    await expect.element(refused).not.toBeInTheDocument();
    await click("Create server");
    await settled();
    await expect.element(page.getByText("No sandbox providers available")).not.toBeInTheDocument();
    await userEvent.click(sandboxSelect());
    await expect.poll(options).toEqual([
      [`${team.name}In use`, "true"],
      [`${office.name}In use`, "true"],
      ["LabIn use", "true"],
    ]);
    await userEvent.keyboard("{Escape}");
    expect(
      api.writes.filter(({ method, path }) => method === "POST" && path === "/paddock/agents"),
    ).toEqual([
      {
        method: "POST",
        path: "/paddock/agents",
        body: { name: "Build box", sandboxProvider: "sbp_lab" },
      },
      {
        method: "POST",
        path: "/paddock/agents",
        body: { name: "Build box", sandboxProvider: "e2b" },
      },
    ]);
  });
});

it("lists an agent's secrets and sets one write-only with its hosts", async () => {
  const api: FakeApi = {
    agents: [agent("agt_secrets", "Secret agent", 3)],
    secrets: new Map([
      [
        "agt_secrets",
        [
          {
            name: "GITHUB_TOKEN",
            setAt: "2026-12-09T10:00:00.000Z",
            hosts: [{ host: "github.com" }],
          },
        ],
      ],
    ]),
    providers: [],
    writes: [],
  };
  await withApi(api, <AgentSecretsSettings />, async () => {
    await expect.element(page.getByText("GITHUB_TOKEN")).toBeVisible();
    await expect
      .element(
        page.getByText(
          "Values are never shown again after you save them. The agent can read a secret unless it is bound to hosts and the sandbox provider keeps it outside the sandbox.",
        ),
      )
      .toBeVisible();
    await expect.element(page.getByText("github.com", { exact: true })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Delete GITHUB_TOKEN" })).toBeEnabled();

    await userEvent.click(page.getByRole("button", { name: "Add secret" }));
    await expect
      .element(
        page.getByText(
          "Without hosts, the agent can read this value. With hosts, E2B sandboxes show the agent only a placeholder. In other sandboxes, the agent can still read it.",
        ),
      )
      .toBeVisible();
    await userEvent.fill(page.getByLabelText("Name"), "API_TOKEN");
    await userEvent.fill(page.getByLabelText("Value"), "s3cret");
    await userEvent.fill(
      page.getByLabelText("Hosts (optional)"),
      "api.example.com, uploads.example.com",
    );
    await userEvent.click(page.getByRole("button", { name: "Save secret" }));
    await expect.element(page.getByText("API_TOKEN")).toBeVisible();
    expect(api.writes).toContainEqual({
      method: "PUT",
      path: "/paddock/agents/agt_secrets/secrets/API_TOKEN",
      body: {
        value: "s3cret",
        hosts: [{ host: "api.example.com" }, { host: "uploads.example.com" }],
      },
    });
    expect(document.body.textContent).not.toContain("s3cret");

    await userEvent.click(page.getByRole("button", { name: "Delete API_TOKEN" }));
    await userEvent.click(page.getByRole("button", { name: "Delete secret" }));
    await expect.element(page.getByText("API_TOKEN")).not.toBeInTheDocument();
  });
});

it("shows only the selected agent's secrets", async () => {
  const secret = (name: string): SecretInfo => ({
    name,
    setAt: "2026-12-09T10:00:00.000Z",
    hosts: null,
  });
  const api: FakeApi = {
    agents: [agent("agt_first", "First agent", 3), agent("agt_second", "Second agent", 3)],
    secrets: new Map([
      ["agt_first", [secret("FIRST_TOKEN")]],
      ["agt_second", [secret("SECOND_TOKEN")]],
    ]),
    providers: [],
    writes: [],
  };
  await withApi(api, <AgentSecretsSettings agentId="agt_second" />, async () => {
    await expect.element(page.getByText("SECOND_TOKEN")).toBeVisible();
    expect(document.body.textContent).not.toContain("FIRST_TOKEN");
    expect(document.body.textContent).not.toContain("First agent");
  });
});

it("adds, tests and deletes a model provider", async () => {
  const api: FakeApi = { agents: [], secrets: new Map(), providers: [], writes: [] };
  await withApi(
    api,
    <ToastProvider>
      <ModelProvidersSettings />
    </ToastProvider>,
    async () => {
      await expect.element(page.getByText("No model providers")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Add provider" }));
      await userEvent.fill(page.getByLabelText("Name"), "work");
      await userEvent.fill(page.getByLabelText("API key"), "sk-live-1234");
      await userEvent.fill(page.getByLabelText("Models"), "claude-a, claude-b");
      await userEvent.click(page.getByRole("button", { name: "Save provider" }));
      await expect.element(page.getByText("work", { exact: true })).toBeVisible();
      await expect.element(page.getByText("2 models", { exact: false })).toBeVisible();
      expect(api.writes).toContainEqual({
        method: "POST",
        path: "/paddock/model-providers",
        body: {
          name: "work",
          protocols: ["anthropic"],
          apiKey: "sk-live-1234",
          models: ["claude-a", "claude-b"],
        },
      });

      await userEvent.click(page.getByRole("button", { name: "Edit work" }));
      await expect
        .element(page.getByLabelText("Base URL (optional)"))
        .toHaveAttribute("placeholder", "https://api.anthropic.com");
      await userEvent.fill(page.getByLabelText("Models"), "claude-a, claude-b, claude-c");
      await userEvent.click(page.getByRole("button", { name: "Save provider" }));
      await expect.element(page.getByText("3 models", { exact: false })).toBeVisible();
      expect(api.writes).toContainEqual({
        method: "PATCH",
        path: "/paddock/model-providers/work",
        body: { models: ["claude-a", "claude-b", "claude-c"] },
      });

      await userEvent.click(page.getByRole("button", { name: "Test work" }));
      await expect
        .poll(() => api.writes.some((write) => write.path === "/paddock/model-providers/work/test"))
        .toBe(true);
      await expect
        .element(page.getByText("OpenAI: the tool call: 404 no such route", { exact: true }))
        .toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Delete work" }));
      await userEvent.click(page.getByRole("button", { name: "Delete provider" }));
      await expect.element(page.getByText("No model providers")).toBeVisible();
    },
  );
});

const chooseProtocol = async (name: string) => {
  await userEvent.click(page.getByRole("combobox", { name: "Protocol" }));
  await userEvent.click(page.getByRole("option", { name, exact: true }));
};

it("adds a provider of OpenAI's protocol, and one of both only with a base URL", async () => {
  const api: FakeApi = { agents: [], secrets: new Map(), providers: [], writes: [] };
  await withApi(api, <ModelProvidersSettings />, async () => {
    await click("Add provider");
    await userEvent.click(page.getByRole("combobox", { name: "Protocol" }));
    expect(
      page
        .getByRole("option")
        .all()
        .map((option) => option.element().textContent),
    ).toEqual(["Anthropic", "OpenAI", "Anthropic and OpenAI"]);
    await userEvent.click(page.getByRole("option", { name: "OpenAI", exact: true }));
    await expect
      .element(page.getByLabelText("Base URL (optional)"))
      .toHaveAttribute("placeholder", "https://api.openai.com");
    await userEvent.fill(page.getByLabelText("Name"), "direct");
    await userEvent.fill(page.getByLabelText("API key"), "sk-direct");
    await userEvent.fill(page.getByLabelText("Models"), "gpt-a");
    await click("Save provider");
    await expect.element(page.getByText("direct", { exact: true })).toBeVisible();

    await click("Add provider");
    await chooseProtocol("Anthropic and OpenAI");
    await userEvent.fill(page.getByLabelText("Name"), "relay");
    await userEvent.fill(page.getByLabelText("API key"), "sk-relay");
    await userEvent.fill(page.getByLabelText("Models"), "claude-a");
    await expect.element(button("Save provider")).toBeDisabled();
    await userEvent.fill(
      page.getByLabelText("Base URL", { exact: true }),
      " https://llm.example.com ",
    );
    await click("Save provider");
    await expect.element(page.getByText("relay", { exact: true })).toBeVisible();
    expect(api.writes.map((write) => write.body)).toEqual([
      { name: "direct", protocols: ["openai"], apiKey: "sk-direct", models: ["gpt-a"] },
      {
        name: "relay",
        protocols: ["anthropic", "openai"],
        apiKey: "sk-relay",
        models: ["claude-a"],
        baseUrl: "https://llm.example.com",
      },
    ]);
  });
});

it("changes an existing provider's protocols and keeps the preferred one first", async () => {
  const provider = (name: string, protocols: ModelProvider["protocols"]): ModelProvider => ({
    name,
    protocols,
    baseUrl: "https://llm.example.com",
    keyPreview: "sk-…1234",
    models: [{ id: "gpt-a" }],
    status: "ok",
    lastError: null,
    statusChangedAt: "2026-12-09T12:00:00.000Z",
    createdAt: "2026-12-09T12:00:00.000Z",
    updatedAt: "2026-12-09T12:00:00.000Z",
  });
  const api: FakeApi = {
    agents: [],
    secrets: new Map(),
    providers: [provider("both", ["openai", "anthropic"]), provider("single", ["openai"])],
    writes: [],
  };
  const save = async () => {
    await click("Save provider");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  };
  await withApi(api, <ModelProvidersSettings />, async () => {
    await expect.element(page.getByText("OpenAI, Anthropic", { exact: false })).toBeVisible();
    await click("Edit both");
    await chooseProtocol("Anthropic");
    await chooseProtocol("Anthropic and OpenAI");
    await userEvent.fill(page.getByLabelText("Models"), "gpt-b");
    await save();

    await click("Edit single");
    await chooseProtocol("Anthropic and OpenAI");
    await save();

    await click("Edit both");
    await chooseProtocol("Anthropic");
    await save();

    expect(api.writes).toEqual([
      { method: "PATCH", path: "/paddock/model-providers/both", body: { models: ["gpt-b"] } },
      {
        method: "PATCH",
        path: "/paddock/model-providers/single",
        body: { models: ["gpt-a"], protocols: ["openai", "anthropic"] },
      },
      {
        method: "PATCH",
        path: "/paddock/model-providers/both",
        body: { models: ["gpt-b"], protocols: ["anthropic"] },
      },
    ]);
  });
});

it("edits an agent's MCP servers, environment and rules", async () => {
  const layer = {
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env: { EXISTING: "1" },
    mcpServers: [] as unknown[],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
  };
  const server = {
    name: "docs",
    kind: "http",
    command: "",
    args: null,
    env: null,
    url: "https://docs.example.com/mcp",
    headers: null,
    enabled: true,
  };
  const config = {
    template: null,
    agent: { ...layer, mcpServers: [server] },
    session: null,
    merged: { ...layer, mcpServers: [server] },
  };
  const api: FakeApi = {
    agents: [agent("agt_cfg", "Config agent", 3)],
    secrets: new Map(),
    providers: [],
    config,
    writes: [],
  };
  await withApi(api, <ServerConfiguration agentId="agt_cfg" />, async () => {
    await userEvent.click(page.getByRole("button", { name: /MCP servers/ }));
    await expect
      .element(page.getByText("https://docs.example.com/mcp", { exact: false }))
      .toBeVisible();
    await userEvent.click(page.getByRole("switch", { name: "Enable docs" }));
    await userEvent.fill(page.getByRole("textbox", { name: "MCP server name" }), "local");
    await userEvent.fill(
      page.getByRole("textbox", { name: "MCP server command" }),
      "npx -y mcp-local",
    );
    await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
    await userEvent.click(page.getByRole("button", { name: /Environment variables/ }));
    await expect
      .element(
        page.getByText(
          "For settings that aren't sensitive. Values stay visible here, and the agent can read them. Put keys and tokens in Secrets.",
        ),
      )
      .toBeVisible();
    await click("Add variable");
    await userEvent.fill(page.getByLabelText("Variable name 2"), "NEW");
    await userEvent.fill(page.getByLabelText("Variable value 2"), "two=2");
    await userEvent.click(page.getByRole("button", { name: "Save variables" }));
    await userEvent.click(page.getByRole("button", { name: /Permissions/ }));
    await userEvent.fill(page.getByLabelText("Deny"), "Bash(rm *)");
    await userEvent.click(page.getByRole("button", { name: "Save rules" }));
    await expect.poll(() => api.writes.length).toBe(4);
    expect(api.writes).toEqual([
      {
        method: "PUT",
        path: "/paddock/agents/agt_cfg/config/mcp-servers/docs/enabled",
        body: { enabled: false },
      },
      {
        method: "PUT",
        path: "/paddock/agents/agt_cfg/config/mcp-servers/local",
        body: { kind: "stdio", command: "npx", args: ["-y", "mcp-local"] },
      },
      {
        method: "PATCH",
        path: "/paddock/agents/agt_cfg/config",
        body: { env: { EXISTING: "1", NEW: "two=2" } },
      },
      {
        method: "PATCH",
        path: "/paddock/agents/agt_cfg/config",
        body: { rules: { allow: [], deny: ["Bash(rm *)"] } },
      },
    ]);
  });
});
