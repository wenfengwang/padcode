import type { ConfigLayers } from "@paddockai/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { agentConfigAtom } from "~/state/agents";
import { installPadcodeAccount, paddockAgent } from "../../../test/paddockApp";
import { render } from "../../../test/render";
import { ServerConfiguration } from "./AgentConfigDialog";

function configuration(env: Record<string, string>): ConfigLayers {
  const layer = {
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env,
    mcpServers: [],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
  };
  return { template: null, session: null, agent: { ...layer }, merged: layer };
}

function installConfigApi(reply: (request: Request, path: string) => Response | Promise<Response>) {
  using cleanup = new DisposableStack();
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  cleanup.defer(() => vi.unstubAllEnvs());
  const fetch = globalThis.fetch;
  cleanup.use(
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === window.location.origin) return fetch(input, init);
      if (url.pathname === "/paddock/agents") {
        return Response.json({
          data: [paddockAgent("agt_one", "One"), paddockAgent("agt_two", "Two")],
          unavailableAgentIds: [],
        });
      }
      return reply(request, url.pathname);
    }),
  );
  cleanup.use(installPadcodeAccount());
  return cleanup.move();
}

const panel = (agentId: string) => (
  <AppAtomRegistryProvider>
    <ServerConfiguration agentId={agentId} />
  </AppAtomRegistryProvider>
);
const button = (name: string | RegExp) => page.getByRole("button", { name });
const textbox = (name: string) => page.getByRole("textbox", { name, exact: true });

it("preserves drafts through folding and retry, but never across servers with cached configs", async () => {
  const one = configuration({ ORIGINAL: "1" });
  const two = configuration({ OTHER: "2" });
  let fail = true;
  using _api = installConfigApi((_, path) => {
    if (path === "/paddock/agents/agt_two/config") return Response.json(two);
    if (fail) {
      fail = false;
      return Response.json({ error: { message: "Read failed" } }, { status: 400 });
    }
    return Response.json(one);
  });
  using _cached = { [Symbol.dispose]: appAtomRegistry.mount(agentConfigAtom("agt_two")) };
  await using screen = await render(panel("agt_one"));
  await expect.element(screen.getByText("Read failed")).toBeVisible();
  await button("Retry").click();
  await button(/Environment variables/).click();
  await userEvent.fill(textbox("Variable value 1"), "unsaved");
  await button(/Permissions/).click();
  await expect.element(button(/Environment variables/)).toHaveAttribute("aria-expanded", "false");
  await userEvent.fill(textbox("Deny"), "Read");
  await userEvent.keyboard("{Escape}");
  await expect.element(button(/Permissions/)).toHaveFocus();
  await button(/MCP servers/).click();
  await userEvent.fill(textbox("MCP server name"), "pending");
  await button(/MCP servers/).click();
  one.agent.env = { UPDATED: "3" };
  fail = true;
  await button("Refresh configuration").click();
  await expect.element(screen.getByText("Read failed")).toBeVisible();
  await button("Retry").click();
  await button(/MCP servers/).click();
  await expect.element(textbox("MCP server name")).toHaveValue("pending");
  await button(/Permissions/).click();
  await expect.element(textbox("Deny")).toHaveValue("Read");
  await button(/Environment variables/).click();
  await expect.element(textbox("Variable value 1")).toHaveValue("unsaved");
  await button("Cancel").click();
  await button(/Environment variables/).click();
  await expect.element(textbox("Variable name 1")).toHaveValue("UPDATED");
  await userEvent.fill(textbox("Variable value 1"), "only on one");
  await screen.rerender(panel("agt_two"));
  await expect.element(button(/Environment variables/)).toHaveAttribute("aria-expanded", "false");
  await button(/Environment variables/).click();
  await expect.element(textbox("Variable name 1")).toHaveValue("OTHER");
  await expect.element(textbox("Variable value 1")).toHaveValue("2");
  await button(/Permissions/).click();
  await expect.element(textbox("Deny")).toHaveValue("");
  await button(/MCP servers/).click();
  await expect.element(textbox("MCP server name")).toHaveValue("");
});

