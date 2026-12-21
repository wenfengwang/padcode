import * as NodeTimersPromises from "node:timers/promises";
import * as Schema from "effect/Schema";

export class TestFlightError extends Schema.TaggedError<
  TestFlightError,
  { readonly brand: unique symbol }
>()("TestFlightError", { message: Schema.String }) {}

export const isTestFlightError = Schema.is(TestFlightError);

export function check(
  condition: unknown,
  message = "Unexpected App Store Connect response.",
): asserts condition {
  if (!condition) throw new TestFlightError({ message });
}

interface Resource {
  type: string;
  id: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data?: { type: string; id: string } | null }>;
}

interface Page {
  data: Resource[];
  included?: Resource[];
  links?: { next?: string };
  meta?: { paging?: { total: number } };
}

function related(page: Page, build: Resource, name: string, type: string) {
  const ref = build.relationships?.[name]?.data;
  if (ref === null) return undefined;
  check(ref?.type === type);
  const matches = page.included?.filter((item) => item.type === type && item.id === ref.id);
  check(matches?.length === 1);
  return matches[0];
}

const betaIncludes = "buildBetaDetail,betaAppReviewSubmission";
const ready = "READY_FOR_BETA_SUBMISSION";
const awaitingReview = new Set([
  "WAITING_FOR_BETA_REVIEW",
  "IN_BETA_REVIEW",
  "WAITING_FOR_REVIEW",
  "IN_REVIEW",
]);

function beta(page: Page, build: Resource) {
  const detail = related(page, build, "buildBetaDetail", "buildBetaDetails");
  const review = related(page, build, "betaAppReviewSubmission", "betaAppReviewSubmissions");
  const state = (item: Resource | undefined, name: string) => {
    if (!item) return undefined;
    const value = item.attributes[name];
    check(typeof value === "string" && value.length > 0);
    return value;
  };
  return {
    detail,
    external: state(detail, "externalBuildState"),
    submission: state(review, "betaReviewState"),
  };
}

