import { expect, it, vi } from "vite-plus/test";

import { EnvironmentId } from "@t3tools/contracts";
import { fakeTimers } from "../test/render";
import { fetchFollowUpAttachment, fetchPaddockToken, resolveAuthGateState } from "./padcodeApi";
import { activatePadcodeAccount } from "./state/padcodeAuth";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { agentDirectoryAtom, refreshAgentDirectory } from "./state/agents";
import { sandboxActivity } from "./state/sandboxActivity";

it("reads a queued attachment as a file of the type the server stored for it", async () => {
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  using _env = { [Symbol.dispose]: () => vi.unstubAllEnvs() };
  using network = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(new Uint8Array([1, 2]), {
      headers: { "content-type": "application/octet-stream" },
    }),
  );

  const file = await fetchFollowUpAttachment("ses_1", "msg_1", { index: 0, name: "data.png" });

  expect(network.mock.lastCall?.[0]).toBe(
    "https://api.padcode.test/queue/ses_1/messages/msg_1/attachments/0",
  );
  expect(file.name).toBe("data.png");
  expect(file.type).toBe("application/octet-stream");
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
});

it("does not read agents for an unconfirmed or refused account, even from a sandbox status watcher", async () => {
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  using cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllEnvs());
  using network = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({}, { status: 401 }));
  cleanup.defer(sandboxActivity.watchStatus(EnvironmentId.make("agt_restored")));
  cleanup.defer(appAtomRegistry.mount(agentDirectoryAtom));
  const auth = await resolveAuthGateState();
  expect(auth.status).toBe("requires-auth");
  activatePadcodeAccount(auth);
  refreshAgentDirectory(appAtomRegistry);
  await Promise.resolve();
  expect(network.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(["/me"]);
});

it("gives up reading the account and a token when the API never answers", async () => {
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  using cleanup = new DisposableStack();
  cleanup.defer(() => vi.unstubAllEnvs());
  using _timers = fakeTimers();
  using network = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() => new Promise<Response>(() => {}));
  const token = fetchPaddockToken({ agentIds: ["agt_one"] }).catch((error: unknown) => error);
  const account = resolveAuthGateState();
  await vi.advanceTimersByTimeAsync(44_999);
  expect(await token).toMatchObject({ status: 0, code: "network_error" });
  expect(await account).toMatchObject({ status: "requires-auth" });
  expect(network.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
});
