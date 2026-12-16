import type { PaddockClient } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createGuestResourceUrls } from "./paddockResourceUrls";

const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>',
);

const served = ({ range }: { range: { start: number; end: number } }) => {
  const data = SVG.slice(range.start, range.end + 1);
  return {
    data,
    size: SVG.length,
    range: { start: range.start, end: range.start + data.length - 1 },
  };
};

const client = {
  agent: () => ({ files: { read: async (_path: string, request: never) => served(request) } }),
  session: () => ({
    readAttachment: async (_messageId: string, _name: string, request: never) => served(request),
  }),
} as unknown as PaddockClient;

it("serves SVG and HTML as opaque data: URLs and only inert types as Blob URLs", async () => {
  const resources = createGuestResourceUrls(client);
  const environmentId = EnvironmentId.make("agt_svg");
  const file = await resources.open(environmentId, {
    _tag: "draft-workspace-file",
    cwd: "/w",
    path: "logo.svg",
  });
  const attachment = await resources.open(environmentId, {
    _tag: "attachment",
    attachmentId: "itm-1-0",
    threadId: ThreadId.make("ses_1~thr_1"),
    fileName: "chart.svg",
    mimeType: "image/svg+xml",
  });
  const page = await resources.open(environmentId, {
    _tag: "draft-workspace-file",
    cwd: "/w",
    path: "page.html",
  });
  const other = await resources.open(environmentId, {
    _tag: "draft-workspace-file",
    cwd: "/w",
    path: "shot.png",
  });
  for (const lease of [file, attachment]) {
    expect(lease.url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(atob(lease.url.slice(lease.url.indexOf(",") + 1))).toContain("<svg");
  }
  expect(page.url.startsWith("data:text/html;base64,")).toBe(true);
  expect(page.url.startsWith("blob:")).toBe(false);
  expect(other.url.startsWith("blob:")).toBe(true);
  for (const lease of [file, attachment, page, other]) lease.release();
});
