import { afterEach, expect, it, vi } from "vite-plus/test";

import { fetchFollowUpAttachment } from "./padcodeApi";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reads a queued attachment as a file of the type the server stored for it", async () => {
  vi.stubEnv("VITE_PADCODE_API_URL", "https://api.padcode.test");
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(new Uint8Array([1, 2]), {
      headers: { "content-type": "application/octet-stream" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);

  const file = await fetchFollowUpAttachment("ses_1", "msg_1", { index: 0, name: "data.png" });

  expect(fetchMock.mock.lastCall?.[0]).toBe(
    "https://api.padcode.test/queue/ses_1/messages/msg_1/attachments/0",
  );
  expect(file.name).toBe("data.png");
  expect(file.type).toBe("application/octet-stream");
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
});
