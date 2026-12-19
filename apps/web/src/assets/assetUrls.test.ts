import { expect, it } from "vite-plus/test";

import { withAssetUrlRevision } from "./assetUrls";

it.each([
  ["data:text/html,hello", "data:text/html,hello"],
  ["blob:https://example.org/id", "blob:https://example.org/id"],
  ["/assets/image.png", "/assets/image.png?workspace-revision=edit%3A2"],
  ["/assets/image.png?v=1", "/assets/image.png?v=1&workspace-revision=edit%3A2"],
])("applies the workspace revision to %s only for server URLs", (url, expected) => {
  expect(withAssetUrlRevision(url, "workspace-revision", "edit:2")).toBe(expected);
});
