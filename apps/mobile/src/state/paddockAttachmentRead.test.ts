import {
  AgentFileReadMismatchError,
  readAgentFileChunks,
} from "@t3tools/client-runtime/agent-files";
import { expect, it } from "vite-plus/test";

import { expoFetchPaddockClient, loadReactNativeResponse } from "./reactNativeBlob.test-support";

it("stops reading an attachment when React Native's Response hands back other bytes", async () => {
  const native = loadReactNativeResponse();
  const size = 187_115;
  const { client, ranges } = expoFetchPaddockClient(native.Headers, new Uint8Array(size));
  using _globals = native.asGlobals();

  await expect(
    readAgentFileChunks(
      (range) => client.session("ses_1").readAttachment("msg_1", "IMG_6118.png", { range }),
      { maxBytes: 64 * 1024 * 1024 },
    ),
  ).rejects.toEqual(new AgentFileReadMismatchError({ start: 0, expected: size, received: 23 }));
  expect(ranges).toEqual(["bytes=0-4194303"]);
});
