import { readAgentFileChunks } from "@t3tools/client-runtime/agent-files";
import { expect, it } from "vite-plus/test";

import { expoFetchPaddockClient, loadReactNativeResponse } from "./reactNativeBlob.test-support";

it("reads an attachment whole through expo/fetch on React Native", async () => {
  const native = loadReactNativeResponse();
  const size = 187_115;
  const file = Uint8Array.from({ length: size }, (_, index) => index % 251);
  const { client, ranges } = expoFetchPaddockClient(native.Headers, file);
  using _globals = native.asGlobals();

  const chunks = await readAgentFileChunks(
    (range) => client.session("ses_1").readAttachment("msg_1", "IMG_6118.png", { range }),
    { maxBytes: 64 * 1024 * 1024 },
  );
  expect(chunks).toEqual([file]);
  expect(ranges).toEqual(["bytes=0-4194303"]);
});
