import type { EnvironmentId } from "@t3tools/contracts";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";

export function supportsSharedSettingsSync(environment: {
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}): boolean {
  return environment.connection.phase === "connected" && environment.serverConfig !== null;
}

interface SettingsTargetCandidate {
  readonly environmentId: EnvironmentId;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: object | null;
}

export type SettingsTargetOf<E extends SettingsTargetCandidate> = E & {
  readonly serverConfig: NonNullable<E["serverConfig"]>;
};

/**
 * The settings targets among `environments`. Padcode keeps settings per user, so an agent needs
 * only its config to be a target, while a T3 environment also needs its connection. `t3` leaves
 * agents out, for pages about a T3 server's own tools; `agents` keeps only agents, for what
 * Padcode runs for an agent.
 */
export function selectSettingsTargets<E extends SettingsTargetCandidate>(
  environments: readonly E[],
  agentIds: ReadonlySet<EnvironmentId>,
) {
  const targets = environments.filter(
    (environment): environment is SettingsTargetOf<E> =>
      environment.serverConfig !== null &&
      (environment.connection.phase === "connected" || agentIds.has(environment.environmentId)),
  );
  const isT3 = (environment: E) => !agentIds.has(environment.environmentId);
  const isAgent = (environment: E) => agentIds.has(environment.environmentId);
  return {
    targets,
    t3: { environments: environments.filter(isT3), targets: targets.filter(isT3) },
    agents: { environments: environments.filter(isAgent), targets: targets.filter(isAgent) },
  };
}
