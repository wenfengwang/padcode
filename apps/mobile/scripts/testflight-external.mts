#!/usr/bin/env node

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import eas from "../eas.json" with { type: "json" };
import { check, distribute, isTestFlightError, TestFlightError } from "./testflight-beta.mts";

const usage =
  "Use --what-to-test <file> for a new build, or --version <version> --build <number> [--what-to-test <file>] [--dry-run].";

function target(version: unknown, build: unknown) {
  check(
    typeof version === "string" &&
      /^\d+\.\d+(?:\.\d+)?$/u.test(version) &&
      typeof build === "string" &&
      /^\d+(?:\.\d+){0,2}$/u.test(build),
    "Expected an exact numeric iOS version and build number.",
  );
  return { version, build };
}

function options(args: string[]) {
  try {
    const { values, tokens } = NodeUtil.parseArgs({
      args,
      tokens: true,
      options: {
        version: { type: "string" },
        build: { type: "string" },
        "what-to-test": { type: "string" },
        "dry-run": { type: "boolean" },
      },
    });
    check(tokens.length === Object.keys(values).length, usage);
    const existing = values.version !== undefined || values.build !== undefined;
    const dryRun = values["dry-run"] === true;
    const file = values["what-to-test"];
    check(existing || (!dryRun && file), usage);
    return { existing: existing ? target(values.version, values.build) : undefined, dryRun, file };
  } catch {
    throw new TestFlightError({ message: usage });
  }
}

function readNotes(file: string) {
  try {
    const notes = new TextDecoder("utf-8", { fatal: true })
      .decode(NodeFS.readFileSync(file))
      .trim();
    check(notes.length > 0 && notes.length <= 4000 && !notes.includes("-----BEGIN"), usage);
    return notes;
  } catch {
    throw new TestFlightError({
      message: "Provide a readable UTF-8 What to Test file (1–4000 characters).",
    });
  }
}

function buildAndUpload(env: NodeJS.ProcessEnv) {
  // EAS Submit has its own configured credentials. The local ASC key is only for Apple.
  const buildEnv = { ...env };
  for (const name of Object.keys(buildEnv)) {
    if (name.startsWith("EXPO_ASC_")) delete buildEnv[name];
  }
  try {
    const output = NodeChildProcess.execFileSync(
      "eas",
      [
        "build",
        "-p",
        "ios",
        "--profile",
        "testflight",
        "--auto-submit",
        "--non-interactive",
        "--wait",
        "--json",
      ],
      {
        env: buildEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2 * 60 * 60_000,
      },
    );
    const builds: unknown = JSON.parse(output);
    check(Array.isArray(builds) && builds.length === 1, usage);
    const [build] = builds;
    check(
      build?.platform === "IOS" &&
        build.status === "FINISHED" &&
        build.distribution === "STORE" &&
        build.buildProfile === "testflight",
      usage,
    );
    return target(build.appVersion, build.appBuildVersion);
  } catch {
    throw new TestFlightError({
      message:
        "Could not confirm a single finished iOS build. Check EAS before resuming by version and build number.",
    });
  }
}

function appleToken(env: NodeJS.ProcessEnv) {
  const { EXPO_ASC_API_KEY_PATH: path, EXPO_ASC_KEY_ID: kid, EXPO_ASC_ISSUER_ID: iss } = env;
  const invalidKey = "Check the EXPO_ASC_* credentials and App Store Connect private key.";
  check(path && kid && iss, invalidKey);
  let key: NodeCrypto.KeyObject;
  try {
    key = NodeCrypto.createPrivateKey(NodeFS.readFileSync(path));
  } catch {
    throw new TestFlightError({ message: invalidKey });
  }
  check(key.asymmetricKeyDetails?.namedCurve === "prime256v1", invalidKey);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "ES256", kid, typ: "JWT" });
  return () => {
    const iat = Math.floor(Date.now() / 1000);
    const payload = encode({ iss, iat, exp: iat + 600, aud: "appstoreconnect-v1" });
    const input = `${header}.${payload}`;
    const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
      key,
      dsaEncoding: "ieee-p1363",
    });
    return `${input}.${signature.toString("base64url")}`;
  };
}

export async function testFlightExternal(args: string[], env: NodeJS.ProcessEnv) {
  const { existing, file, dryRun } = options(args);
  const appId = eas.submit.testflight.ios.ascAppId;
  check(/^\d+$/u.test(appId), "Check submit.testflight.ios.ascAppId in eas.json.");
  const notes = file === undefined ? undefined : readNotes(file);
  const token = appleToken(env);
  const { version, build } = existing ?? buildAndUpload(env);
  console.log(`iOS ${version} (${build})${dryRun ? " — read only" : ""}`);
  return distribute({ appId, version, build, notes, dryRun }, token);
}

if (import.meta.main) {
  await testFlightExternal(process.argv.slice(2), process.env).then(
    console.log,
    (error: unknown) => {
      console.error(
        isTestFlightError(error)
          ? error.message
          : "TestFlight failed. Check the build in App Store Connect before resuming.",
      );
      process.exitCode = 1;
    },
  );
}
