import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { AdvertisedEndpoint } from "@t3tools/contracts";

import { resolveAdvertisedEndpointPairingUrl } from "./ConnectionsSettings.logic";
import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  it("uses hosted pairing URLs for HTTPS endpoints", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://preview.t3.codes/pair?host=https%3A%2F%2Fhost.tailnet.example.ts.net%3A3773#token=PAIRCODE",
    );
  });

  it("falls back to the backend's own pairing URL when no hosted app is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "");
    const endpoint: AdvertisedEndpoint = {
      id: "tailnet",
      label: "Tailnet",
      provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: false },
      httpBaseUrl: "https://host.tailnet.example.ts.net:3773",
      wsBaseUrl: "wss://host.tailnet.example.ts.net:3773",
      reachability: "private-network",
      compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
      source: "server",
      status: "available",
    };

    expect(resolveHostedPairingUrl(endpoint.httpBaseUrl, "PAIRCODE")).toBeNull();
    expect(resolveAdvertisedEndpointPairingUrl(endpoint, "PAIRCODE")).toBe(
      "https://host.tailnet.example.ts.net:3773/pair#token=PAIRCODE",
    );
  });
});
