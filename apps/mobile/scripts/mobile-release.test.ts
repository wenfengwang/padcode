import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import eas from "../eas.json";
import { mobileRelease } from "./mobile-release.mts";

const io = vi.hoisted(() => ({ run: vi.fn(), exists: vi.fn(), external: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: io.run }));
vi.mock("node:fs", () => ({ existsSync: io.exists }));
vi.mock("./testflight-external.mts", () => ({ testFlightExternal: io.external }));

type Platform = "ios" | "android";
const head = "a".repeat(40);
const base = "b".repeat(40);
const projectId = "8f1b68f1-678b-47bc-b146-e997047653c2";
const runtime = { ios: "1".repeat(40), android: "2".repeat(40) };
const existing = {
  ios: "11111111-1111-4111-8111-111111111111",
  android: "22222222-2222-4222-8222-222222222222",
};
const fresh = {
  ios: "33333333-3333-4333-8333-333333333333",
  android: "44444444-4444-4444-8444-444444444444",
};
const profile = { ios: "testflight", android: "apk" } as const;
const tag = (platform: Platform) =>
  `padcode-mobile/${profile[platform]}/0.1.0/${runtime[platform]}`;
const marker = (platform: Platform, commit: string) => [
  `git push origin ${commit}:refs/tags/${tag(platform)}`,
  `git tag ${tag(platform)} ${commit}`,
];
const update = (platform: Platform) =>
  `eas update --channel production --environment production --platform ${platform} --message ${head} --non-interactive --json`;
const published = (platform: Platform) =>
  `${platform}: published OTA ${head} to production for runtime ${runtime[platform]}.`;
const iosBuild =
  "eas build -p ios --profile testflight --auto-submit --non-interactive --wait --json";
const apkBuild = "eas build -p android --profile apk --non-interactive --wait --json";
const env: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PATH: "/usr/bin",
  EXPO_TOKEN: "expo-token",
  EXPO_ASC_API_KEY_PATH: "key.p8",
  EXPO_ASC_KEY_ID: "key-id",
  EXPO_ASC_ISSUER_ID: "issuer",
};
const config = {
  version: "0.1.0",
  extra: { eas: { projectId } },
  ios: { bundleIdentifier: "dev.paddockai.padcode" },
  android: { package: "dev.paddockai.padcode" },
  updates: { enabled: true, url: `https://u.expo.dev/${projectId}` },
  runtimeVersion: { policy: "fingerprint" },
};
const profiles = structuredClone(eas.build);

function easBuild(platform: Platform, commit: string, overrides: object = {}) {
  return {
    id: existing[platform],
    app: { id: projectId },
    appIdentifier: "dev.paddockai.padcode",
    platform: platform.toUpperCase(),
    status: "FINISHED",
    buildProfile: profile[platform],
    distribution: platform === "ios" ? "STORE" : "INTERNAL",
    isForIosSimulator: false,
    gitCommitHash: commit,
    appVersion: "0.1.0",
    appBuildVersion: "7",
    fingerprint: { hash: runtime[platform] },
    runtime: { version: runtime[platform] },
    updateChannel: { name: "production" },
    artifacts: { buildUrl: "https://signed.invalid/artifact" },
    ...overrides,
  };
}

