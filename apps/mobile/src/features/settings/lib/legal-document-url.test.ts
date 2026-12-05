import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { isLegalDocumentUrl, LEGAL_URL } from "./legal-document-url";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isLegalDocumentUrl", () => {
  it("has no Legal page when the build names no legal site", () => {
    expect(LEGAL_URL).toBeNull();
  });

  it.each(["https://example.com/legal", "javascript:alert(1)"])(
    "rejects a URL outside the legal-document allowlist: %s",
    (url) => {
      expect(isLegalDocumentUrl(url)).toBe(false);
    },
  );

  it("allows only the configured site's legal pages", async () => {
    vi.stubEnv("EXPO_PUBLIC_MARKETING_SITE_URL", "https://padcode.example/");
    vi.resetModules();
    const configured = await import("./legal-document-url");
    expect(configured.LEGAL_URL).toBe("https://padcode.example/legal");
    expect(configured.isLegalDocumentUrl("https://padcode.example/privacy-policy")).toBe(true);
    expect(configured.isLegalDocumentUrl("https://padcode.example/other")).toBe(false);
  });
});
