#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import eas from "../eas.json" with { type: "json" };
import { check, isTestFlightError, TestFlightError } from "./testflight-beta.mts";
import { testFlightExternal } from "./testflight-external.mts";

const projectId = "8f1b68f1-678b-47bc-b146-e997047653c2";
const appIdentifier = "dev.paddockai.padcode";
const targets = {
  ios: { profile: "testflight", distribution: "STORE" },
  android: { profile: "apk", distribution: "INTERNAL" },
} as const;
type Platform = keyof typeof targets;
type Step = ReturnType<typeof plan>;
const sha = /^[0-9a-f]{40}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const appDir = NodeURL.fileURLToPath(new URL("..", import.meta.url));
const usage =
  "Use [--platform all|ios|android] [--ios-review] [--what-to-test <file>] [--build-id <id>] [--publish].";

function options(args: string[]) {
  try {
    const { values, tokens } = NodeUtil.parseArgs({
      args,
      tokens: true,
      options: {
        platform: { type: "string" },
        publish: { type: "boolean" },
        "ios-review": { type: "boolean" },
        "what-to-test": { type: "string" },
        "build-id": { type: "string" },
      },
    });
    const { platform = "all", publish = false, "ios-review": review = false } = values;
    const { "what-to-test": notes, "build-id": buildId } = values;
    check(
      tokens.length === Object.keys(values).length &&
        (platform === "all" || platform === "ios" || platform === "android") &&
        (platform !== "android" || (!review && notes === undefined)) &&
        (buildId === undefined ||
          (platform !== "all" && !review && notes === undefined && uuid.test(buildId))),
      usage,
    );
    const platforms: Platform[] = platform === "all" ? ["ios", "android"] : [platform];
    return { platforms, publish, review, notes, buildId };
  } catch {
    throw new TestFlightError({ message: usage });
  }
}

function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  failure: string,
  minutes = 10,
) {
  try {
    return NodeChildProcess.execFileSync(command, args, {
      cwd: appDir,
      env,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: minutes * 60_000,
    }).trim();
  } catch {
    throw new TestFlightError({ message: failure });
  }
}

function json(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  failure: string,
  minutes?: number,
): unknown {
  const output = run(command, args, env, failure, minutes);
  try {
    return JSON.parse(output);
  } catch {
    throw new TestFlightError({ message: failure });
  }
}

function read(value: unknown, path: string) {
  return path
    .split(".")
    .reduce<unknown>(
      (item, key) => (item && typeof item === "object" ? Reflect.get(item, key) : undefined),
      value,
    );
}

function plan(
  platform: Platform,
  base: NodeJS.ProcessEnv,
  review: boolean,
  buildId: string | undefined,
) {
  const { profile, distribution } = targets[platform];
  const build: {
    channel?: unknown;
    environment?: unknown;
    distribution?: unknown;
    extends?: unknown;
    env?: Record<string, string>;
  } = eas.build[profile];
  const env = build.env ?? {};
  check(
    build.channel === "production" &&
      build.environment === "production" &&
      build.distribution === distribution.toLowerCase() &&
      build.extends === undefined &&
      env.APP_VARIANT === "production" &&
      env.T3CODE_MOBILE_UPDATES_ENABLED === "1" &&
      env.EXPO_PUBLIC_PADCODE_API_URL === "https://api.code.paddockai.dev" &&
      env.EXPO_PUBLIC_PADCODE_WEB_URL === "https://code.paddockai.dev",
    `Check build.${profile} in eas.json: OTA releases need its production channel, environment and domains with T3CODE_MOBILE_UPDATES_ENABLED=1.`,
  );
  const offline = {
    ...base,
    ...env,
    EXPO_TOKEN: undefined,
    EXPO_NO_DOTENV: "1",
    EXPO_OFFLINE: "1",
    EXPO_NO_TELEMETRY: "1",
  };
  const unresolved = `${platform}: could not resolve the ${profile} app version and runtime.`;
  const config = json("expo", ["config", "--json", "--type", "public"], offline, unresolved);
  const version = read(config, "version");
  check(
    read(config, "extra.eas.projectId") === projectId &&
      read(config, platform === "ios" ? "ios.bundleIdentifier" : "android.package") ===
        appIdentifier &&
      read(config, "updates.enabled") === true &&
      read(config, "updates.url") === `https://u.expo.dev/${projectId}` &&
      read(config, "runtimeVersion.policy") === "fingerprint",
    `${platform}: the resolved ${profile} config is not ${appIdentifier} with fingerprint OTA updates from EAS project ${projectId}.`,
  );
  const resolved = json(
    "expo-updates",
    ["runtimeversion:resolve", "--platform", platform],
    offline,
    unresolved,
  );
  const runtime = read(resolved, "runtimeVersion");
  const sources = read(resolved, "fingerprintSources");
  const autolinking = platform === "ios" ? "expoAutolinkingIos" : "expoAutolinkingAndroid";
  check(typeof version === "string" && /^\d+\.\d+(?:\.\d+)?$/u.test(version), unresolved);
  check(
    typeof runtime === "string" &&
      sha.test(runtime) &&
      read(resolved, "workflow") === "managed" &&
      Array.isArray(sources) &&
      sources.some((source) => {
        const reasons = read(source, "reasons");
        return Array.isArray(reasons) && reasons.includes(autolinking);
      }),
    `${platform}: the fingerprint hashes no Expo native modules, so it cannot prove an OTA is compatible.`,
  );
  const tag = `padcode-mobile/${profile}/${version}/${runtime}`;
  const recorded = run("git", ["tag", "--list", tag], base, "Could not read git tags.") === tag;
  const commit = recorded
    ? run("git", ["rev-parse", `refs/tags/${tag}^{commit}`], base, `Could not read ${tag}.`)
    : undefined;
  check(!buildId || !recorded, `${platform}: ${tag} already exists.`);
  const [action, why] = buildId
    ? (["record", `EAS build ${buildId}`] as const)
    : review && platform === "ios"
      ? (["build", "--ios-review"] as const)
      : recorded
        ? (["ota", `${tag} exists`] as const)
        : (["build", `no ${tag}`] as const);
  console.log(`${platform} ${profile} ${version} runtime ${runtime}: ${action} (${why})`);
  return { platform, profile, version, runtime, tag, recorded, commit, action, env };
}

