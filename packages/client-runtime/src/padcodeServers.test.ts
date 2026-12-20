import { expect, it } from "vite-plus/test";

import { createPadcodeServers, readServerInvite } from "./padcodeServers.ts";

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
