import { describe, expect, it } from "vite-plus/test";

import {
  sourceIdFromUrl,
  type UsageLimitSourceConfig,
  type UsageLimitSources,
} from "./AddUsageLimitSourceDialog.logic";

describe("adding usage limit sources", () => {
  it.each([
    ["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"],
    ["localhost:8318", "localhost:9318"],
  ])("gives %s and %s their own IDs", (firstUrl, secondUrl) => {
    const sources: Record<string, UsageLimitSourceConfig> = {};
    const urls = [firstUrl, secondUrl, `${secondUrl}/extra`];
    for (const url of urls) {
      const id = sourceIdFromUrl(url, sources);
      expect(id in sources).toBe(false);
      sources[id] = { kind: "cliproxy", url, managementKey: "", enabled: true };
    }
    expect(Object.values(sources).map((source) => source.url)).toEqual(urls);
  });

  it("reuses the ID of a saved hub with the same URL", () => {
    const url = "http://proxy.test:8318/hub-a";
    const id = sourceIdFromUrl(url, {});
    const sources: UsageLimitSources = {
      [id]: { kind: "cliproxy", url, managementKey: "old-key", enabled: true },
    };
    expect(sourceIdFromUrl(url, sources)).toBe(id);
  });
});
