/**
 * Padcode: a workspace root is kept as `/sandboxes/<agent id>/<path>`, while the user types and
 * sees `<path>` in their sandbox (`/x`, `~/x`, or a bare name under the workspace directory).
 * This gives both forms as the user's path, so the two can be compared.
 */
export function sandboxUserPath(path: string, workspaceDirectory: string): string {
  const trimmed = path.trim();
  const stored = /^\/sandboxes\/agt_[0-9a-z]+(\/.*)?$/i.exec(trimmed);
  if (stored) return stored[1] ?? "/";
  const directory = workspaceDirectory.replace(/\/+$/, "");
  const home = directory.slice(0, directory.lastIndexOf("/")) || "/";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return `${home}/${trimmed.slice(2)}`;
  if (trimmed.startsWith("/")) return trimmed;
  return `${directory}/${trimmed}`;
}
