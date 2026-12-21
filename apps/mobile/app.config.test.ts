import { afterEach, expect, it, vi } from "vite-plus/test";

import eas from "./eas.json";

// Keep config parsing independent of local env files and build credentials.
const repoEnv = vi.hoisted(() => ({ current: {} as Record<string, string | undefined> }));
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT, ...repoEnv.current }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  repoEnv.current = {};
});

async function loadConfig(variant: string | undefined, env: Record<string, string> = {}) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  repoEnv.current = env;
  return (await import("./app.config.ts")).default;
}

function pluginNames(config: Awaited<ReturnType<typeof loadConfig>>) {
  return (config.plugins ?? []).map((plugin) => (Array.isArray(plugin) ? plugin[0] : plugin));
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "Padcode", "padcode", "dev.paddockai.padcode"],
  ["development", "Padcode Dev", "padcode-dev", "dev.paddockai.padcode.dev"],
  ["preview", "Padcode Preview", "padcode-preview", "dev.paddockai.padcode.preview"],
  ["production", "Padcode", "padcode", "dev.paddockai.padcode"],
])("uses Padcode identifiers for APP_VARIANT=%j", async (value, name, scheme, identifier) => {
  const config = await loadConfig(value);
  expect(config.name).toBe(name);
  expect(config.slug).toBe("padcode");
  expect(config.scheme).toBe(scheme);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.ios?.appleTeamId).toBe("2YGR4M5Z3N");
  expect(config.android?.package).toBe(identifier);

  const pluginOptions = (name: string) =>
    (config.plugins ?? []).find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === name,
    )?.[1];
  expect(pluginOptions("expo-widgets")).toMatchObject({
    bundleIdentifier: `${identifier}.widgets`,
    groupIdentifier: `group.${identifier}`,
  });
  expect(pluginOptions("expo-sharing")).toMatchObject({
    ios: { extensionBundleIdentifier: `${identifier}.sharing`, appGroupId: `group.${identifier}` },
  });
});

it("carries no T3 project, team, domain or store identifiers", async () => {
  const config = await loadConfig("production");
  const serialized = JSON.stringify(config);
  for (const t3Value of [
    "t3tools",
    "t3code",
    "t3-code",
    "t3.codes",
    "T3 Code",
    "ARK85ZXQ4Z",
    "pingdotgg",
    "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
  ]) {
    expect(serialized).not.toContain(t3Value);
  }
  expect(config.owner).toBe("wellswangs-team");
  expect(config.extra?.eas?.projectId).toBe("8f1b68f1-678b-47bc-b146-e997047653c2");
});

it("leaves OTA updates off unless a build turns them on", async () => {
  expect((await loadConfig("production")).updates).toEqual({ enabled: false });
  expect(
    (await loadConfig("production", { T3CODE_MOBILE_UPDATES_ENABLED: "1" })).updates,
  ).toMatchObject({
    enabled: true,
    url: "https://u.expo.dev/8f1b68f1-678b-47bc-b146-e997047653c2",
  });

  const projectId = "00000000-0000-4000-8000-000000000000";
  const config = await loadConfig("production", {
    PADCODE_EAS_PROJECT_ID: projectId,
    PADCODE_EAS_OWNER: "owner",
    T3CODE_MOBILE_UPDATES_ENABLED: "1",
  });
  expect(config.owner).toBe("owner");
  expect(config.extra?.eas?.projectId).toBe(projectId);
  expect(config.updates).toMatchObject({ url: `https://u.expo.dev/${projectId}` });

  const enabled = Object.entries(eas.build).filter(
    ([, profile]) => "env" in profile && "T3CODE_MOBILE_UPDATES_ENABLED" in profile.env,
  );
  expect(enabled.map(([name]) => name)).toEqual(["testflight", "apk"]);
});

it.each(["testflight", "apk"] as const)(
  "the %s build takes OTA updates from our EAS project's production channel",
  async (profile) => {
    const { channel, env } = eas.build[profile];
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const config = await loadConfig(env.APP_VARIANT, env);
    expect(channel).toBe("production");
    expect(config.updates).toEqual({
      enabled: true,
      url: "https://u.expo.dev/8f1b68f1-678b-47bc-b146-e997047653c2",
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
    });
    expect(config.runtimeVersion).toEqual({ policy: "fingerprint" });
  },
);

it("keeps the push entitlement expo-notifications signs, with or without a relay", async () => {
  const config = await loadConfig("production");
  expect(pluginNames(config)).toContain("expo-notifications");
  expect(pluginNames(config).some((name) => String(name).includes("PushEntitlement"))).toBe(false);
});

it("signs no Sign in with Apple entitlement without a relay and Clerk", async () => {
  const config = await loadConfig("production");
  expect(
    (config.plugins ?? []).find((plugin) => Array.isArray(plugin) && plugin[0] === "@clerk/expo"),
  ).toEqual(["@clerk/expo", expect.objectContaining({ appleSignIn: false })]);

  const relay = await loadConfig("production", {
    T3CODE_RELAY_URL: "https://relay.example.com",
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_example",
  });
  expect(
    (relay.plugins ?? []).find((plugin) => Array.isArray(plugin) && plugin[0] === "@clerk/expo"),
  ).toEqual(["@clerk/expo", expect.objectContaining({ appleSignIn: true })]);
});

it("associates only the Padcode hosts, for the Paddock sign-in's https callback", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.associatedDomains).toEqual([
    "webcredentials:api.code.paddockai.dev",
    "webcredentials:api.ade.paddockai.dev",
  ]);
  expect(config.android?.intentFilters).toEqual([
    {
      action: "VIEW",
      autoVerify: true,
      data: [
        { scheme: "https", host: "api.code.paddockai.dev", path: "/auth/app/callback" },
        { scheme: "https", host: "api.code.paddockai.dev", path: "/github/connect/app-callback" },
        { scheme: "https", host: "api.ade.paddockai.dev", path: "/auth/app/callback" },
        { scheme: "https", host: "api.ade.paddockai.dev", path: "/github/connect/app-callback" },
      ],
      category: ["BROWSABLE", "DEFAULT"],
    },
  ]);

  const personal = await loadConfig("development", {
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "com.example.padcode",
  });
  expect(personal.ios?.associatedDomains).toEqual([]);
});