function setup() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const state = {
    local: new Map<string, string>(),
    remote: new Map<string, string>(),
    status: "",
    main: head,
    drift: false,
    config: config as object,
    workflow: "managed",
    autolinking: true,
    builds: [] as Array<ReturnType<typeof easBuild>>,
    view: {} as object,
    receipt: {} as object,
    fail: "",
  };
  const calls: Array<{ argv: string; env: NodeJS.ProcessEnv }> = [];
  io.exists.mockReturnValue(true);
  io.external.mockResolvedValue("External linked; auto-notify on; beta: WAITING_FOR_REVIEW.");
  io.run.mockImplementation(
    (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      const argv = [command, ...args].join(" ");
      calls.push({ argv, env: options.env });
      if (state.fail && argv.startsWith(state.fail)) {
        throw new Error("private output https://signed.invalid/log");
      }
      const [verb, first = "", second = "", third = ""] = args;
      switch (`${command} ${verb}`) {
        case "expo config":
          return JSON.stringify(state.config);
        case "expo-updates runtimeversion:resolve": {
          const platform = second as Platform;
          const reason = platform === "ios" ? "expoAutolinkingIos" : "expoAutolinkingAndroid";
          return JSON.stringify({
            runtimeVersion: runtime[platform],
            workflow: state.workflow,
            fingerprintSources: [
              { type: "contents", id: "expoConfig", reasons: ["expoConfig"] },
              ...(state.autolinking ? [{ type: "dir", reasons: [reason] }] : []),
            ],
          });
        }
        case "git tag":
          if (first === "--list") return state.local.has(second) ? second : "";
          state.local.set(first, second);
          return "";
        case "git rev-parse":
          return first === "HEAD" ? head : state.local.get(first.slice(10, -9));
        case "git status":
          return state.status;
        case "git ls-remote": {
          const remote = state.remote.get(third.slice(10));
          return [
            `${state.main}\trefs/heads/main`,
            ...(remote ? [`${remote}\t${third}`] : []),
          ].join("\n");
        }
        case "git merge-base":
          if (second !== base) throw new Error("not an ancestor");
          return "";
        case "git push":
          state.remote.set(second.slice(51), second.slice(0, 40));
          return "";
        case "eas build:list":
          return JSON.stringify(state.builds);
        case "eas build:view": {
          const build = state.builds.find((item) => item.id === first);
          return JSON.stringify(build && { ...build, ...state.view });
        }
        case "eas build": {
          const platform = second as Platform;
          const build = easBuild(platform, head, { id: fresh[platform] });
          state.builds.push(build);
          if (state.drift) state.status = "M apps/mobile/src/App.tsx";
          return JSON.stringify([build]);
        }
        case "eas update": {
          const platform = args[6] as Platform;
          if (state.drift) state.status = "M apps/mobile/src/App.tsx";
          return JSON.stringify([
            {
              platform,
              runtimeVersion: runtime[platform],
              branch: "production",
              message: head,
              ...state.receipt,
            },
          ]);
        }
      }
      throw new Error(`Unexpected ${argv}`);
    },
  );
  const recordBoth = (platform: Platform, commit = base) => {
    state.local.set(tag(platform), commit);
    state.remote.set(tag(platform), commit);
  };
  const argvs = () => calls.map((call) => call.argv);
  const writes = () =>
    argvs().filter((argv) =>
      /^(?:eas build -p|eas update|git push|git tag (?!--list))/u.test(argv),
    );
  const lines = () => log.mock.calls.flat();
  return {
    state,
    calls,
    argvs,
    writes,
    lines,
    recordBoth,
    run: (args: string[]) => mobileRelease(args, env),
  };
}

