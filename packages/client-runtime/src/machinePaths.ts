/**
 * Padcode: a workspace root is kept as `/sandboxes/<machine id>/<path>`, while the user types and
 * sees `<path>` on that machine (`/x`, `~/x`, or a bare name under the workspace directory).
 */
const MACHINE_PATH = /^\/sandboxes\/(agt_[0-9a-z]{26})(?=\/|$)/;

export function machineIdOfPath(path: string): string | null {
  return MACHINE_PATH.exec(path.trim())?.[1] ?? null;
}

function normalizeSandboxPath(path: string): string {
  const parts: Array<string> = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const trailing = path.endsWith("/") && parts.length > 0 ? "/" : "";
  return `/${parts.join("/")}${trailing}`;
}

/** A path the user typed on a machine, as the root the server keeps; a kept root as it is. */
export function machinePath(path: string, machineId: string, workspaceDirectory: string): string {
  const trimmed = path.trim();
  if (machineIdOfPath(trimmed) !== null) return trimmed;
  const directory = workspaceDirectory.replace(/\/+$/, "");
  const home = directory.slice(0, directory.lastIndexOf("/")) || "/";
  const sandboxPath =
    trimmed === "~"
      ? home
      : trimmed.startsWith("~/")
        ? `${home}/${trimmed.slice(2)}`
        : trimmed.startsWith("/")
          ? trimmed
          : `${directory}/${trimmed}`;
  return `/sandboxes/${machineId}${normalizeSandboxPath(sandboxPath)}`;
}

/** The machine a new workspace goes on: the one the latest workspace is on, else the first. */
export function defaultMachineId(
  machines: ReadonlyArray<{ readonly id: string }>,
  workspaces: ReadonlyArray<{ readonly workspaceRoot: string; readonly createdAt: string }>,
): string | null {
  const ids = new Set(machines.map((machine) => machine.id));
  const latest = workspaces
    .filter((workspace) => ids.has(machineIdOfPath(workspace.workspaceRoot) ?? ""))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return latest ? machineIdOfPath(latest.workspaceRoot) : (machines[0]?.id ?? null);
}

/** The machines a workspace's checkouts are on, named only once the user has more than one. */
export function workspaceMachineLabel(
  workspaceRoots: ReadonlyArray<string>,
  machines: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): string | null {
  if (machines.length < 2) return null;
  const ids = new Set(workspaceRoots.map(machineIdOfPath));
  const names = machines.filter((machine) => ids.has(machine.id)).map((machine) => machine.name);
  return names.length > 0 ? names.join(", ") : null;
}
