import {
  createEnvironmentShellAtoms,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { agentListAtom } from "./agents";
import {
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsPagedAtom,
} from "./paddockSessions";

export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);

const NO_SHELL_STATUS_ATOM = Atom.make<EnvironmentShellStatus | null>(null).pipe(
  Atom.withLabel("web-environment-shell-status:none"),
);
const NO_PROJECTS_READ_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-environment-shell-has-snapshot:none"),
);

export const agentProjectsReadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(agentSessionsPagedAtom(environmentId)) &&
      get(agentSessionsErrorAtom(environmentId)) === null,
  ).pipe(Atom.withLabel(`web-agent-projects-read:${environmentId}`)),
);

export function useEnvironmentShellStatus(
  environmentId: EnvironmentId | null,
): EnvironmentShellStatus | null {
  return useAtomValue(
    environmentId === null ? NO_SHELL_STATUS_ATOM : environmentShell.statusAtom(environmentId),
  );
}

export function useEnvironmentShellHasSnapshot(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_PROJECTS_READ_ATOM : agentProjectsReadAtom(environmentId),
  );
}

export const liveShellEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const next = new Set<EnvironmentId>();
  for (const environmentId of get(agentListAtom).entries.keys()) {
    if (
      get(agentSessionsAtom(environmentId)) !== null &&
      get(agentSessionsErrorAtom(environmentId)) === null
    )
      next.add(environmentId);
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
  return previous !== null &&
    previous.size === next.size &&
    [...next].every((environmentId) => previous.has(environmentId))
    ? previous
    : next;
}).pipe(Atom.withLabel("web-live-shell-environment-ids"));

export const allEnvironmentShellsBootstrappedAtom = Atom.make((get) => {
  const agents = get(agentListAtom);
  if (!agents.isReady) return false;
  for (const environmentId of agents.entries.keys()) {
    if (
      get(agentSessionsAtom(environmentId)) === null &&
      get(agentSessionsErrorAtom(environmentId)) === null
    )
      return false;
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-shells-bootstrapped"));

export const allEnvironmentProjectSnapshotsReadyAtom = Atom.make((get) => {
  const agents = get(agentListAtom);
  if (!agents.isReady) return false;
  for (const environmentId of agents.entries.keys()) {
    if (!get(agentProjectsReadAtom(environmentId))) return false;
  }
  return true;
}).pipe(Atom.withLabel("web-all-environment-project-snapshots-ready"));