it("rejects invalid or duplicate names, preserves exact values and clears only the edited layer", async () => {
  const config = configuration({ KEEP: "1" });
  config.agent.rules = { allow: ["Read"], deny: [] };
  config.merged.env = { KEEP: "1", INHERITED: "2" };
  const writes: unknown[] = [];
  using _api = installConfigApi(async (request) => {
    if (request.method === "PATCH") {
      const patch = await request.json();
      writes.push(patch);
      Object.assign(config.agent, patch);
    }
    return Response.json(config);
  });
  await using screen = await render(panel("agt_one"));
  await button(/Environment variables.*1 set/).click();
  await button("Add variable").click();
  await userEvent.fill(textbox("Variable name 2"), "1BAD");
  await button("Save variables").click();
  await expect.element(screen.getByText(/letter or underscore/)).toBeVisible();
  await userEvent.fill(textbox("Variable name 2"), " KEEP ");
  await button("Save variables").click();
  await expect.element(screen.getByText(/unique name/)).toBeVisible();
  expect(writes).toEqual([]);
  await button("Remove variable 1").click();
  await userEvent.fill(textbox("Variable value 1"), " a=b ");
  await button("Save variables").click();
  await expect.element(button(/Environment variables/)).toHaveAttribute("aria-expanded", "false");
  await button(/Environment variables/).click();
  await expect.element(textbox("Variable value 1")).toHaveValue(" a=b ");
  await button("Remove variable 1").click();
  await button("Save variables").click();
  await expect.element(button(/Environment variables.*None/)).toBeVisible();
  await button(/Permissions.*Custom/).click();
  await userEvent.fill(textbox("Allow"), "  \n");
  await button("Save rules").click();
  await expect.element(button(/Permissions.*Default/)).toBeVisible();
  expect(writes).toEqual([{ env: { KEEP: " a=b " } }, { env: {} }, { rules: null }]);
});

it("only removes server-defined MCP entries and supports HTTP alongside inherited switches", async () => {
  const config = configuration({});
  const own = {
    name: "own",
    kind: "stdio",
    command: "bin",
    args: null,
    env: null,
    url: "",
    headers: null,
    enabled: true,
  } as const;
  const inherited = { ...own, name: "inherited", enabled: false };
  config.agent.mcpServers = [own, { name: inherited.name, enabled: false }];
  config.merged.mcpServers = [own, inherited];
  const writes: unknown[] = [];
  using _api = installConfigApi(async (request, path) => {
    if (request.method === "DELETE") {
      writes.push([request.method, path]);
      config.merged.mcpServers = [inherited];
    } else if (request.method === "PUT") {
      writes.push([request.method, path, await request.json()]);
      if (path.endsWith("/enabled")) inherited.enabled = true;
    }
    return Response.json(config);
  });
  await using screen = await render(panel("agt_one"));
  await button(/MCP servers.*1 enabled/).click();
  await expect.element(button("Remove inherited")).not.toBeInTheDocument();
  await screen.getByRole("switch", { name: "Enable inherited" }).click();
  await expect.element(button(/MCP servers.*2 enabled/)).toBeVisible();
  await button("Remove own").click();
  await expect.element(button("Remove own")).not.toBeInTheDocument();
  await userEvent.fill(textbox("MCP server name"), "net");
  await screen.getByRole("combobox", { name: "Transport" }).click();
  await page.getByRole("option", { name: "http" }).click();
  await userEvent.fill(textbox("MCP server URL"), "https://tool.test/mcp");
  await button("Add").click();
  await expect.element(textbox("MCP server name")).toHaveValue("");
  const base = "/paddock/agents/agt_one/config/mcp-servers";
  expect(writes).toEqual([
    ["PUT", `${base}/inherited/enabled`, { enabled: true }],
    ["DELETE", `${base}/own`],
    ["PUT", `${base}/net`, { kind: "http", url: "https://tool.test/mcp" }],
  ]);
});