afterEach(() => {
  Object.assign(eas.build, structuredClone(profiles));
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("mobile release", () => {
  it("plans both platforms from local files only, without EAS or Apple credentials", async () => {
    const { state, calls, argvs, lines, recordBoth, run } = setup();
    recordBoth("ios");
    state.local.set(`mobile-android-build/0.1.0/${runtime.android}`, base);
    await expect(run([])).resolves.toMatch(/^Plan only: nothing was built, published or tagged/u);
    expect(lines()).toEqual([
      `ios testflight 0.1.0 runtime ${runtime.ios}: ota (${tag("ios")} exists)`,
      `android apk 0.1.0 runtime ${runtime.android}: build (no ${tag("android")})`,
    ]);
    expect(argvs()).toEqual([
      "expo config --json --type public",
      "expo-updates runtimeversion:resolve --platform ios",
      `git tag --list ${tag("ios")}`,
      `git rev-parse refs/tags/${tag("ios")}^{commit}`,
      "expo config --json --type public",
      "expo-updates runtimeversion:resolve --platform android",
      `git tag --list ${tag("android")}`,
    ]);
    expect(
      calls.flatMap((call) => Object.keys(call.env)).filter((name) => /^EXPO_ASC_/u.test(name)),
    ).toEqual([]);
    const [ios, , , , android] = calls;
    expect(ios!.env).toMatchObject({ ...eas.build.testflight.env, EXPO_NO_DOTENV: "1" });
    expect(android!.env).toMatchObject({ ...eas.build.apk.env, EXPO_NO_DOTENV: "1" });
    expect(ios!.env.EXPO_TOKEN).toBeUndefined();
    expect(android!.env.SOURCEMAP_FILE).toBeUndefined();
  });

  it("publishes one OTA per platform with its own profile env once EAS confirms the tagged build", async () => {
    const { state, calls, argvs, writes, lines, recordBoth, run } = setup();
    for (const platform of ["ios", "android"] as const) {
      recordBoth(platform);
      state.builds.push(easBuild(platform, base));
    }
    await expect(run(["--publish"])).resolves.toBe("Release finished.");
    expect(lines().slice(2)).toEqual([published("ios"), published("android")]);
    expect(writes()).toEqual([update("ios"), update("android")]);
    expect(argvs()).toContain(`git ls-remote origin refs/heads/main refs/tags/${tag("android")}`);
    expect(argvs()).toContain(
      `eas build:list --platform android --build-profile apk --channel production --app-identifier dev.paddockai.padcode --runtime-version ${runtime.android} --app-version 0.1.0 --git-commit-hash ${base} --status finished --json --non-interactive`,
    );
    const [ios, android] = calls.filter((call) => call.argv.startsWith("eas update"));
    expect(ios!.env).toMatchObject({ ...eas.build.testflight.env, EXPO_TOKEN: "expo-token" });
    expect(android!.env).toMatchObject({ ...eas.build.apk.env, EXPO_TOKEN: "expo-token" });
    expect(android!.env.SOURCEMAP_FILE).toBeUndefined();
    expect(calls.some((call) => "EXPO_ASC_KEY_ID" in call.env)).toBe(false);
  });

  it.each([
    { updateChannel: null },
    { gitCommitHash: head },
    { appVersion: "0.0.9" },
    { buildProfile: "production" },
    { distribution: "INTERNAL" },
    { isForIosSimulator: true },
    { runtime: { version: "f".repeat(40) } },
    { app: { id: "00000000-0000-4000-8000-000000000000" } },
  ])("does not publish an OTA unless EAS confirms the tagged base build: %j", async (overrides) => {
    const { state, writes, recordBoth, run } = setup();
    recordBoth("ios");
    state.builds.push(easBuild("ios", base, overrides));
    await expect(run(["--platform", "ios", "--publish"])).rejects.toThrow(
      /no finished production-channel build/u,
    );
    expect(writes()).toEqual([]);
  });

  it.each([{ runtimeVersion: "f".repeat(40) }, { branch: "main" }, { platform: "android" }])(
    "does not report an OTA whose receipt differs: %j",
    async (receipt) => {
      const { state, lines, recordBoth, run } = setup();
      recordBoth("ios");
      state.builds.push(easBuild("ios", base));
      state.receipt = receipt;
      await expect(run(["--platform", "ios", "--publish"])).rejects.toThrow(
        /eas update did not confirm/u,
      );
      expect(lines()).not.toContain(published("ios"));
    },
  );

  it("builds the APK without submitting it and tags it only after EAS verifies the record", async () => {
    const { argvs, writes, lines, run } = setup();
    await expect(run(["--platform", "android", "--publish"])).resolves.toBe("Release finished.");
    expect(writes()).toEqual([apkBuild, ...marker("android", head)]);
    expect(argvs()).toContain(`eas build:view ${fresh.android} --json`);
    expect(lines()).toContain(
      `android: EAS build ${fresh.android} verified. Recorded ${tag("android")}.`,
    );
    expect(io.external).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], tagged: false },
    { args: ["--ios-review"], tagged: true },
  ])(
    "sends a new iOS build to external TestFlight before recording it: %j",
    async ({ args, tagged }) => {
      const { state, calls, writes, recordBoth, run } = setup();
      if (tagged) recordBoth("ios");
      await expect(
        run(["--platform", "ios", ...args, "--what-to-test", "notes.txt", "--publish"]),
      ).resolves.toBe("Release finished.");
      expect(writes()).toEqual([iosBuild, ...(tagged ? [] : marker("ios", head))]);
      expect(state.remote.get(tag("ios"))).toBe(tagged ? base : head);
      expect(io.external).toHaveBeenCalledWith(
        ["--version", "0.1.0", "--build", "7", "--what-to-test", "notes.txt"],
        env,
      );
      const order = io.run.mock.invocationCallOrder;
      const viewed = order[calls.findIndex((call) => call.argv.startsWith("eas build:view"))]!;
      const pushed = order[calls.findIndex((call) => call.argv.startsWith("git push"))];
      expect(io.external.mock.invocationCallOrder[0]).toBeGreaterThan(viewed);
      if (pushed) expect(io.external.mock.invocationCallOrder[0]).toBeLessThan(pushed);
      const build = calls.find((call) => call.argv === iosBuild)!;
      expect(Object.keys(build.env).filter((name) => /^EXPO_ASC_/u.test(name))).toEqual([]);
      expect(build.env.EXPO_TOKEN).toBe("expo-token");
    },
  );

  it("writes no marker when external TestFlight stops, and says how to resume", async () => {
    const { writes, lines, run } = setup();
    io.external.mockRejectedValueOnce(new Error("Timed out waiting for Apple."));
    await expect(
      run(["--platform", "ios", "--what-to-test", "notes.txt", "--publish"]),
    ).rejects.toThrow(/Timed out/u);
    expect(writes()).toEqual([iosBuild]);
    expect(lines().join("\n")).toContain(
      `testflight:external --version 0.1.0 --build 7, then record the build with --build-id ${fresh.ios}`,
    );
  });

  it.each([
    { id: existing.android },
    { updateChannel: null },
    { status: "CANCELED" },
    { gitCommitHash: base },
    { appVersion: "0.2.0" },
    { fingerprint: { hash: "f".repeat(40) } },
    { runtime: { version: "f".repeat(40) } },
    { appIdentifier: "dev.paddockai.padcode.preview" },
  ])("writes no marker for a build EAS does not confirm: %j", async (view) => {
    const { state, writes, run } = setup();
    state.view = view;
    const outcome = await run(["--platform", "android", "--publish"]).then(
      String,
      (error: Error) => error.message,
    );
    expect(outcome).toMatch(/No marker written\.$/u);
    expect(outcome).not.toContain("signed.invalid");
    expect(writes()).toEqual([apkBuild]);
  });

  it.each(["eas build -p", "eas build:view"])(
    "writes no marker and skips TestFlight when %s fails or is cancelled",
    async (command) => {
      const { state, writes, run } = setup();
      state.fail = command;
      const outcome = await run([
        "--platform",
        "ios",
        "--what-to-test",
        "notes.txt",
        "--publish",
      ]).then(String, (error: Error) => error.message);
      expect(outcome).toMatch(/--build-id|No marker written/u);
      expect(outcome).not.toContain("signed.invalid");
      expect(writes()).toEqual([iosBuild]);
      expect(io.external).not.toHaveBeenCalled();
    },
  );

  const checkout = /clean checkout of the current origin main/u;
  const tags = /origin and this checkout disagree/u;
  const fingerprint = /hashes no Expo native modules/u;
  const resolved = /resolved apk config is not dev\.paddockai\.padcode/u;
  const misconfigured = /Check build\.apk in eas\.json/u;
  it.each([
    { refusal: checkout, state: { status: "M apps/mobile/app.config.ts" } },
    { refusal: checkout, state: { main: base } },
    { refusal: tags, state: { local: new Map() } },
    { refusal: tags, state: { remote: new Map() } },
    { refusal: tags, state: { remote: new Map([[tag("android"), head]]) } },
    { refusal: fingerprint, state: { autolinking: false } },
    { refusal: fingerprint, state: { workflow: "generic" } },
    { refusal: resolved, state: { config: { ...config, updates: { enabled: false } } } },
    { refusal: resolved, state: { config: { ...config, extra: { eas: { projectId: "other" } } } } },
    { refusal: resolved, state: { config: { ...config, android: { package: "com.other" } } } },
    {
      refusal: resolved,
      state: { config: { ...config, runtimeVersion: { policy: "appVersion" } } },
    },
    { refusal: misconfigured, apk: { channel: "preview" } },
    {
      refusal: misconfigured,
      apk: { env: { ...eas.build.apk.env, T3CODE_MOBILE_UPDATES_ENABLED: "0" } },
    },
    {
      refusal: misconfigured,
      apk: {
        env: { ...eas.build.apk.env, EXPO_PUBLIC_PADCODE_API_URL: "https://api.ade.paddockai.dev" },
      },
    },
  ])(
    "publishes nothing from an unverified checkout, tag, fingerprint or config: %j",
    async (change) => {
      const { state, argvs, recordBoth, run } = setup();
      recordBoth("android");
      state.builds.push(easBuild("android", base));
      Object.assign(state, change.state);
      Object.assign(eas.build.apk, change.apk);
      await expect(run(["--platform", "android", "--publish"])).rejects.toThrow(change.refusal);
      expect(argvs().filter((argv) => argv.startsWith("eas "))).toEqual([]);
    },
  );

  it("stops before the next platform when the checkout changes during a release", async () => {
    const { state, writes, lines, recordBoth, run } = setup();
    for (const platform of ["ios", "android"] as const) {
      recordBoth(platform);
      state.builds.push(easBuild(platform, base));
    }
    state.drift = true;
    await expect(run(["--publish"])).rejects.toThrow(checkout);
    expect(writes()).toEqual([update("ios")]);
    expect(lines()).toContain(published("ios"));
  });

  it("asks for What to Test and Apple settings before an iOS build starts", async () => {
    const { argvs, run } = setup();
    await expect(run(["--platform", "ios", "--publish"])).rejects.toThrow(
      /--what-to-test <file>.*--build-id <id>/u,
    );
    io.exists.mockReturnValue(false);
    await expect(
      run(["--platform", "ios", "--what-to-test", "missing.txt", "--publish"]),
    ).rejects.toThrow(/--what-to-test/u);
    io.exists.mockReturnValue(true);
    await expect(
      mobileRelease(["--platform", "ios", "--what-to-test", "notes.txt", "--publish"], {
        NODE_ENV: "test",
        EXPO_TOKEN: "expo-token",
      }),
    ).rejects.toThrow(/EXPO_ASC_/u);
    expect(argvs().filter((argv) => !/^(?:expo|expo-updates|git tag --list) /u.test(argv))).toEqual(
      [],
    );
  });

  it("restores a marker from an exact build id only after EAS verifies it", async () => {
    const { state, argvs, writes, lines, run } = setup();
    state.builds.push(easBuild("ios", base));
    await expect(run(["--platform", "ios", "--build-id", existing.ios])).resolves.toMatch(
      /^Plan only/u,
    );
    expect(writes()).toEqual([]);
    await expect(run(["--platform", "ios", "--build-id", existing.ios, "--publish"])).resolves.toBe(
      "Release finished.",
    );
    expect(argvs()).toContain(`git merge-base --is-ancestor ${base} ${head}`);
    expect(writes()).toEqual(marker("ios", base));
    expect(lines()).toContain(`ios: EAS build ${existing.ios} verified. Recorded ${tag("ios")}.`);
    expect(io.external).not.toHaveBeenCalled();
  });

  it("will not restore a marker for an OTA-disabled build with the same fingerprint", async () => {
    const { state, writes, run } = setup();
    state.builds.push(easBuild("android", base, { updateChannel: null }));
    await expect(
      run(["--platform", "android", "--build-id", existing.android, "--publish"]),
    ).rejects.toThrow(/\(updateChannel\.name\)\. No marker written\.$/u);
    expect(writes()).toEqual([]);
  });

  it.each([
    "--platform web",
    "--platform android --ios-review",
    "--platform android --what-to-test notes.txt",
    `--build-id ${existing.ios}`,
    "--platform ios --build-id latest",
    "--publish --publish",
    "--dry-run",
    "ios",
  ])('rejects "%s" before running anything', async (args) => {
    const { run } = setup();
    await expect(run(args.split(" "))).rejects.toThrow(/^Use \[--platform/u);
    expect(io.run).not.toHaveBeenCalled();
  });
});
