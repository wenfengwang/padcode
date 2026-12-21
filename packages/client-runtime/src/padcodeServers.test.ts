import type { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import { expect, it } from "vite-plus/test";

import {
  createPadcodeServers,
  readServerInvite,
  sandboxProviderChoice,
  sandboxProviderRefusal,
} from "./padcodeServers.ts";

const web = "https://padcode.test";
const token = `inv_${"x".repeat(43)}`;
const link = `${web}/join#${token}`;

it("accepts only an invitation fragment on the build's own web app", () => {
  expect(readServerInvite(link, web)).toBe(token);
  expect(readServerInvite(link, null)).toBeNull();
  for (const bad of [
    token,
    `padcode://join#${token}`,
    `https://other.test/join#${token}`,
    `https://user@padcode.test/join#${token}`,
    `${web}/guest#${token}`,
    `${web}/join?token=${token}`,
    `${web}/join?next=other#${token}`,
    `${link}x`,
    link.slice(0, -1),
    `${web}/join#share_123`,
    `${web}/join#${encodeURIComponent("/".repeat(47))}`,
  ])
    expect(readServerInvite(bad, web)).toBeNull();
});

it("uses a separate explicit POST for joining, never putting a token in a URL", async () => {
  const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
  const servers = createPadcodeServers(async <A>(path: string, init?: RequestInit) => {
    calls.push({ path, init });
    return {} as A;
  });
  await servers.preview(token);
  expect(calls.map(({ path }) => path)).toEqual(["/paddock/invites/preview"]);
  await servers.accept(token);
  expect(calls.map(({ path }) => path)).toEqual([
    "/paddock/invites/preview",
    "/paddock/invites/accept",
  ]);
  for (const { init } of calls) {
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ token }),
    });
  }
  await servers.remove("server/1", "user/?");
  expect(calls.at(-1)).toMatchObject({
    path: "/paddock/agents/server%2F1/members/user%2F%3F",
    init: { method: "DELETE" },
  });
});

const instance = (id: string, name = id, isDefault = false): SandboxProviderOption => ({
  id,
  name,
  kind: "e2b",
  scope: id.startsWith("sbp_") ? "project" : "deployment",
  default: isDefault,
  inUse: false,
});

it("reads sandbox providers with a plain GET and refuses an answer of another shape", async () => {
  const answers: unknown[] = [
    { data: [{ ...instance("e2b", "e2b", true), config: {} }] },
    { data: [{ id: "e2b" }] },
    { data: [{ id: "e2b", name: "e2b", kind: "e2b", scope: "deployment", default: true }] },
  ];
  const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
  const servers = createPadcodeServers(async <A>(path: string, init?: RequestInit) => {
    calls.push({ path, init });
    return answers.shift() as A;
  });
  expect(await servers.sandboxProviders()).toEqual({ data: [instance("e2b", "e2b", true)] });
  expect(calls).toEqual([{ path: "/paddock/sandbox-providers", init: undefined }]);
  await expect(servers.sandboxProviders()).rejects.toThrow();
  await expect(servers.sandboxProviders()).rejects.toThrow();
  expect(sandboxProviderRefusal("sandbox_provider_in_use")).toBe(
    "This sandbox provider is already in use.",
  );
  expect(sandboxProviderRefusal("sandbox_provider_unavailable")).toBe(
    "This sandbox provider is unavailable.",
  );
  expect(sandboxProviderRefusal("invalid_request")).toBeNull();
});

it("chooses the default only on a form's first list, never one in use, and never switches a choice to another instance", () => {
  const lab = instance("sbp_lab", "Lab");
  const listed = [instance("e2b", "e2b", true), lab];
  expect(sandboxProviderChoice(undefined, listed)).toBe("e2b");
  expect(sandboxProviderChoice(undefined, [lab, instance("sbp_other")])).toBeNull();
  expect(sandboxProviderChoice(undefined, [])).toBeNull();
  expect(
    sandboxProviderChoice(undefined, [{ ...instance("sbp_box", "Box", true), inUse: true }, lab]),
  ).toBeNull();
  expect(
    sandboxProviderChoice("sbp_lab", [instance("e2b", "e2b", true), { ...lab, inUse: true }]),
  ).toBeNull();
  expect(
    sandboxProviderChoice("sbp_lab", [instance("e2b", "e2b", true), { ...lab, name: "Renamed" }]),
  ).toBe("sbp_lab");
  expect(sandboxProviderChoice("sbp_lab", [instance("e2b", "e2b", true)])).toBeNull();
  expect(sandboxProviderChoice(null, listed)).toBeNull();
});
