import { PaddockClient } from "@paddockai/client";
import {
  AgentFileReadMismatchError,
  readAgentFileChunks,
} from "@t3tools/client-runtime/agent-files";
import { expect, it } from "vite-plus/test";

import { loadReactNativeResponse } from "./reactNativeBlob.test-support";

it("stops reading an attachment when React Native's Response hands back other bytes", async () => {
  const native = loadReactNativeResponse();
  const size = 187_115;
  const ranges: Array<string | null> = [];
  const client = new PaddockClient({
    baseUrl: "https://api.paddock.test",
    token: async () => ({
      token: "pdk_at_test",
      id: "tok_1",
      projectId: "prj_1",
      agents: [],
      session: null,
      grants: ["sessions:send"],
      author: { kind: "user", id: "usr_1", name: null },
      expiresAt: "2999-01-01T00:00:00.000Z",
    }),
    fetch: async (_url, init) => {
      const range = new Headers(init?.headers).get("Range");
      ranges.push(range);
      const start = Number(/^bytes=(\d+)-/.exec(range ?? "")?.[1] ?? 0);
      const streamed = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(size - start));
          controller.close();
        },
      });
      return {
        ok: true,
        status: 206,
        statusText: "Partial Content",
        headers: new native.Headers({ "Content-Range": `bytes ${start}-${size - 1}/${size}` }),
        body: streamed,
      } as unknown as Response;
    },
  });
  using _globals = native.asGlobals();

  await expect(
    readAgentFileChunks(
      (range) => client.session("ses_1").readAttachment("msg_1", "IMG_6118.png", { range }),
      { maxBytes: 64 * 1024 * 1024 },
    ),
  ).rejects.toEqual(new AgentFileReadMismatchError({ start: 0, expected: size, received: 23 }));
  expect(ranges).toEqual(["bytes=0-4194303"]);
});