function reviewState(page: Page, build: Resource) {
  const { detail, external, submission } = beta(page, build);
  check(detail && external && typeof detail.attributes.autoNotifyEnabled === "boolean");
  check(
    external !== "BETA_REJECTED" && submission !== "REJECTED",
    "Beta App Review rejected this build.",
  );
  check(
    (external === ready ||
      awaitingReview.has(external) ||
      ["BETA_APPROVED", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"].includes(external)) &&
      (!submission || awaitingReview.has(submission) || submission === "APPROVED"),
    "External testing is blocked. Check compliance and Beta App Review in App Store Connect.",
  );
  return { detail, state: submission ?? external, notify: detail.attributes.autoNotifyEnabled };
}

interface Release {
  appId: string;
  version: string;
  build: string;
  notes?: string;
  dryRun: boolean;
}

export async function distribute(
  { appId, version, build, notes, dryRun }: Release,
  token: () => string,
) {
  async function request(path: string, method: "GET" | "POST" | "PATCH", data?: object) {
    check(!dryRun || method === "GET", "Dry run cannot change TestFlight.");
    const response = await fetch(`https://api.appstoreconnect.apple.com/v1/${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
      ...(data && { body: JSON.stringify({ data }) }),
    }).catch(() => {
      throw new TestFlightError({
        message: "App Store Connect request failed or timed out. Check --dry-run before resuming.",
      });
    });
    check(
      response.ok,
      `App Store Connect ${method} ${path.split(/[?/]/u)[0]} failed (HTTP ${response.status}). Check --dry-run before resuming.`,
    );
    return response;
  }

  async function list(path: string, type: string) {
    const response = await request(path, "GET");
    const page = (await response.json()) as Page;
    check(Array.isArray(page.data) && page.data.every((item) => item.type === type));
    check(
      !page.links?.next && (page.meta?.paging?.total ?? 0) <= page.data.length,
      "Incomplete App Store Connect results. Check manually.",
    );
    for (const item of [...page.data, ...(page.included ?? [])]) {
      check(typeof item.id === "string" && /^[A-Za-z0-9_-]+$/u.test(item.id));
    }
    return page;
  }

  const query = `builds?filter[app]=${appId}&filter[version]=${build}`;
  async function readTarget() {
    const page = await list(`${query}&include=app,preReleaseVersion,${betaIncludes}`, "builds");
    if (page.data.length === 0) return undefined;
    const matches = page.data.filter((item) => {
      const app = item.relationships?.app?.data;
      const release = related(page, item, "preReleaseVersion", "preReleaseVersions");
      return (
        app?.type === "apps" &&
        app.id === appId &&
        item.attributes.version === build &&
        release?.attributes.platform === "IOS" &&
        release.attributes.version === version
      );
    });
    const [item] = matches;
    check(
      item && matches.length === 1,
      "Expected exactly one matching iOS build for this app and version.",
    );
    const { processingState, expired, expirationDate, buildAudienceType } = item.attributes;
    if (processingState === "PROCESSING") return undefined;
    check(processingState === "VALID", "Apple did not validate this build.");
    check(
      expired === false &&
        typeof expirationDate === "string" &&
        Date.parse(expirationDate) > Date.now(),
      "Build expired or expiration unknown.",
    );
    check(
      buildAudienceType === "APP_STORE_ELIGIBLE",
      "Build is not eligible for external testing.",
    );
    const release = related(page, item, "preReleaseVersion", "preReleaseVersions");
    check(release);
    return { id: item.id, releaseId: release.id, ...reviewState(page, item) };
  }

  const deadline = Date.now() + 45 * 60_000;
  let target = await readTarget();
  while (!target) {
    if (dryRun) return "Build not found or still processing. No changes.";
    check(
      Date.now() < deadline,
      "Timed out waiting for Apple. Use --version and --build to resume.",
    );
    await NodeTimersPromises.setTimeout(30_000);
    target = await readTarget();
  }

  const groups = await list(`betaGroups?filter[app]=${appId}&limit=200`, "betaGroups");
  const external = groups.data.filter(
    ({ attributes }) => attributes.name === "External" && attributes.isInternalGroup === false,
  );
  const [group] = external;
  check(group && external.length === 1, "Expected exactly one external group named External.");
  const isLinked = async () => {
    const membership = await list(`${query}&filter[betaGroups]=${group.id}`, "builds");
    return membership.data.some(({ id }) => id === target.id);
  };
  const linked = await isLinked();
  const localizations = await list(
    `builds/${target.id}/betaBuildLocalizations`,
    "betaBuildLocalizations",
  );
  const english = localizations.data.filter(({ attributes }) => attributes.locale === "en-US");
  check(english.length <= 1, "Ambiguous en-US What to Test localization.");
  const [localization] = english;
  const previous = localization?.attributes.whatsNew;
  const currentNotes = typeof previous === "string" ? previous.trim() : "";

  if (target.state === ready) {
    const siblings = await list(
      `builds?filter[app]=${appId}&filter[preReleaseVersion]=${target.releaseId}&include=${betaIncludes}&limit=200`,
      "builds",
    );
    for (const sibling of siblings.data) {
      if (sibling.id === target.id) continue;
      const { external: state, submission } = beta(siblings, sibling);
      check(
        !awaitingReview.has(state ?? "") && !awaitingReview.has(submission ?? ""),
        "Another build of this iOS version is already in Beta App Review.",
      );
    }
  }

  if (dryRun) {
    return `External: ${linked ? "linked" : "not linked"}; What to Test: ${currentNotes ? "present" : "missing"}; auto-notify: ${target.notify ? "on" : "off"}; beta: ${target.state}.`;
  }
  check(notes || currentNotes, "Missing en-US What to Test. Supply --what-to-test <file>.");
  const relationships = { build: { data: { type: "builds", id: target.id } } };
  if (notes && notes !== currentNotes) {
    const type = "betaBuildLocalizations";
    if (localization) {
      await request(`${type}/${localization.id}`, "PATCH", {
        type,
        id: localization.id,
        attributes: { whatsNew: notes },
      });
    } else {
      await request(type, "POST", {
        type,
        attributes: { locale: "en-US", whatsNew: notes },
        relationships,
      });
    }
  }
  if (!target.notify) {
    const { type, id } = target.detail;
    await request(`${type}/${id}`, "PATCH", { type, id, attributes: { autoNotifyEnabled: true } });
  }
  if (!linked) {
    await request(`betaGroups/${group.id}/relationships/builds`, "POST", [
      relationships.build.data,
    ]);
    check(await isLinked(), "External membership not yet confirmed. Wait and check --dry-run.");
  }

  // Adding a build to External can itself submit it or make it available without review.
  const updated = await readTarget();
  check(
    updated?.id === target.id && updated.notify,
    "Could not confirm this build and auto-notify. Check --dry-run.",
  );
  if (updated.state !== ready) return `External linked; auto-notify on; beta: ${updated.state}.`;
  check(target.state === ready, "Beta review state changed unexpectedly. Check --dry-run.");
  const type = "betaAppReviewSubmissions";
  const response = await request(type, "POST", { type, relationships });
  const { data } = (await response.json()) as { data: Resource };
  const state = data?.attributes?.betaReviewState;
  const submitted = data?.relationships?.build?.data;
  check(
    data?.type === type &&
      data.id &&
      (!submitted || submitted.id === target.id) &&
      typeof state === "string" &&
      (awaitingReview.has(state) || state === "APPROVED"),
    "Could not confirm Beta App Review submission. Check --dry-run before resuming.",
  );
  return `External linked; auto-notify on; beta: ${state}.`;
}
