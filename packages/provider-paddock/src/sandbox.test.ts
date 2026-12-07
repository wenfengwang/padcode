import { describe, expect, it } from "@effect/vitest";

import { paddockEnvironment } from "./sandbox.ts";

describe("paddockEnvironment", () => {
  it("needs both an API key and a project", () => {
    expect(paddockEnvironment({})).toBeUndefined();
    expect(paddockEnvironment({ PADDOCK_API_KEY: "pdk_sk_1" })).toBeUndefined();
    expect(paddockEnvironment({ PADDOCK_PROJECT: "prj_1" })).toBeUndefined();
    expect(
      paddockEnvironment({ PADDOCK_API_KEY: "pdk_sk_1", PADDOCK_PROJECT: " " }),
    ).toBeUndefined();
  });

  it("reads the project from PADDOCK_PROJECT", () => {
    expect(paddockEnvironment({ PADDOCK_API_KEY: "pdk_sk_1", PADDOCK_PROJECT: " prj_1 " })).toEqual(
      {
        apiKey: "pdk_sk_1",
        baseUrl: "https://api.paddockai.dev/v1",
        project: "prj_1",
      },
    );
  });

  it("prefers the router's PADDOCK_PROJECT_ID", () => {
    expect(
      paddockEnvironment({
        PADDOCK_API_KEY: "pdk_sk_1",
        PADDOCK_BASE_URL: "http://127.0.0.1:8080/v1",
        PADDOCK_PROJECT_ID: "prj_router",
        PADDOCK_PROJECT: "prj_other",
      }),
    ).toEqual({
      apiKey: "pdk_sk_1",
      baseUrl: "http://127.0.0.1:8080/v1",
      project: "prj_router",
    });
  });
});
