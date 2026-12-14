import { EnvironmentId, type KeybindingRule, type ServerConfig } from "@t3tools/contracts";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { primaryRelayTracingAllowedAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";

const PRIMARY = EnvironmentId.make("primary");
function config(rules: readonly KeybindingRule[], relayTracingAllowed?: boolean) {
  return {
    keybindings: compileResolvedKeybindingsConfig(rules),
    providers: [],
    observability: { relayTracingAllowed },
  } as unknown as ServerConfig;
}

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

it("clears relay tracing permission when the primary session ends", () => {
  const allowed = config([], true);
  const sessionConfig = Atom.make<ServerConfig | null>(allowed);
  using _session = vi
    .spyOn(environmentSession, "initialConfigValueAtom")
    .mockReturnValue(sessionConfig);
  // The previous session's config stream can retain its last live value across disconnect.
  const lastProjection = serverEnvironment.configProjection({ environmentId: PRIMARY, input: {} });
  const registry = AtomRegistry.make({
    initialValues: [
      [primaryEnvironmentIdAtom, PRIMARY],
      [
        lastProjection,
        AsyncResult.success({
          config: allowed,
          latestEvent: { type: "snapshot", config: allowed },
          source: "live",
        }),
      ],
    ],
  });
  registries.push(registry);
  const answers: Array<boolean | null> = [];
  registry.subscribe(primaryRelayTracingAllowedAtom, (answer) => answers.push(answer), {
    immediate: true,
  });

  registry.set(sessionConfig, null);
  registry.set(sessionConfig, config([], false));

  expect(answers).toEqual([true, null, false]);
});
