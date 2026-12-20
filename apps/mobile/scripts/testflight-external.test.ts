import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { testFlightExternal } from "./testflight-external.mts";

const io = vi.hoisted(() => ({ read: vi.fn(), eas: vi.fn(), sleep: vi.fn() }));
vi.mock("node:fs", () => ({ readFileSync: io.read }));
vi.mock("node:child_process", () => ({ execFileSync: io.eas }));
vi.mock("node:timers/promises", () => ({ setTimeout: io.sleep }));
vi.mock("../eas.json", () => ({
  default: { submit: { testflight: { ios: { ascAppId: "123" } } } },
}));

const env: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  EXPO_ASC_API_KEY_PATH: "fixture-key",
  EXPO_ASC_KEY_ID: "fixture-id",
  EXPO_ASC_ISSUER_ID: "fixture-issuer",
};
const keys = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const build = {
  appVersion: "1.2.3",
  appBuildVersion: "42",
  platform: "IOS",
  status: "FINISHED",
  distribution: "STORE",
  buildProfile: "testflight",
  artifacts: { buildUrl: "private-link" },
};
const resume = ["--version", "1.2.3", "--build", "42"];
const notes = ["--what-to-test", "notes"];
const link = "/v1/betaGroups/G/relationships/builds";
const submit = "/v1/betaAppReviewSubmissions";

