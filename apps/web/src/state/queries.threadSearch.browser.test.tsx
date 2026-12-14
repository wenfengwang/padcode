import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import type { SessionSearchResult } from "@t3tools/client-runtime/padcode-thread-search";
import { useThreadSearch } from "./queries";

const RESULT: SessionSearchResult = {
  sessions: [
    {
      agentId: "agt_mine",
      sessionId: "ses_found",
      title: null,
      score: 1,
      latestAt: "2026-12-09T10:00:00.000000Z",
      hitCount: 1,
      hits: [
        {
          kind: "user",
          messageId: "msg_found",
          quality: 1,
          snippet: "the login redirect loops",
          ranges: [[10, 18]],
          at: "2026-12-09T10:00:00.000000Z",
        },
      ],
    },
  ],
  nextCursor: null,
};

function Search(props: { readonly titlesOnly?: boolean }) {
  const search = useThreadSearch([EnvironmentId.make("agt_mine")], "redirect", {
    titlesOnly: props.titlesOnly === true,
  });
  return (
    <span>
      {search.isPending
        ? "pending"
        : `${search.query}:${search.matches.map((match) => match.threadId).join(",")}`}
    </span>
  );
}

it("searches sessions on the Padcode API with the cookie and shows its matches", async () => {
  vi.stubEnv("VITE_PADCODE_API_URL", "http://api.test");
  const requests: Array<{ readonly url: string; readonly credentials: RequestCredentials }> = [];
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push({ url: String(input), credentials: init?.credentials ?? "omit" });
    return new Response(JSON.stringify(RESULT), {
      headers: { "content-type": "application/json" },
    });
  });
  await using screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <Search />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByText("redirect:ses_found")).toBeVisible();
  expect(requests).toEqual([
    { url: "http://api.test/search?q=redirect&limit=50", credentials: "include" },
  ]);
  vi.unstubAllEnvs();
});

it("asks nothing for a titles-only search", async () => {
  using network = vi.spyOn(globalThis, "fetch");
  await using screen = await render(
    <RegistryContext.Provider value={AtomRegistry.make()}>
      <Search titlesOnly />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByText(":")).toBeVisible();
  expect(network).not.toHaveBeenCalled();
});
