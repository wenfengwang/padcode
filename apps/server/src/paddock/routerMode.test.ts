import { ManagedPolicyDocument } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import routerPolicyJson from "./routerPolicy.json" with { type: "json" };
import { routerModePolicyProblem } from "./routerMode.ts";

const routerPolicy = Schema.decodeUnknownSync(ManagedPolicyDocument)(routerPolicyJson);

it.effect("the policy the image installs loads and satisfies router mode", () =>
  Effect.gen(function* () {
    const loaded = yield* ManagedPolicy.fromDocument("/etc/t3code/policy.json", routerPolicy);
    expect(loaded.summary?.limits?.clients).toEqual(["local-browser"]);
    expect(routerModePolicyProblem(routerPolicy)).toBeUndefined();
  }),
);

it("names what an insufficient policy leaves open", () => {
  expect(routerModePolicyProblem(undefined)).toContain("required");
  const limits = routerPolicy.limits ?? {};
  expect(
    routerModePolicyProblem({ ...routerPolicy, limits: { ...limits, clients: ["remote"] } }),
  ).toContain("remote clients");
  expect(
    routerModePolicyProblem({ ...routerPolicy, limits: { ...limits, providers: {} } }),
  ).toContain("paddock");
  expect(routerModePolicyProblem({ ...routerPolicy, settings: {} })).toContain("workflowsEnabled");
});