function setup() {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  io.read.mockImplementation((file: string) =>
    file === "notes"
      ? Buffer.from(" Try search.\n")
      : Buffer.from(keys.privateKey.export({ type: "pkcs8", format: "pem" })),
  );
  io.eas.mockReturnValue(JSON.stringify([build]));
  const state = {
    app: "123",
    platform: "IOS",
    version: "1.2.3",
    number: "42",
    processing: [] as string[],
    expired: false,
    audience: "APP_STORE_ELIGIBLE",
    detail: "READY_FOR_BETA_SUBMISSION",
    review: "",
    notify: true,
    internal: false,
    groups: 1,
    linked: false,
    confirmLink: true,
    afterLink: "",
    text: "Try search." as string | null,
    sibling: "",
    siblingReview: "",
    conflict: "",
    receipt: "betaAppReviewSubmissions",
  };
  const writes: Array<{ method: string; path: string; data: unknown }> = [];
  function builds(id: string, external: string, review: string, processingState = "VALID") {
    const release = { type: "preReleaseVersions", id: "PR" };
    const detail = { type: "buildBetaDetails", id: `D-${id}` };
    const submission = { type: "betaAppReviewSubmissions", id: `S-${id}` };
    return Response.json({
      data: [
        {
          type: "builds",
          id,
          attributes: {
            version: state.number,
            processingState,
            expired: state.expired,
            expirationDate: "2099-01-01T00:00:00Z",
            buildAudienceType: state.audience,
          },
          relationships: {
            app: { data: { type: "apps", id: state.app } },
            preReleaseVersion: { data: release },
            buildBetaDetail: { data: detail },
            betaAppReviewSubmission: { data: review ? submission : null },
          },
        },
      ],
      included: [
        { ...release, attributes: { version: state.version, platform: state.platform } },
        {
          ...detail,
          attributes: { autoNotifyEnabled: state.notify, externalBuildState: external },
        },
        ...(review ? [{ ...submission, attributes: { betaReviewState: review } }] : []),
      ],
    });
  }
  const http = vi.fn(async (url: string, init: RequestInit) => {
    const { origin, pathname: path, searchParams: params } = new URL(url);
    const failure = (status: number) => new Response("private Apple response", { status });
    if (origin !== "https://api.appstoreconnect.apple.com" || init.redirect !== "error")
      return failure(400);
    const method = init.method!;
    if (method !== "GET") {
      const { data } = JSON.parse(String(init.body));
      writes.push({ method, path, data });
      if (state.conflict === path) return failure(409);
      if (path === "/v1/buildBetaDetails/D-B") state.notify = data.attributes.autoNotifyEnabled;
      else if (path.startsWith("/v1/betaBuildLocalizations")) state.text = data.attributes.whatsNew;
      else if (path === link) {
        state.linked = state.confirmLink;
        if (state.afterLink) state.detail = state.afterLink;
      } else if (path === submit) {
        state.review = "WAITING_FOR_REVIEW";
        return Response.json(
          {
            data: { type: state.receipt, id: "S-B", attributes: { betaReviewState: state.review } },
          },
          { status: 201 },
        );
      } else return failure(400);
      return new Response(null, { status: 204 });
    }
    if (path === "/v1/builds/B/betaBuildLocalizations") {
      return Response.json({
        data:
          state.text === null
            ? []
            : [
                {
                  type: "betaBuildLocalizations",
                  id: "L",
                  attributes: { locale: "en-US", whatsNew: state.text },
                },
              ],
      });
    }
    if (params.get("filter[app]") !== "123") return failure(400);
    if (path === "/v1/betaGroups") {
      return Response.json({
        data: Array.from({ length: state.groups }, () => ({
          type: "betaGroups",
          id: "G",
          attributes: { name: "External", isInternalGroup: state.internal },
        })),
      });
    }
    if (path !== "/v1/builds") return failure(400);
    if (params.get("filter[preReleaseVersion]") === "PR") {
      return builds("older", state.sibling || "BETA_APPROVED", state.siblingReview);
    }
    if (params.get("filter[version]") !== "42") return failure(400);
    if (params.get("filter[betaGroups]") === "G") {
      return Response.json({ data: [{ type: "builds", id: state.linked ? "B" : "unrelated" }] });
    }
    const status = state.processing.shift();
    return status === "missing"
      ? Response.json({ data: [] })
      : builds("B", state.detail, state.review, status);
  });
  vi.stubGlobal("fetch", http);
  return { state, writes, log, http, run: (args = resume) => testFlightExternal(args, env) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("TestFlight external release", () => {
  it("waits for the exact EAS build, prepares notes and notification before linking, then submits once", async () => {
    const { state, writes, http, run, log } = setup();
    state.processing = ["missing", "PROCESSING"];
    state.text = null;
    state.notify = false;
    await expect(run(notes)).resolves.toContain("WAITING_FOR_REVIEW");
    expect(io.sleep).toHaveBeenCalledTimes(2);
    expect(io.eas).toHaveBeenCalledWith(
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
      expect.objectContaining({ env: { NODE_ENV: "test" }, stdio: ["ignore", "pipe", "ignore"] }),
    );
    const relationships = { build: { data: { type: "builds", id: "B" } } };
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/v1/betaBuildLocalizations",
        data: {
          type: "betaBuildLocalizations",
          attributes: { locale: "en-US", whatsNew: "Try search." },
          relationships,
        },
      },
      {
        method: "PATCH",
        path: "/v1/buildBetaDetails/D-B",
        data: { type: "buildBetaDetails", id: "D-B", attributes: { autoNotifyEnabled: true } },
      },
      { method: "POST", path: link, data: [relationships.build.data] },
      { method: "POST", path: submit, data: { type: "betaAppReviewSubmissions", relationships } },
    ]);
    await run();
    expect(io.eas).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(4);
    expect(log.mock.calls.flat()).toEqual(["iOS 1.2.3 (42)", "iOS 1.2.3 (42)"]);
    const authorization = new Headers(http.mock.calls[0]![1].headers).get("Authorization")!;
    const [header, payload, signature] = authorization.replace(/^Bearer /u, "").split(".");
    const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    expect(decode(header!)).toEqual({ alg: "ES256", typ: "JWT", kid: "fixture-id" });
    const claims = decode(payload!);
    expect(claims).toMatchObject({
      iss: "fixture-issuer",
      aud: "appstoreconnect-v1",
      exp: claims.iat + 600,
    });
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key: keys.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });

  it("reports the selected build without building, polling or writing in dry-run mode", async () => {
    const { state, run, writes } = setup();
    state.text = "";
    state.notify = false;
    await expect(run([...resume, ...notes, "--dry-run"])).resolves.toContain(
      "not linked; What to Test: missing; auto-notify: off",
    );
    state.processing = ["PROCESSING"];
    await expect(run([...resume, "--dry-run"])).resolves.toContain("processing");
    expect(io.eas).not.toHaveBeenCalled();
    expect(io.sleep).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it.each([
    "WAITING_FOR_BETA_REVIEW",
    "IN_BETA_REVIEW",
    "BETA_APPROVED",
    "READY_FOR_BETA_TESTING",
    "IN_BETA_TESTING",
  ])("does not resubmit after association changes the state to %s", async (next) => {
    const { state, run, writes } = setup();
    state.afterLink = next;
    state.text = "Older instructions";
    await expect(run([...resume, ...notes])).resolves.toContain(next);
    expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "PATCH /v1/betaBuildLocalizations/L",
      `POST ${link}`,
    ]);
    expect(io.eas).not.toHaveBeenCalled();
  });

  it.each(["APPROVED", "IN_REVIEW", "WAITING_FOR_REVIEW"])(
    "honors an existing %s submission even when the build state lags",
    async (review) => {
      const { run, writes, state } = setup();
      state.review = review;
      state.linked = true;
      await expect(run()).resolves.toContain(review);
      expect(writes).toEqual([]);
    },
  );

  it.each([
    { app: "another" },
    { platform: "TV_OS" },
    { number: "41" },
    { version: "1.2.4" },
    { processing: ["INVALID"] },
    { expired: true },
    { audience: "INTERNAL_ONLY" },
    { internal: true },
    { groups: 0 },
    { groups: 2 },
    { text: " " },
    { detail: "MISSING_EXPORT_COMPLIANCE" },
    { detail: "BETA_REJECTED" },
    { review: "REJECTED" },
    { sibling: "IN_BETA_REVIEW" },
    { siblingReview: "WAITING_FOR_REVIEW" },
  ])("stops before any write if the target is unsafe: %j", async (overrides) => {
    const { state, run, writes } = setup();
    Object.assign(state, overrides, { notify: false });
    await expect(run()).rejects.toThrow();
    expect(io.eas).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it.each([
    {},
    { status: "IN_PROGRESS" },
    { distribution: "INTERNAL" },
    { platform: "ANDROID" },
    { appVersion: "" },
    { appBuildVersion: "" },
  ])("does not guess a target from incomplete EAS output: %j", async (overrides) => {
    const { http, run } = setup();
    io.eas.mockReturnValue(
      JSON.stringify(Object.keys(overrides).length ? [{ ...build, ...overrides }] : [build, build]),
    );
    await expect(run(notes)).rejects.toThrow(/Check EAS/u);
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    "",
    "--dry-run",
    "--version 1.2.3",
    "--build 42",
    "--build 42 --version latest",
    "--version 1.2.3 --build 42 --build 43",
    "--what-to-test notes --dry-run",
  ])('rejects "%s" before touching EAS or credentials', async (args) => {
    const { run, http } = setup();
    await expect(run(args ? args.split(" ") : [])).rejects.toThrow(/Use --what-to-test/u);
    expect(io.read).not.toHaveBeenCalled();
    expect(io.eas).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  });

  it("does not build with empty instructions, or expose file names, EAS output or Apple errors", async () => {
    const { run, http } = setup();
    io.read.mockReturnValueOnce(Buffer.from(" \n"));
    await expect(run(notes)).rejects.toThrow(/UTF-8/u);
    io.read.mockImplementationOnce(() => {
      throw new Error("fixture-key");
    });
    await expect(run()).rejects.toThrow(
      /^Check the EXPO_ASC_\* credentials and App Store Connect private key\.$/u,
    );
    expect(io.eas).not.toHaveBeenCalled();
    io.eas.mockReturnValueOnce("private-link");
    await expect(run(notes)).rejects.not.toThrow(/private-link/u);
    http.mockRejectedValueOnce(new Error("private-response"));
    await expect(run()).rejects.toThrow(/timed out/u);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("refuses to follow a pagination link with the Apple bearer token", async () => {
    const { run, http } = setup();
    http.mockResolvedValueOnce(
      Response.json({ data: [], links: { next: "https://untrusted.invalid/next" } }),
    );
    await expect(run()).rejects.toThrow(/Incomplete/u);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("does not submit when Apple acknowledges a link but membership is not visible", async () => {
    const { state, run, writes } = setup();
    state.confirmLink = false;
    await expect(run()).rejects.toThrow(/membership not yet confirmed/u);
    expect(writes.map(({ path }) => path)).toEqual([link]);
  });

  it.each([link, submit])(
    "stops on a conflict at %s without retry or Apple error details",
    async (path) => {
      const { state, run, writes } = setup();
      state.conflict = path;
      await expect(run()).rejects.toThrow(/HTTP 409\)\. Check --dry-run before resuming\.$/u);
      expect(writes.map((write) => write.path)).toEqual(path === link ? [link] : [link, submit]);
    },
  );

  it("will not report a different review resource as a confirmed beta submission", async () => {
    const { state, run, writes } = setup();
    state.linked = true;
    state.receipt = "unexpected";
    await expect(run()).rejects.toThrow(/Could not confirm Beta/u);
    expect(writes.map(({ path }) => path)).toEqual([submit]);
  });
});