function mismatches(build: unknown, step: Step, commit: string, id?: string) {
  const expected = {
    ...(id === undefined ? {} : { id }),
    "app.id": projectId,
    appIdentifier,
    platform: step.platform.toUpperCase(),
    status: "FINISHED",
    buildProfile: step.profile,
    distribution: targets[step.platform].distribution,
    isForIosSimulator: false,
    gitCommitHash: commit,
    appVersion: step.version,
    "fingerprint.hash": step.runtime,
    "runtime.version": step.runtime,
    "updateChannel.name": "production",
  };
  return Object.entries(expected)
    .filter(([path, value]) => read(build, path) !== value)
    .map(([path]) => path);
}

function build({ platform, profile }: Step, base: NodeJS.ProcessEnv) {
  const failure = `${platform}: the EAS ${profile} build did not finish. Check EAS, then record a verified build with --build-id.`;
  console.log(`${platform}: building ${profile} on EAS.`);
  const builds = json(
    "eas",
    [
      "build",
      "-p",
      platform,
      "--profile",
      profile,
      ...(platform === "ios" ? ["--auto-submit"] : []),
      "--non-interactive",
      "--wait",
      "--json",
    ],
    base,
    failure,
    120,
  );
  const id = Array.isArray(builds) && builds.length === 1 ? read(builds[0], "id") : undefined;
  check(typeof id === "string" && uuid.test(id), failure);
  return id;
}

function checkout({ platform, tag, commit }: Step, base: NodeJS.ProcessEnv) {
  const head = run("git", ["rev-parse", "HEAD"], base, "Could not read HEAD.");
  const dirty = run("git", ["status", "--porcelain"], base, "Could not read git status.");
  const refs = run(
    "git",
    ["ls-remote", "origin", "refs/heads/main", `refs/tags/${tag}`],
    base,
    "Could not read origin.",
  );
  const remote = new Map(
    refs.split("\n").map((line) => {
      const [value, ref] = line.split("\t");
      return [ref, value] as const;
    }),
  );
  check(
    sha.test(head) && dirty === "" && remote.get("refs/heads/main") === head,
    "Publish from a clean checkout of the current origin main.",
  );
  check(
    remote.get(`refs/tags/${tag}`) === commit,
    `${platform}: origin and this checkout disagree on ${tag}. Fetch tags and plan again.`,
  );
  return head;
}

