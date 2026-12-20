import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { installPadcodeAccount } from "../../../test/paddockApp";
import type { Agent, SecretInfo } from "@paddockai/client";
import type { ModelProvider } from "@paddockai/server";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { HostedEmptyState } from "../HostedEmptyState";
import { SidebarProvider } from "../ui/sidebar";
import { AgentConfigDialog } from "./AgentConfigDialog";
import { AgentSecretsSettings } from "./AgentSecretsSettings";
import { AddAgentDialog, AgentEnvironmentRows } from "./AgentSettings";
import { ModelProvidersSettings } from "./ModelProvidersSettings";

const API = "https://api.padcode.test";

function agent(id: string, name: string, version: number): Agent {
  return {
    id,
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

interface FakeApi {
  agents: Agent[];
  secrets: Map<string, SecretInfo[]>;
  providers: ModelProvider[];
  readonly config?: unknown;
  readonly reads?: string[];
  readonly writes: Array<{
    readonly method: string;
    readonly path: string;
    readonly body: unknown;
  }>;
}

async function withApi(api: FakeApi, ui: ReactNode, body: () => Promise<void>) {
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
    if (path === "/paddock/agents" && request.method === "GET")
      return Response.json({ data: api.agents, unavailableAgentIds: [] });
    if (path === "/paddock/agents" && request.method === "POST") {
      const created = agent(`agt_${api.agents.length + 1}`, (payload as { name: string }).name, 3);
      api.agents = [...api.agents, created];
      return Response.json(created);
    }
    const agentMatch = /^\/paddock\/agents\/([^/]+)(\/.*)?$/.exec(path);
    if (agentMatch) {
      const [, id, rest = ""] = agentMatch;
      if (rest.startsWith("/config")) return Response.json(api.config);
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
          declared: false,
          hosts: input.hosts ?? null,
        };
        api.secrets.set(id!, [...others, info]);
        return Response.json(info);
      }
    }
    if (path === "/paddock/model-providers" && request.method === "GET")
      return Response.json({ data: api.providers });
    if (path === "/paddock/model-providers" && request.method === "POST") {
      const input = payload as { name: string; kind: ModelProvider["kind"]; models: string[] };
      const created = {
        name: input.name,
        kind: input.kind,
        baseUrl: null,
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
        return Response.json({ ok: false, models: null, error: "bad key" });
      if (request.method === "DELETE") {
        api.providers = api.providers.filter((entry) => entry.name !== name);
        return new Response(null, { status: 204 });
      }
      if (request.method === "PATCH") {
        const input = payload as { models?: string[] };
        api.providers = api.providers.map((entry) =>
          entry.name === name && input.models
            ? { ...entry, models: input.models.map((model) => ({ id: model })) }
            : entry,
        );
        return Response.json(api.providers.find((entry) => entry.name === name));
      }
    }
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  });
  using _account = installPadcodeAccount();
  await using _screen = await render(<AppAtomRegistryProvider>{ui}</AppAtomRegistryProvider>);
  await body();
}