async function release(
  step: Step,
  head: string,
  base: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
  notes: string | undefined,
  buildId: string | undefined,
) {
  const { platform, profile, version, runtime, tag } = step;
  if (step.action === "ota") {
    const commit = step.commit ?? "";
    const missing = `${platform}: EAS has no finished production-channel build for ${tag}. Nothing was published.`;
    const builds = json(
      "eas",
      [
        "build:list",
        "--platform",
        platform,
        "--build-profile",
        profile,
        "--channel",
        "production",
        "--app-identifier",
        appIdentifier,
        "--runtime-version",
        runtime,
        "--app-version",
        version,
        "--git-commit-hash",
        commit,
        "--status",
        "finished",
        "--json",
        "--non-interactive",
      ],
      base,
      missing,
    );
    check(
      Array.isArray(builds) && builds.some((item) => mismatches(item, step, commit).length === 0),
      missing,
    );
    const unconfirmed = `${platform}: eas update did not confirm a production ${platform} update for runtime ${runtime}. Check EAS before retrying.`;
    const updates = json(
      "eas",
      [
        "update",
        "--channel",
        "production",
        "--environment",
        "production",
        "--platform",
        platform,
        "--message",
        head,
        "--non-interactive",
        "--json",
      ],
      { ...base, ...step.env },
      unconfirmed,
      30,
    );
    const update = Array.isArray(updates) && updates.length === 1 ? updates[0] : undefined;
    check(
      read(update, "platform") === platform &&
        read(update, "runtimeVersion") === runtime &&
        read(update, "branch") === "production",
      unconfirmed,
    );
    return `${platform}: published OTA ${head} to production for runtime ${runtime}.`;
  }

  const id = buildId ?? build(step, base);
  const record = json(
    "eas",
    ["build:view", id, "--json"],
    base,
    `${platform}: could not read EAS build ${id}. No marker written.`,
  );
  const commit = step.action === "build" ? head : read(record, "gitCommitHash");
  check(
    typeof commit === "string" && sha.test(commit),
    `${platform}: EAS build ${id} has no git commit. No marker written.`,
  );
  const wrong = mismatches(record, step, commit, id);
  check(
    wrong.length === 0,
    `${platform}: EAS build ${id} does not match ${tag} (${wrong.join(", ")}). No marker written.`,
  );
  if (step.action === "record") {
    const outside = `${platform}: EAS build ${id} is not from main. No marker written.`;
    run("git", ["merge-base", "--is-ancestor", commit, head], base, outside);
  }
  let done = `EAS build ${id} verified.`;
  if (platform === "ios" && step.action === "build") {
    const number = String(read(record, "appBuildVersion"));
    console.log(
      `ios: EAS build ${id} is ${version} (${number}). If TestFlight stops, finish with testflight:external --version ${version} --build ${number}, then record the build with --build-id ${id}.`,
    );
    const args = ["--version", version, "--build", number, "--what-to-test", notes ?? ""];
    done = await testFlightExternal(args, env);
  }
  if (step.recorded) return `${platform}: ${done} ${tag} was already recorded.`;
  run(
    "git",
    ["push", "origin", `${commit}:refs/tags/${tag}`],
    base,
    `${platform}: could not push ${tag}. No marker written.`,
  );
  run("git", ["tag", tag, commit], base, `${platform}: pushed ${tag}; fetch tags to see it.`);
  return `${platform}: ${done} Recorded ${tag}.`;
}

export async function mobileRelease(args: string[], env: NodeJS.ProcessEnv) {
  const { platforms, publish, review, notes, buildId } = options(args);
  // Only the external TestFlight step, inside this process, sees the App Store Connect key.
  const base = { ...env };
  for (const name of Object.keys(base)) {
    if (name.startsWith("EXPO_ASC_")) delete base[name];
  }
  const steps = platforms.map((platform) => plan(platform, base, review, buildId));
  if (!publish) {
    return "Plan only: nothing was built, published or tagged. Add --publish to release.";
  }
  check(
    !steps.some((step) => step.platform === "ios" && step.action === "build") ||
      (notes &&
        NodeFS.existsSync(notes) &&
        env.EXPO_ASC_API_KEY_PATH &&
        env.EXPO_ASC_KEY_ID &&
        env.EXPO_ASC_ISSUER_ID),
    "A new iOS build needs --what-to-test <file> and EXPO_ASC_* for external TestFlight. Without external access, run `eas build -p ios --profile testflight --auto-submit`, then record that build with --build-id <id>.",
  );
  let head: string | undefined;
  for (const step of steps) {
    const current = checkout(step, base);
    check(head === undefined || current === head, "HEAD moved during the release. Plan again.");
    head = current;
    console.log(await release(step, current, base, env, notes, buildId));
  }
  return "Release finished.";
}

if (import.meta.main) {
  await mobileRelease(process.argv.slice(2), process.env).then(console.log, (error: unknown) => {
    console.error(
      isTestFlightError(error)
        ? error.message
        : "Mobile release stopped unexpectedly. Check EAS and the padcode-mobile tags before retrying.",
    );
    process.exitCode = 1;
  });
}