it("manages reusable invitations and removes a member only after confirmation", async () => {
  const api: FakeApi = {
    agents: [agent("agt_box", "Build server", 3), agent("agt_test", "Test server", 2)],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  using copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const click = (name: string) => userEvent.click(page.getByRole("button", { name, exact: true }));
  await withApi(api, <AgentEnvironmentRows />, async () => {
    await click("Members of Build server");
    await expect.element(page.getByText("Teammate")).toBeVisible();
    await expect.element(page.getByText(/all past and future sessions/)).toBeVisible();
    await click("Create invitation link");
    await click("Copy link");
    expect(copy).toHaveBeenCalledWith(`https://padcode.test/join#inv_${"a".repeat(43)}`);
    await click("Replace link");
    await click("Done");
    await click("Members of Test server");
    await expect
      .element(page.getByRole("button", { name: "Create invitation link" }))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    await click("Done");
    await click("Members of Build server");
    await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    await click("Revoke link");
    await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    await click("Create invitation link");
    await click("Remove");
    await click("Cancel");
    await expect.element(page.getByText("Teammate")).toBeVisible();
    await click("Remove");
    await click("Remove member");
    await expect.element(page.getByText("No other members yet")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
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
    agents: [Object.assign(agent("agt_joined", "Joined server", 1), { role: "member" })],
    reads: [],
    secrets: new Map(),
    providers: [],
    writes: [],
  };
  await withApi(
    api,
    <>
      <AgentEnvironmentRows />
      <AgentSecretsSettings agentId="agt_joined" />
    </>,
    async () => {
      await expect
        .element(page.getByRole("button", { name: "New session on Joined server" }))
        .toBeEnabled();
      await expect
        .element(page.getByText("Only the server owner can manage this server."))
        .toBeVisible();
      for (const label of ["Upgrade", "Rename", "Configure", "Delete", "Members", "Add secret"]) {
        await expect
          .element(page.getByRole("button", { name: new RegExp(label) }))
          .not.toBeInTheDocument();
      }
      expect(api.reads).toEqual(["/paddock/agents"]);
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
  await withApi(
    api,
    <div>
      <AddAgentDialog />
      <AgentEnvironmentRows />
    </div>,
    async () => {
      await expect.element(page.getByText("Old agent")).toBeVisible();
      await expect.element(page.getByText("Template v2 · Sleeping")).toBeVisible();

      await userEvent.click(page.getByRole("button", { name: "Upgrade Old agent" }));
      await expect.element(page.getByText("Template v3 · Sleeping")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Upgrade Old agent" }))
        .not.toBeInTheDocument();

      expect(api.writes).toContainEqual({
        method: "POST",
        path: "/paddock/agents/agt_old/upgrade",
        body: undefined,
      });

      await userEvent.click(page.getByRole("button", { name: "New server" }));
      await userEvent.fill(page.getByLabelText("Name"), "  Fresh agent ");
      await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
      await expect.element(page.getByText("Fresh agent")).toBeVisible();
      expect(api.writes).toContainEqual({
        method: "POST",
        path: "/paddock/agents",
        body: { name: "Fresh agent" },
      });

      await userEvent.click(page.getByRole("button", { name: "Rename Fresh agent" }));
      await userEvent.fill(page.getByLabelText("Name", { exact: true }), "Renamed agent");
      await userEvent.click(page.getByRole("button", { name: "Save" }));
      await expect.element(page.getByText("Renamed agent")).toBeVisible();
      expect(api.writes).toContainEqual({
        method: "PATCH",
        path: "/paddock/agents/agt_2",
        body: { name: "Renamed agent" },
      });

      await userEvent.click(page.getByRole("button", { name: "Delete Renamed agent" }));
      await userEvent.click(page.getByRole("button", { name: "Delete server" }));
      await expect.element(page.getByText("Renamed agent")).not.toBeInTheDocument();
      expect(api.agents.map((entry) => entry.id)).toEqual(["agt_old"]);
    },
  );
});

it("the home screen without agents adds the first agent instead of pairing a computer", async () => {
  const api: FakeApi = { agents: [], secrets: new Map(), providers: [], writes: [] };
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

      await userEvent.click(page.getByRole("button", { name: "New server" }));
      await userEvent.fill(page.getByLabelText("Name"), "First agent");
      await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
      await expect
        .poll(() => api.agents.map((entry) => entry.metadata.name))
        .toEqual(["First agent"]);
      expect(api.writes).toContainEqual({
        method: "POST",
        path: "/paddock/agents",
        body: { name: "First agent" },
      });
    },
  );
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
            declared: true,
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
    await expect.element(page.getByText("github.com · Required by the template")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Delete GITHUB_TOKEN" })).toBeDisabled();

    await userEvent.click(page.getByRole("button", { name: "Add secret" }));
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
    declared: false,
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
  await withApi(api, <ModelProvidersSettings />, async () => {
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
        kind: "anthropic",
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

    await userEvent.click(page.getByRole("button", { name: "Delete work" }));
    await userEvent.click(page.getByRole("button", { name: "Delete provider" }));
    await expect.element(page.getByText("No model providers")).toBeVisible();
  });
});

it("adds a Gemini provider on the official address, or on another vendor's", async () => {
  const api: FakeApi = { agents: [], secrets: new Map(), providers: [], writes: [] };
  await withApi(api, <ModelProvidersSettings />, async () => {
    await userEvent.click(page.getByRole("button", { name: "Add provider" }));
    await userEvent.click(page.getByRole("combobox", { name: "Kind" }));
    await userEvent.click(page.getByRole("option", { name: "Gemini" }));
    await expect
      .element(page.getByLabelText("Base URL (optional)"))
      .toHaveAttribute("placeholder", "https://generativelanguage.googleapis.com");
    await userEvent.fill(page.getByLabelText("Name"), "google");
    await userEvent.fill(page.getByLabelText("API key"), "AIza-1234");
    await userEvent.fill(page.getByLabelText("Models"), "gemini-4-neon");
    await userEvent.click(page.getByRole("button", { name: "Save provider" }));
    await expect.element(page.getByText("google", { exact: true })).toBeVisible();
    expect(api.writes).toContainEqual({
      method: "POST",
      path: "/paddock/model-providers",
      body: { name: "google", kind: "gemini", apiKey: "AIza-1234", models: ["gemini-4-neon"] },
    });

    await userEvent.click(page.getByRole("button", { name: "Add provider" }));
    await userEvent.fill(page.getByLabelText("Name"), "relay");
    await userEvent.fill(page.getByLabelText("Base URL (optional)"), " https://llm.example.com ");
    await userEvent.fill(page.getByLabelText("API key"), "sk-relay");
    await userEvent.fill(page.getByLabelText("Models"), "claude-a");
    await userEvent.click(page.getByRole("button", { name: "Save provider" }));
    await expect.element(page.getByText("relay", { exact: true })).toBeVisible();
    expect(api.writes).toContainEqual({
      method: "POST",
      path: "/paddock/model-providers",
      body: {
        name: "relay",
        kind: "anthropic",
        apiKey: "sk-relay",
        models: ["claude-a"],
        baseUrl: "https://llm.example.com",
      },
    });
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
  await withApi(
    api,
    <AgentConfigDialog agentId="agt_cfg" label="Config agent" onClose={() => {}} />,
    async () => {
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
      await userEvent.fill(
        page.getByRole("textbox", { name: "Environment variables" }),
        "EXISTING=1\nNEW=two=2",
      );
      await userEvent.click(page.getByRole("button", { name: "Save variables" }));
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
    },
  );
});
